package indexer

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// fakeOp is one UserOperation as a block carries it. Its events share hash.
type fakeOp struct {
	hash     string
	deployed bool
	reverted bool
	success  bool
}

// fakeTx is one handleOps transaction.
type fakeTx struct {
	hash string
	ops  []fakeOp
	// notHandleOps makes the transaction's input something other than a
	// handleOps call, as when a contract calls the EntryPoint.
	notHandleOps bool
}

// fakeTarget is the execute() target of every fake operation; its calldata is
// the operation's name.
const fakeTarget = "00000000000000000000000000000000000000aa"

// input encodes the transaction as handleOps with one execute() per
// operation. Every operation shares the sender and nonce 0 of its event.
func (tx fakeTx) input() string {
	if tx.notHandleOps {
		return "0x"
	}
	if len(tx.ops) != 1 {
		panic("fakeTx.input encodes exactly one operation")
	}
	sender := mustAddressBytes("1111111111111111111111111111111111111111")
	callData := buildExecuteCallData(mustAddressBytes(fakeTarget), []byte(tx.ops[0].hash))
	return "0x" + hex.EncodeToString(buildHandleOpsInput(sender, 0, callData))
}

type fakeBlock struct {
	number    uint64
	hash      string
	timestamp uint64
	txs       []fakeTx
}

// fakeChain is a JSON-RPC node whose canonical chain tests rewrite between
// indexing passes. Orphaned blocks stay reachable by hash, as on a real node.
type fakeChain struct {
	t  *testing.T
	mu sync.Mutex

	blocks   []fakeBlock
	byHash   map[string]fakeBlock
	nextHash int

	// failCall makes the n-th getLogs/getBlock call (1-based) fail. Zero
	// disables it; calls counts every such call since the last reset.
	failCall int
	calls    int

	// beforeGetBlock runs with the lock released before a block is served,
	// so a test can reorg the chain between eth_getLogs and the block fetch.
	beforeGetBlock func()
	// afterGetBlock runs with the lock released after a block is served, so
	// a test can reorg the chain right after the indexer reads a header.
	afterGetBlock func()
	// afterGetLogs runs with the lock released after eth_getLogs is answered,
	// so a test can reorg the chain between two log chunks of one commit.
	afterGetLogs func()
	// duplicateLogs makes eth_getLogs return every log twice, like a faulty
	// provider.
	duplicateLogs bool
	// nullLogs makes eth_getLogs answer null, like a node that is not ready.
	nullLogs bool
	// refuseWideLogs answers an eth_getLogs call that spans more than
	// maxLogBlocks, as a provider with a range limit does.
	refuseWideLogs http.HandlerFunc
	maxLogBlocks   uint64

	getLogsRanges [][2]uint64
	blockFetches  int
}

// Answers that the fake chain gives over HTTP rather than as a JSON-RPC error.
const (
	errInjected = "injected failure"
	errTooWide  = "block range too wide"
)

func newFakeChain(t *testing.T) *fakeChain {
	t.Helper()
	c := &fakeChain{t: t, byHash: make(map[string]fakeBlock)}
	c.appendBlock(nil)
	return c
}

func (c *fakeChain) serve() string {
	server := httptest.NewServer(c)
	c.t.Cleanup(server.Close)
	return server.URL
}

func (c *fakeChain) head() uint64 {
	c.mu.Lock()
	defer c.mu.Unlock()
	return uint64(len(c.blocks) - 1)
}

// appendBlock mines one block holding txs. The caller must not hold mu.
func (c *fakeChain) appendBlock(txs []fakeTx) fakeBlock {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.appendBlockLocked(txs)
}

func (c *fakeChain) appendBlockLocked(txs []fakeTx) fakeBlock {
	number := uint64(len(c.blocks))
	c.nextHash++
	block := fakeBlock{
		number:    number,
		hash:      labelHash(fmt.Sprintf("block-%d-%d", number, c.nextHash)),
		timestamp: 1_700_000_000 + 12*number + uint64(c.nextHash),
		txs:       txs,
	}
	c.blocks = append(c.blocks, block)
	c.byHash[block.hash] = block
	return block
}

// mineEmpty mines n empty blocks.
func (c *fakeChain) mineEmpty(n int) {
	for range n {
		c.appendBlock(nil)
	}
}

// reorg drops every block above keep and mines replacement in its place.
// Each replacement block gets a new hash and timestamp.
func (c *fakeChain) reorg(keep uint64, replacement [][]fakeTx) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if keep >= uint64(len(c.blocks)) {
		c.t.Fatalf("reorg keep %d is above head %d", keep, len(c.blocks)-1)
	}
	c.blocks = c.blocks[:keep+1]
	for _, txs := range replacement {
		c.appendBlockLocked(txs)
	}
}

// canonical returns a copy of the canonical chain.
func (c *fakeChain) canonical() []fakeBlock {
	c.mu.Lock()
	defer c.mu.Unlock()
	return append([]fakeBlock(nil), c.blocks...)
}

func (c *fakeChain) resetCalls(failCall int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.calls = 0
	c.failCall = failCall
}

func (c *fakeChain) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		ID     uint64            `json:"id"`
		Method string            `json:"method"`
		Params []json.RawMessage `json:"params"`
	}
	if err := json.NewDecoder(r.Body).Decode(&req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}

	if strings.HasPrefix(req.Method, "eth_getBlockBy") {
		c.mu.Lock()
		hook := c.beforeGetBlock
		c.mu.Unlock()
		if hook != nil {
			hook()
		}
	}

	result, rpcErr := c.answer(req.Method, req.Params)
	switch rpcErr {
	case errInjected:
		http.Error(w, rpcErr, http.StatusInternalServerError)
		return
	case errTooWide:
		c.refuseWideLogs(w, r)
		return
	}
	if req.Method == "eth_getLogs" {
		c.mu.Lock()
		hook := c.afterGetLogs
		c.mu.Unlock()
		if hook != nil {
			hook()
		}
	}
	if strings.HasPrefix(req.Method, "eth_getBlockBy") {
		c.mu.Lock()
		hook := c.afterGetBlock
		c.mu.Unlock()
		if hook != nil {
			hook()
		}
	}
	response := map[string]any{"jsonrpc": jsonRPCVersion, "id": req.ID}
	if rpcErr != "" {
		response["error"] = map[string]any{"code": -32000, "message": rpcErr}
	} else {
		response["result"] = result
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(response)
}

func (c *fakeChain) answer(method string, params []json.RawMessage) (any, string) {
	c.mu.Lock()
	defer c.mu.Unlock()

	if method != "eth_blockNumber" {
		c.calls++
		if c.failCall != 0 && c.calls == c.failCall {
			return nil, errInjected
		}
	}

	switch method {
	case "eth_blockNumber":
		return fmt.Sprintf("0x%x", len(c.blocks)-1), ""

	case "eth_getLogs":
		var filter struct {
			FromBlock string `json:"fromBlock"`
			ToBlock   string `json:"toBlock"`
		}
		if err := json.Unmarshal(params[0], &filter); err != nil {
			return nil, err.Error()
		}
		from, err := parseHexUint64(filter.FromBlock)
		if err != nil {
			return nil, err.Error()
		}
		to, err := parseHexUint64(filter.ToBlock)
		if err != nil {
			return nil, err.Error()
		}
		if c.refuseWideLogs != nil && to-from >= c.maxLogBlocks {
			return nil, errTooWide
		}
		c.getLogsRanges = append(c.getLogsRanges, [2]uint64{from, to})
		if c.nullLogs {
			return nil, ""
		}
		logs := []map[string]any{}
		for n := from; n <= to && n < uint64(len(c.blocks)); n++ {
			logs = append(logs, c.blocks[n].logs()...)
		}
		if c.duplicateLogs {
			logs = append(logs, logs...)
		}
		return logs, ""

	case "eth_getBlockByNumber":
		var number string
		if err := json.Unmarshal(params[0], &number); err != nil {
			return nil, err.Error()
		}
		n, err := parseHexUint64(number)
		if err != nil {
			return nil, err.Error()
		}
		c.blockFetches++
		if n >= uint64(len(c.blocks)) {
			return nil, ""
		}
		return c.blocks[n].header(), ""

	case "eth_getTransactionByHash":
		var hash string
		if err := json.Unmarshal(params[0], &hash); err != nil {
			return nil, err.Error()
		}
		for _, b := range c.byHash {
			for _, tx := range b.txs {
				if labelHash(tx.hash) == strings.ToLower(hash) {
					return map[string]any{"hash": hash, "input": tx.input()}, ""
				}
			}
		}
		return nil, ""

	default:
		return nil, "fake chain does not serve " + method
	}
}

func (b fakeBlock) header() map[string]any {
	return map[string]any{
		"number":    fmt.Sprintf("0x%x", b.number),
		"hash":      b.hash,
		"timestamp": fmt.Sprintf("0x%x", b.timestamp),
	}
}

// fakeEvent is one EntryPoint log as the indexer stores it.
type fakeEvent struct {
	table     string
	op        string
	tx        string
	block     uint64
	logIndex  uint64
	timestamp uint64
}

func (e fakeEvent) String() string {
	return fmt.Sprintf("%s block=%d log=%d tx=%s op=%s ts=%d", e.table, e.block, e.logIndex, e.tx, e.op, e.timestamp)
}

// events lists the block's logs in emission order: EntryPoint v0.7 emits
// every AccountDeployed during validation, then per operation an optional
// UserOperationRevertReason followed by its UserOperationEvent.
func (b fakeBlock) events() []fakeEvent {
	var out []fakeEvent
	logIndex := uint64(0)
	add := func(table, op, tx string) {
		out = append(out, fakeEvent{table: table, op: op, tx: tx, block: b.number, logIndex: logIndex, timestamp: b.timestamp})
		logIndex++
	}
	for _, tx := range b.txs {
		for _, op := range tx.ops {
			if op.deployed {
				add("account_deployments", op.hash, tx.hash)
			}
		}
		for _, op := range tx.ops {
			if op.reverted {
				add("user_operation_reverts", op.hash, tx.hash)
			}
			add("user_operations", op.hash, tx.hash)
		}
	}
	return out
}

func (b fakeBlock) logs() []map[string]any {
	events := b.events()
	logs := make([]map[string]any, 0, len(events))
	for _, e := range events {
		var topic0, data string
		switch e.table {
		case "account_deployments":
			topic0 = accountDeployedTopic
			data = "0x" + hexWord(0xfa) + hexWord(0)
		case "user_operation_reverts":
			topic0 = userOperationRevertReasonTopic
			data = "0x" + hexWord(0) + hexWord(64) + hex.EncodeToString(encodeBytes([]byte("boom")))
		case "user_operations":
			topic0 = userOperationEventTopic
			data = "0x" + hexWord(0) + hexWord(1) + hexWord(21000) + hexWord(21000)
		}
		topics := []string{topic0, labelHash(e.op), reorgSenderTopic}
		if e.table == "user_operations" {
			topics = append(topics, "0x"+hexWord(0))
		}
		logs = append(logs, map[string]any{
			"address":          defaultEntryPoint,
			"topics":           topics,
			"data":             data,
			"transactionHash":  labelHash(e.tx),
			"blockNumber":      fmt.Sprintf("0x%x", e.block),
			"blockHash":        b.hash,
			"logIndex":         fmt.Sprintf("0x%x", e.logIndex),
			"transactionIndex": "0x0",
			"removed":          false,
		})
	}
	return logs
}

// canonicalEvents lists the stored form of every event in blocks
// [from, to] of chain, ordered like storedEvents.
func canonicalEvents(chain []fakeBlock, from, to uint64) map[string][]string {
	out := map[string][]string{}
	for _, b := range chain {
		if b.number < from || b.number > to {
			continue
		}
		for _, e := range b.events() {
			out[e.table] = append(out[e.table], storedEventLine(e.block, e.logIndex, e.tx, e.op, e.timestamp))
		}
	}
	return out
}

func storedEventLine(block, logIndex uint64, tx, op string, timestamp uint64) string {
	return fmt.Sprintf("block=%d log=%d tx=%s op=%s ts=%d", block, logIndex, tx, op, timestamp)
}
