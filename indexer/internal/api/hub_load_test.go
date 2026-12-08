package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"runtime/metrics"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/flwrenn/bastion/indexer/internal/db"
)

// TestHubLoad is a load harness, not a regression test. It runs only with
// HUB_LOAD=1 and prints one table row per scenario:
//
//	HUB_LOAD=1 go test -race -count=1 -run TestHubLoad -v ./internal/api/
//
// HUB_LOAD_CLIENTS and HUB_LOAD_BURSTS override the default matrix with
// comma-separated lists.
func TestHubLoad(t *testing.T) {
	if os.Getenv("HUB_LOAD") != "1" {
		t.Skip("set HUB_LOAD=1 to run the hub load harness")
	}
	clientCounts := envInts(t, "HUB_LOAD_CLIENTS", []int{1, 10, 100})
	bursts := envInts(t, "HUB_LOAD_BURSTS", []int{1, 130, 1000, 10000})

	t.Logf("%-7s %-6s %-14s %-8s %-11s %-11s %-12s %-12s %-10s %-9s",
		"clients", "burst", "delivered", "resyncs", "disconnects", "healthy_max",
		"broadcast", "lock_wait", "peak_heap", "stalled")
	for _, n := range clientCounts {
		for _, burst := range bursts {
			r := runHubLoad(t, n, burst)
			t.Logf("%-7d %-6d %-14s %-8d %-11d %-11s %-12s %-12s %-10s %-9s",
				n, burst,
				fmt.Sprintf("%d/%d", r.delivered, int64(n)*int64(burst)),
				r.resyncs, r.disconnects,
				r.healthyMax.Round(time.Millisecond),
				r.broadcast.Round(time.Microsecond),
				r.lockWait.Round(time.Microsecond),
				fmt.Sprintf("%.1fMB", float64(r.peakHeap)/(1<<20)),
				r.stalled)
		}
	}
}

type hubLoadResult struct {
	delivered   int64 // op messages received across healthy clients
	resyncs     int64 // healthy clients that got a resync instead of every op
	disconnects int64 // healthy clients the server closed
	healthyMax  time.Duration
	broadcast   time.Duration // how long Broadcast blocked its caller
	lockWait    time.Duration // longest wait for hub.mu seen by a probe
	peakHeap    uint64
	stalled     string // what happened to the client that never reads
}

func runHubLoad(t *testing.T, healthy, burst int) hubLoadResult {
	t.Helper()
	hub := NewHub()
	defer hub.Shutdown()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /ws", hub.ServeWS)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wsURL := "ws" + strings.TrimPrefix(srv.URL, "http") + "/ws"

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	// The stalled client never reads and shrinks its receive window so the
	// server's writes back up quickly instead of filling a large kernel buffer.
	stalledHTTP := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
			if err == nil {
				_ = c.(*net.TCPConn).SetReadBuffer(4096)
			}
			return c, err
		},
	}}
	stalled, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: stalledHTTP})
	if err != nil {
		t.Fatalf("dial stalled client: %v", err)
	}
	defer stalled.CloseNow()
	waitForClients(t, hub, 1, 5*time.Second)
	hub.mu.Lock()
	var stalledClient *wsClient
	for c := range hub.clients {
		stalledClient = c
	}
	hub.mu.Unlock()

	var (
		res      hubLoadResult
		wg       sync.WaitGroup
		mu       sync.Mutex
		start    time.Time
		started  = make(chan struct{})
		finished atomic.Int64
	)
	for range healthy {
		conn, _, err := websocket.Dial(ctx, wsURL, nil)
		if err != nil {
			t.Fatalf("dial healthy client: %v", err)
		}
		conn.SetReadLimit(1 << 20)
		defer conn.CloseNow()
		wg.Add(1)
		go func() {
			defer wg.Done()
			defer finished.Add(1)
			<-started
			var got int64
			resynced, closed := false, false
			for got < int64(burst) {
				_, msg, err := conn.Read(ctx)
				if err != nil {
					closed = true
					break
				}
				var m struct {
					Type       string `json:"type"`
					UserOpHash string `json:"userOpHash"`
				}
				_ = json.Unmarshal(msg, &m)
				if m.Type == "resync" {
					resynced = true
					break
				}
				got++
			}
			elapsed := time.Since(start)
			mu.Lock()
			res.delivered += got
			if resynced {
				res.resyncs++
			}
			if closed {
				res.disconnects++
			}
			res.healthyMax = max(res.healthyMax, elapsed)
			mu.Unlock()
		}()
	}
	waitForClients(t, hub, healthy+1, 5*time.Second)

	ops := make([]db.UserOperation, burst)
	for i := range ops {
		ops[i] = testOp()
		ops[i].Nonce = strconv.Itoa(i)
	}

	heapSample := []metrics.Sample{{Name: "/memory/classes/heap/objects:bytes"}}
	readHeap := func() uint64 {
		metrics.Read(heapSample)
		return heapSample[0].Value.Uint64()
	}
	base := readHeap()
	probeDone := make(chan struct{})
	var probeWG sync.WaitGroup
	probeWG.Add(1)
	go func() {
		defer probeWG.Done()
		for {
			select {
			case <-probeDone:
				return
			default:
			}
			t0 := time.Now()
			hub.mu.Lock()
			w := time.Since(t0)
			hub.mu.Unlock()
			mu.Lock()
			res.lockWait = max(res.lockWait, w)
			if h := readHeap(); h > base {
				res.peakHeap = max(res.peakHeap, h-base)
			}
			mu.Unlock()
			time.Sleep(200 * time.Microsecond)
		}
	}()

	start = time.Now()
	close(started)
	hub.Broadcast(ops)
	res.broadcast = time.Since(start)
	wg.Wait()

	// A stalled client is only expected to be noticed once the burst is
	// bigger than what the socket buffers absorb.
	res.stalled = "kept"
	deadline := time.Now().Add(writeTimeout + 2*time.Second)
	for time.Now().Before(deadline) {
		hub.mu.Lock()
		_, present := hub.clients[stalledClient]
		hub.mu.Unlock()
		if !present {
			res.stalled = "dropped@" + time.Since(start).Round(100*time.Millisecond).String()
			break
		}
		if burst < 1000 {
			break
		}
		time.Sleep(20 * time.Millisecond)
	}
	close(probeDone)
	probeWG.Wait()
	return res
}

func envInts(t *testing.T, key string, def []int) []int {
	t.Helper()
	v := os.Getenv(key)
	if v == "" {
		return def
	}
	var out []int
	for _, s := range strings.Split(v, ",") {
		n, err := strconv.Atoi(strings.TrimSpace(s))
		if err != nil {
			t.Fatalf("%s: %v", key, err)
		}
		out = append(out, n)
	}
	return out
}
