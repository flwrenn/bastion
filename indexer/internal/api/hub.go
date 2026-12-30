package api

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"sync"
	"time"

	"github.com/coder/websocket"
	"github.com/flwrenn/bastion/indexer/internal/db"
)

const (
	// maxPending bounds the messages queued for one client. A burst that
	// would exceed it is replaced by a single resync message, because a
	// client that far behind is better served by refetching through REST.
	maxPending = 1024
	// writeTimeout is what marks a client as slow: a healthy client drains
	// any queue, while a stalled one stops accepting writes.
	writeTimeout = 5 * time.Second
)

// resyncMessage tells a client that what it shows may be wrong: it missed
// operations, or a reorg dropped or moved some. It should refetch the latest
// page through REST and show that instead.
var resyncMessage = []byte(`{"type":"resync"}`)

// Hub manages WebSocket clients and broadcasts new operations to them.
type Hub struct {
	mu      sync.Mutex
	clients map[*wsClient]struct{}
	closed  bool
}

// wsClient is owned by its ServeWS goroutine, which alone touches conn.
// Broadcast only appends to pending, so it never waits on a slow socket.
type wsClient struct {
	conn *websocket.Conn

	mu      sync.Mutex
	pending [][]byte
	wake    chan struct{} // capacity 1: "pending is non-empty"
	done    chan struct{} // closed when the hub removes the client
}

func newWSClient(conn *websocket.Conn) *wsClient {
	return &wsClient{
		conn: conn,
		wake: make(chan struct{}, 1),
		done: make(chan struct{}),
	}
}

func (c *wsClient) enqueue(msgs [][]byte) {
	c.mu.Lock()
	if len(c.pending)+len(msgs) > maxPending {
		c.pending = append(c.pending[:0], resyncMessage)
	} else {
		c.pending = append(c.pending, msgs...)
	}
	c.mu.Unlock()
	select {
	case c.wake <- struct{}{}:
	default:
	}
}

func (c *wsClient) takePending() [][]byte {
	c.mu.Lock()
	defer c.mu.Unlock()
	batch := c.pending
	c.pending = nil
	return batch
}

// NewHub creates a Hub ready to accept WebSocket connections.
func NewHub() *Hub {
	return &Hub{clients: make(map[*wsClient]struct{})}
}

// Broadcast converts each operation to JSON and queues it for every
// connected client. It never blocks on a client's connection.
func (h *Hub) Broadcast(ops []db.UserOperation) {
	if len(ops) == 0 {
		return
	}

	h.mu.Lock()
	empty := len(h.clients) == 0 || h.closed
	h.mu.Unlock()
	if empty {
		return
	}

	messages := make([][]byte, 0, len(ops))
	for i := range ops {
		data, err := json.Marshal(toResponse(ops[i]))
		if err != nil {
			slog.Error("marshal broadcast message", "error", err)
			continue
		}
		messages = append(messages, data)
	}
	if len(messages) == 0 {
		return
	}
	h.send(messages)
}

// Resync tells every connected client to refetch what it shows.
func (h *Hub) Resync() {
	h.send([][]byte{resyncMessage})
}

func (h *Hub) send(messages [][]byte) {
	h.mu.Lock()
	clients := make([]*wsClient, 0, len(h.clients))
	for c := range h.clients {
		clients = append(clients, c)
	}
	h.mu.Unlock()

	for _, c := range clients {
		c.enqueue(messages)
	}
}

// ServeWS upgrades an HTTP request to a WebSocket connection and streams
// broadcast messages until the client disconnects or the hub shuts down.
func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	// Allow any origin: this endpoint is read-only, unauthenticated, and
	// broadcasts publicly available on-chain data. Cross-site WebSocket
	// hijacking is not a concern without session-based auth or private data.
	conn, err := websocket.Accept(w, r, &websocket.AcceptOptions{
		OriginPatterns: []string{"*"},
	})
	if err != nil {
		slog.Error("websocket accept", "error", err)
		return
	}

	client := newWSClient(conn)

	h.mu.Lock()
	if h.closed {
		h.mu.Unlock()
		conn.Close(websocket.StatusGoingAway, "server shutting down")
		return
	}
	h.clients[client] = struct{}{}
	h.mu.Unlock()

	slog.Info("websocket client connected", "remote", r.RemoteAddr)

	// CloseRead returns a context that is cancelled when the client sends a
	// close frame or the underlying connection breaks.
	ctx := conn.CloseRead(r.Context())

	defer func() {
		h.mu.Lock()
		h.removeClientLocked(client)
		h.mu.Unlock()
		conn.Close(websocket.StatusNormalClosure, "")
		slog.Info("websocket client disconnected", "remote", r.RemoteAddr)
	}()

	for {
		select {
		case <-ctx.Done():
			return
		case <-client.done:
			return
		case <-client.wake:
		}
		for _, msg := range client.takePending() {
			writeCtx, cancel := context.WithTimeout(ctx, writeTimeout)
			err := conn.Write(writeCtx, websocket.MessageText, msg)
			cancel()
			if err != nil {
				slog.Info("websocket write failed", "remote", r.RemoteAddr, "error", err)
				return
			}
		}
	}
}

// Shutdown closes every connected client and prevents new connections.
func (h *Hub) Shutdown() {
	h.mu.Lock()
	clients := make([]*wsClient, 0, len(h.clients))
	h.closed = true
	for c := range h.clients {
		h.removeClientLocked(c)
		clients = append(clients, c)
	}
	h.mu.Unlock()

	for _, c := range clients {
		if c.conn != nil {
			c.conn.CloseNow()
		}
	}
}

// removeClientLocked removes a client from the map and signals its ServeWS
// goroutine to stop. Caller must hold h.mu.
func (h *Hub) removeClientLocked(c *wsClient) {
	if _, ok := h.clients[c]; !ok {
		return
	}
	delete(h.clients, c)
	close(c.done)
}
