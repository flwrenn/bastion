package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"strconv"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/flwrenn/bastion/indexer/internal/db"
)

// waitForClients polls hub.clients until it reaches n or the deadline expires.
func waitForClients(t *testing.T, hub *Hub, n int, deadline time.Duration) {
	t.Helper()
	timer := time.NewTimer(deadline)
	defer timer.Stop()
	ticker := time.NewTicker(5 * time.Millisecond)
	defer ticker.Stop()
	for {
		hub.mu.Lock()
		count := len(hub.clients)
		hub.mu.Unlock()
		if count >= n {
			return
		}
		select {
		case <-timer.C:
			t.Fatalf("timed out waiting for %d client(s), have %d", n, count)
		case <-ticker.C:
		}
	}
}

func TestBroadcastNoClients(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	// Must not panic with zero clients.
	hub.Broadcast([]db.UserOperation{testOp()})
}

func TestBroadcastEmptyOps(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	// Must not panic with empty slice.
	hub.Broadcast(nil)
	hub.Broadcast([]db.UserOperation{})
}

func TestShutdownClosesClients(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	srv := httptest.NewServer(hub)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, "ws"+srv.URL[len("http"):]+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()
	waitForClients(t, hub, 1, 2*time.Second)

	hub.Shutdown()

	readCtx, readCancel := context.WithTimeout(ctx, time.Second)
	defer readCancel()
	if _, _, err := conn.Read(readCtx); err == nil || errors.Is(err, context.DeadlineExceeded) {
		t.Fatalf("read after Shutdown = %v, want the connection closed", err)
	}
	hub.mu.Lock()
	count := len(hub.clients)
	hub.mu.Unlock()
	if count != 0 {
		t.Fatalf("expected 0 clients, got %d", count)
	}
}

func TestShutdownRejectsNewConnections(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	hub.Shutdown()

	srv := httptest.NewServer(hub)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()

	wsURL := "ws" + srv.URL[len("http"):]
	conn, _, err := websocket.Dial(ctx, wsURL+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()

	// Use a short deadline so the test fails fast if the server doesn't
	// close the connection, rather than silently passing on context timeout.
	readCtx, readCancel := context.WithTimeout(ctx, 500*time.Millisecond)
	defer readCancel()

	_, _, err = conn.Read(readCtx)
	if err == nil {
		t.Fatal("expected connection to be closed after shutdown")
	}
	if errors.Is(err, context.DeadlineExceeded) {
		t.Fatal("server did not close connection promptly; timed out waiting")
	}
	var closeErr websocket.CloseError
	if !errors.As(err, &closeErr) {
		t.Fatalf("expected websocket.CloseError, got %T: %v", err, err)
	}
	if closeErr.Code != websocket.StatusGoingAway {
		t.Fatalf("close code = %v, want StatusGoingAway", closeErr.Code)
	}
}

func TestServeWSEndToEnd(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	defer hub.Shutdown()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ws", hub.ServeWS)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsURL := "ws" + srv.URL[len("http"):] + "/ws"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()

	waitForClients(t, hub, 1, 2*time.Second)

	hub.Broadcast([]db.UserOperation{testOp()})

	_, msg, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read: %v", err)
	}

	var resp operationResponse
	if err := json.Unmarshal(msg, &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp.UserOpHash != "0x"+testHash {
		t.Fatalf("userOpHash = %q, want 0x%s", resp.UserOpHash, testHash)
	}
	if resp.BlockNumber != 100 {
		t.Fatalf("blockNumber = %d, want 100", resp.BlockNumber)
	}
	if resp.Sender != "0x"+testAddr {
		t.Fatalf("sender = %q, want 0x%s", resp.Sender, testAddr)
	}
	if resp.Nonce != "42" {
		t.Fatalf("nonce = %q, want 42", resp.Nonce)
	}

	hub.Resync()
	if _, msg, err = conn.Read(ctx); err != nil {
		t.Fatalf("read resync: %v", err)
	}
	if string(msg) != `{"type":"resync"}` {
		t.Fatalf("message = %s, want the resync message", msg)
	}
}

func TestServeWSMultipleMessages(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	defer hub.Shutdown()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ws", hub.ServeWS)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsURL := "ws" + srv.URL[len("http"):] + "/ws"
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()

	waitForClients(t, hub, 1, 2*time.Second)

	// Broadcast two operations in one batch.
	op1 := testOp()
	op2 := testOp()
	op2.Nonce = "99"
	hub.Broadcast([]db.UserOperation{op1, op2})

	// Should receive two separate messages.
	for _, wantNonce := range []string{"42", "99"} {
		_, msg, err := conn.Read(ctx)
		if err != nil {
			t.Fatalf("read: %v", err)
		}
		var resp operationResponse
		if err := json.Unmarshal(msg, &resp); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if resp.Nonce != wantNonce {
			t.Fatalf("nonce = %q, want %q", resp.Nonce, wantNonce)
		}
	}
}

// hub implements http.Handler so httptest.NewServer can serve it directly
// for the shutdown rejection test.
func (h *Hub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.ServeWS(w, r)
}

// A 130-op bundle used to force-close every connected client: Broadcast
// filled the 128-slot buffer faster than the writer could drain it.
func TestServeWSDeliversBurstLargerThanSendBuffer(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	defer hub.Shutdown()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ws", hub.ServeWS)
	srv := httptest.NewServer(mux)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, "ws"+srv.URL[len("http"):]+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()

	waitForClients(t, hub, 1, 2*time.Second)

	const burst = 130
	ops := make([]db.UserOperation, burst)
	for i := range ops {
		ops[i] = testOp()
		ops[i].Nonce = strconv.Itoa(i)
	}
	hub.Broadcast(ops)

	for i := range burst {
		_, msg, err := conn.Read(ctx)
		if err != nil {
			hub.mu.Lock()
			n := len(hub.clients)
			hub.mu.Unlock()
			t.Fatalf("received %d of %d messages; read: %v; clients now=%d", i, burst, err, n)
		}
		var resp operationResponse
		if err := json.Unmarshal(msg, &resp); err != nil {
			t.Fatalf("unmarshal message %d: %v", i, err)
		}
		if want := strconv.Itoa(i); resp.Nonce != want {
			t.Fatalf("message %d nonce = %q, want %q", i, resp.Nonce, want)
		}
	}
}

// dialStalled connects a client that never reads and advertises a tiny
// receive window, so the server's writes to it back up almost at once.
func dialStalled(ctx context.Context, t *testing.T, wsURL string) *websocket.Conn {
	t.Helper()
	httpClient := &http.Client{Transport: &http.Transport{
		DialContext: func(ctx context.Context, network, addr string) (net.Conn, error) {
			c, err := (&net.Dialer{}).DialContext(ctx, network, addr)
			if err == nil {
				_ = c.(*net.TCPConn).SetReadBuffer(4096)
			}
			return c, err
		},
	}}
	conn, _, err := websocket.Dial(ctx, wsURL, &websocket.DialOptions{HTTPClient: httpClient})
	if err != nil {
		t.Fatalf("dial stalled client: %v", err)
	}
	return conn
}

// Broadcast runs on the indexing loop, so a client that stops reading must
// never hold it up, and healthy clients must keep receiving in order.
func TestBroadcastNotBlockedByStalledClient(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	defer hub.Shutdown()

	mux := http.NewServeMux()
	mux.HandleFunc("GET /ws", hub.ServeWS)
	srv := httptest.NewServer(mux)
	defer srv.Close()
	wsURL := "ws" + srv.URL[len("http"):] + "/ws"

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	stalled := dialStalled(ctx, t, wsURL)
	defer stalled.CloseNow()
	waitForClients(t, hub, 1, 2*time.Second)

	// Twenty healthy clients reproduce the old failure: Broadcast was still
	// walking the client list when the stalled client's goroutine began
	// closing it, so Broadcast's CloseNow waited out the write timeout.
	const healthyClients, batches, perBatch = 20, 40, 100
	received := make(chan error, healthyClients)
	progress := make([]atomic.Int64, healthyClients)
	for c := range healthyClients {
		healthy, _, err := websocket.Dial(ctx, wsURL, nil)
		if err != nil {
			t.Fatalf("dial healthy client: %v", err)
		}
		defer healthy.CloseNow()
		go func() {
			for i := range batches * perBatch {
				_, msg, err := healthy.Read(ctx)
				if err != nil {
					received <- fmt.Errorf("healthy client read %d of %d: %w", i, batches*perBatch, err)
					return
				}
				var resp operationResponse
				if err := json.Unmarshal(msg, &resp); err != nil {
					received <- fmt.Errorf("unmarshal message %d: %w", i, err)
					return
				}
				if want := strconv.Itoa(i); resp.Nonce != want {
					received <- fmt.Errorf("message %d nonce = %q, want %q", i, resp.Nonce, want)
					return
				}
				progress[c].Store(int64(i + 1))
			}
			received <- nil
		}()
	}
	waitForClients(t, hub, healthyClients+1, 2*time.Second)

	// Pace batches on the slowest healthy reader so none falls a whole
	// queue behind; the stalled client gets no such courtesy.
	caughtUp := func(n int64) bool {
		deadline := time.Now().Add(10 * time.Second)
		for time.Now().Before(deadline) {
			lowest := n
			for i := range progress {
				lowest = min(lowest, progress[i].Load())
			}
			if lowest >= n {
				return true
			}
			time.Sleep(time.Millisecond)
		}
		return false
	}

	var slowest time.Duration
	for b := range batches {
		if b >= 2 && !caughtUp(int64((b-1)*perBatch)) {
			break // a healthy reader is stuck; its error is reported below
		}
		ops := make([]db.UserOperation, perBatch)
		for i := range ops {
			ops[i] = testOp()
			ops[i].Nonce = strconv.Itoa(b*perBatch + i)
		}
		start := time.Now()
		hub.Broadcast(ops)
		slowest = max(slowest, time.Since(start))
	}
	if slowest > time.Second {
		t.Errorf("slowest Broadcast took %v; a stalled client blocked the caller", slowest)
	}
	for range healthyClients {
		if err := <-received; err != nil {
			t.Fatal(err)
		}
	}
}

// A client that stops reading is dropped once a write to it times out.
// Linux autotunes socket buffers to several MB, so the test keeps sending
// large messages until the stalled socket is full instead of a fixed amount.
func TestStalledClientDroppedAfterWriteTimeout(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	defer hub.Shutdown()
	srv := httptest.NewServer(hub)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
	defer cancel()

	stalled := dialStalled(ctx, t, "ws"+srv.URL[len("http"):]+"/ws")
	defer stalled.CloseNow()
	waitForClients(t, hub, 1, 2*time.Second)

	ops := make([]db.UserOperation, 100)
	for i := range ops {
		ops[i] = testOp()
		ops[i].Calldata = make([]byte, 8<<10)
	}
	deadline := time.Now().Add(30 * time.Second)
	for {
		hub.mu.Lock()
		n := len(hub.clients)
		hub.mu.Unlock()
		if n == 0 {
			return
		}
		if time.Now().After(deadline) {
			t.Fatal("stalled client still connected after 30s of broadcasts")
		}
		hub.Broadcast(ops)
		time.Sleep(10 * time.Millisecond)
	}
}

// A burst bigger than the per-client queue is replaced by one resync
// message; the client stays connected and keeps receiving later batches.
func TestServeWSResyncsWhenBurstExceedsQueue(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	defer hub.Shutdown()
	srv := httptest.NewServer(hub)
	defer srv.Close()

	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()

	conn, _, err := websocket.Dial(ctx, "ws"+srv.URL[len("http"):]+"/ws", nil)
	if err != nil {
		t.Fatalf("dial: %v", err)
	}
	defer conn.CloseNow()
	waitForClients(t, hub, 1, 2*time.Second)

	burst := make([]db.UserOperation, maxPending+1)
	for i := range burst {
		burst[i] = testOp()
	}
	hub.Broadcast(burst)
	after := testOp()
	after.Nonce = "after"
	hub.Broadcast([]db.UserOperation{after})

	_, msg, err := conn.Read(ctx)
	if err != nil {
		t.Fatalf("read resync: %v", err)
	}
	if string(msg) != `{"type":"resync"}` {
		t.Fatalf("first message = %s, want the resync message", msg)
	}
	_, msg, err = conn.Read(ctx)
	if err != nil {
		t.Fatalf("read after resync: %v", err)
	}
	var resp operationResponse
	if err := json.Unmarshal(msg, &resp); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	if resp.Nonce != "after" {
		t.Fatalf("message after resync has nonce %q, want %q", resp.Nonce, "after")
	}
}
