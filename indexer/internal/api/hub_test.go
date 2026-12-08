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

func TestBroadcastDelivered(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	client := &wsClient{send: make(chan []byte, clientSendBuffer)}
	hub.mu.Lock()
	hub.clients[client] = struct{}{}
	hub.mu.Unlock()

	hub.Broadcast([]db.UserOperation{testOp()})

	select {
	case msg := <-client.send:
		var resp operationResponse
		if err := json.Unmarshal(msg, &resp); err != nil {
			t.Fatalf("unmarshal: %v", err)
		}
		if resp.Sender != "0x"+testAddr {
			t.Fatalf("sender = %q, want 0x%s", resp.Sender, testAddr)
		}
		if resp.Nonce != "42" {
			t.Fatalf("nonce = %q, want 42", resp.Nonce)
		}
	default:
		t.Fatal("expected message on client send channel")
	}
}

func TestBroadcastDropsSlowClient(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	slow := &wsClient{send: make(chan []byte)} // unbuffered = always full
	hub.mu.Lock()
	hub.clients[slow] = struct{}{}
	hub.mu.Unlock()

	hub.Broadcast([]db.UserOperation{testOp()})

	hub.mu.Lock()
	_, exists := hub.clients[slow]
	hub.mu.Unlock()

	if exists {
		t.Fatal("expected slow client to be removed")
	}
}

func TestBroadcastMultipleMessagesDropsSlowClientOnce(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	slow := &wsClient{send: make(chan []byte)} // unbuffered = always full
	healthy := &wsClient{send: make(chan []byte, clientSendBuffer)}
	hub.mu.Lock()
	hub.clients[slow] = struct{}{}
	hub.clients[healthy] = struct{}{}
	hub.mu.Unlock()

	ops := make([]db.UserOperation, 5)
	for i := range ops {
		ops[i] = testOp()
		ops[i].Nonce = strconv.Itoa(i)
	}

	// Before the labeled-continue fix this panicked: the slow client's
	// first failed send closed its channel, and the next message in the
	// batch was sent on the closed channel.
	hub.Broadcast(ops)

	hub.mu.Lock()
	_, exists := hub.clients[slow]
	hub.mu.Unlock()
	if exists {
		t.Fatal("expected slow client to be removed")
	}

	// Slow client's send channel must be closed; nothing was ever
	// delivered on it, so a receive returns immediately with ok=false.
	if _, ok := <-slow.send; ok {
		t.Fatal("expected slow client send channel to be closed")
	}

	// Healthy client must receive all messages in order.
	for i := range ops {
		select {
		case msg := <-healthy.send:
			var resp operationResponse
			if err := json.Unmarshal(msg, &resp); err != nil {
				t.Fatalf("unmarshal: %v", err)
			}
			if want := strconv.Itoa(i); resp.Nonce != want {
				t.Fatalf("nonce = %q, want %q", resp.Nonce, want)
			}
		default:
			t.Fatalf("expected message %d on healthy client send channel", i)
		}
	}
	select {
	case msg := <-healthy.send:
		t.Fatalf("unexpected extra message: %s", msg)
	default:
	}
}

func TestShutdownClosesClients(t *testing.T) {
	t.Parallel()

	hub := NewHub()
	c := &wsClient{send: make(chan []byte, clientSendBuffer)}
	hub.mu.Lock()
	hub.clients[c] = struct{}{}
	hub.mu.Unlock()

	hub.Shutdown()

	// send channel should be closed.
	_, ok := <-c.send
	if ok {
		t.Fatal("expected send channel to be closed")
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

	// Enough healthy clients that the stalled client's own goroutine starts
	// closing it while Broadcast is still walking the client list.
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

	// The stalled client stops accepting writes, so it is dropped once a
	// write times out, while every healthy client stays connected.
	deadline := time.Now().Add(writeTimeout + 3*time.Second)
	for {
		hub.mu.Lock()
		n := len(hub.clients)
		hub.mu.Unlock()
		if n == healthyClients {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("clients = %d after %v, want %d (stalled client dropped)", n, writeTimeout+3*time.Second, healthyClients)
		}
		time.Sleep(20 * time.Millisecond)
	}
}
