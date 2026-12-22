package indexer

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
)

type stubHeadSubscription struct {
	nextFn  func(context.Context) error
	closed  bool
	closeFn func() error
}

func (s *stubHeadSubscription) Next(ctx context.Context) error {
	if s.nextFn == nil {
		<-ctx.Done()
		return ctx.Err()
	}

	return s.nextFn(ctx)
}

func (s *stubHeadSubscription) Ping(context.Context) error { return nil }

func (s *stubHeadSubscription) Close() error {
	s.closed = true
	if s.closeFn != nil {
		return s.closeFn()
	}

	return nil
}

func TestConsumeHeadSubscriptionSignalsWakeWithoutBlocking(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	nextCalls := 0
	subscription := &stubHeadSubscription{
		nextFn: func(context.Context) error {
			nextCalls++
			if nextCalls >= 3 {
				return errors.New("done")
			}
			return nil
		},
	}

	service := &Service{}
	wakeCh := make(chan struct{}, 1)
	err := service.consumeHeadSubscription(ctx, subscription, wakeCh)
	if err == nil {
		t.Fatal("expected consumeHeadSubscription error")
	}

	if len(wakeCh) != 1 {
		t.Fatalf("expected wake signal to be buffered once, got %d", len(wakeCh))
	}
}

func TestRunHeadSubscriptionLoopReconnectsAndSignalsWake(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	wakeCh := make(chan struct{}, 1)
	connectAttempts := 0
	firstSubscription := &stubHeadSubscription{
		nextFn: func(context.Context) error {
			return errors.New("connection lost")
		},
	}
	secondNextCalls := 0
	secondSubscription := &stubHeadSubscription{nextFn: func(context.Context) error {
		secondNextCalls++
		if secondNextCalls == 1 {
			return nil
		}
		cancel()
		return context.Canceled
	}}

	service := &Service{
		cfg: Config{WSURL: "wss://ws.example"},
		newHeadSubscriptionFactory: func(context.Context, string) (headSubscription, error) {
			connectAttempts++
			if connectAttempts == 1 {
				return firstSubscription, nil
			}
			return secondSubscription, nil
		},
		subscriptionReconnectBackoff: time.Millisecond,
	}

	done := make(chan struct{})
	go func() {
		service.runHeadSubscriptionLoop(ctx, wakeCh)
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("subscription loop did not stop")
	}

	if connectAttempts < 2 {
		t.Fatalf("expected at least 2 connection attempts, got %d", connectAttempts)
	}
	if !firstSubscription.closed {
		t.Fatal("expected first subscription to be closed")
	}
	if !secondSubscription.closed {
		t.Fatal("expected second subscription to be closed")
	}

	select {
	case <-wakeCh:
	default:
		t.Fatal("expected wake signal from subscription consumer")
	}

	select {
	case <-wakeCh:
		t.Fatal("expected exactly one wake signal")
	default:
	}
}

func TestRunHeadSubscriptionLoopTimesOutStuckConnect(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	wakeCh := make(chan struct{}, 1)
	connectAttempts := 0
	service := &Service{
		cfg: Config{
			WSURL:          "wss://ws.example",
			RequestTimeout: 10 * time.Millisecond,
		},
		newHeadSubscriptionFactory: func(ctx context.Context, _ string) (headSubscription, error) {
			connectAttempts++
			<-ctx.Done()
			if connectAttempts >= 2 {
				cancel()
			}
			return nil, ctx.Err()
		},
		subscriptionReconnectBackoff: time.Millisecond,
	}

	done := make(chan struct{})
	go func() {
		service.runHeadSubscriptionLoop(ctx, wakeCh)
		close(done)
	}()

	select {
	case <-done:
	case <-time.After(300 * time.Millisecond):
		t.Fatal("expected subscription loop to stop after timeout and cancellation")
	}

	if connectAttempts < 2 {
		t.Fatalf("expected reconnect attempts after timeout, got %d", connectAttempts)
	}
}

func TestRunHeadSubscriptionLoopSkipsWhenContextCanceled(t *testing.T) {
	t.Parallel()

	ctx, cancel := context.WithCancel(context.Background())
	cancel()

	service := &Service{
		cfg: Config{WSURL: "wss://ws.example"},
		newHeadSubscriptionFactory: func(context.Context, string) (headSubscription, error) {
			t.Fatal("factory should not be called after context cancellation")
			return nil, nil
		},
	}

	wakeCh := make(chan struct{}, 1)
	service.runHeadSubscriptionLoop(ctx, wakeCh)
}

func TestSubscriptionTimeoutDefaultsWhenRequestTimeoutInvalid(t *testing.T) {
	t.Parallel()

	service := &Service{cfg: Config{RequestTimeout: 0}}
	if got := service.subscriptionTimeout(); got != defaultRequestTimeout {
		t.Fatalf("expected default request timeout %s, got %s", defaultRequestTimeout, got)
	}
}

func TestSubscriptionTimeoutUsesRequestTimeout(t *testing.T) {
	t.Parallel()

	service := &Service{cfg: Config{RequestTimeout: 7 * time.Second}}
	if got := service.subscriptionTimeout(); got != 7*time.Second {
		t.Fatalf("expected request timeout %s, got %s", 7*time.Second, got)
	}
}

const newHeadNotification = `{"jsonrpc":"2.0","method":"eth_subscription","params":{"subscription":"0x1","result":{"number":"0x64"}}}`

// headNode is a WebSocket RPC node that acknowledges newHeads subscriptions
// and then hands each connection, numbered from 1, to serve.
type headNode struct {
	url         string
	connections atomic.Int32
	pings       atomic.Int32
}

func newHeadNode(t *testing.T, serve func(ctx context.Context, conn *websocket.Conn, connection int32)) *headNode {
	t.Helper()

	node := &headNode{}
	ctx, cancel := context.WithCancel(context.Background())
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
			OnPingReceived: func(context.Context, []byte) bool {
				node.pings.Add(1)
				return true
			},
		})
		if err != nil {
			return
		}
		defer conn.CloseNow()

		if _, _, err := conn.Read(ctx); err != nil {
			return
		}
		if err := conn.Write(ctx, websocket.MessageText, []byte(`{"jsonrpc":"2.0","id":1,"result":"0x1"}`)); err != nil {
			return
		}
		serve(ctx, conn, node.connections.Add(1))
	}))
	t.Cleanup(server.Close)
	t.Cleanup(cancel)
	node.url = "ws" + strings.TrimPrefix(server.URL, "http")
	return node
}

// startHeadSubscriptionLoop runs the loop against node until the test ends
// and returns the channel it wakes the indexer on.
func startHeadSubscriptionLoop(t *testing.T, node *headNode, requestTimeout time.Duration) <-chan struct{} {
	t.Helper()

	service := &Service{
		cfg:                          Config{WSURL: node.url, RequestTimeout: requestTimeout},
		newHeadSubscriptionFactory:   newWebSocketHeadSubscription,
		subscriptionReconnectBackoff: time.Millisecond,
	}
	ctx, cancel := context.WithCancel(context.Background())
	wakeCh := make(chan struct{}, 1)
	done := make(chan struct{})
	go func() {
		service.runHeadSubscriptionLoop(ctx, wakeCh)
		close(done)
	}()
	t.Cleanup(func() {
		cancel()
		<-done
	})
	return wakeCh
}

// The first connection delivers a head and then goes silent without closing:
// TCP stays up, but nothing answers. The loop must notice and reconnect, or
// heads stop waking the indexer until the process restarts.
func TestHeadSubscriptionReconnectsWhenPeerGoesSilent(t *testing.T) {
	t.Parallel()

	node := newHeadNode(t, func(ctx context.Context, conn *websocket.Conn, _ int32) {
		_ = conn.Write(ctx, websocket.MessageText, []byte(newHeadNotification))
		<-ctx.Done()
	})
	wakeCh := startHeadSubscriptionLoop(t, node, 100*time.Millisecond)

	for _, head := range []string{"before the peer went silent", "after reconnecting"} {
		select {
		case <-wakeCh:
		case <-time.After(5 * time.Second):
			t.Fatalf("no wake-up %s; the node saw %d connection(s)", head, node.connections.Load())
		}
	}
}

// A chain that produces no block for a while is not a dead connection: as long
// as the peer answers pings, the subscription stays up and still delivers.
func TestHeadSubscriptionStaysConnectedOnQuietChain(t *testing.T) {
	t.Parallel()

	newBlock := make(chan struct{})
	node := newHeadNode(t, func(ctx context.Context, conn *websocket.Conn, _ int32) {
		conn.CloseRead(ctx)
		select {
		case <-newBlock:
			_ = conn.Write(ctx, websocket.MessageText, []byte(newHeadNotification))
		case <-ctx.Done():
		}
		<-ctx.Done()
	})
	wakeCh := startHeadSubscriptionLoop(t, node, 200*time.Millisecond)

	deadline := time.Now().Add(5 * time.Second)
	for node.pings.Load() < 3 {
		if time.Now().After(deadline) {
			t.Fatalf("the node saw %d ping(s), want at least 3", node.pings.Load())
		}
		time.Sleep(5 * time.Millisecond)
	}
	close(newBlock)

	select {
	case <-wakeCh:
	case <-time.After(5 * time.Second):
		t.Fatal("no wake-up for the block after the quiet period")
	}
	if got := node.connections.Load(); got != 1 {
		t.Errorf("the node saw %d connections, want 1", got)
	}
}
