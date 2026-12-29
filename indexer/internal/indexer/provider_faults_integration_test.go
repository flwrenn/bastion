package indexer

import (
	"fmt"
	"net/http"
	"testing"
)

// Providers cap the blocks of one eth_getLogs call and agree on neither the
// cap nor the refusal. These are the answers of three of them.
func TestProviderRangeLimitIntegration(t *testing.T) {
	for name, answer := range map[string]struct {
		status int
		body   string
	}{
		"publicnode": {200, `{"jsonrpc":"2.0","id":1,"error":{"code":-32701,"message":"exceed maximum block range: 10"}}`},
		"drpc":       {400, `{"jsonrpc":"2.0","id":1,"error":{"code":35,"message":"ranges over 10 blocks are not supported on free plan"}}`},
		"getblock":   {403, "Forbidden"},
	} {
		t.Run(name, func(t *testing.T) {
			pool := reorgTestPool(t)
			chain := newFakeChain(t)
			for i := range 40 {
				chain.appendBlock([]fakeTx{{hash: fmt.Sprintf("tx-%d", i), ops: []fakeOp{deployedOp(fmt.Sprintf("op-%d", i))}}})
			}
			chain.maxLogBlocks = 10
			refusals := 0
			chain.refuseWideLogs = func(w http.ResponseWriter, _ *http.Request) {
				refusals++
				w.WriteHeader(answer.status)
				fmt.Fprint(w, answer.body)
			}

			service := newChainService(t, chain.serve(), pool, chainServiceConfig{batch: 500, window: 3})
			if err := service.indexOnce(t.Context()); err != nil {
				t.Fatalf("index 40 blocks, 10 at a time: %v", err)
			}
			assertMatchesChain(t, pool, chain, 0)
			if refusals != 3 {
				t.Errorf("refusals = %d, want one each for 41, 21 and 11 blocks", refusals)
			}
		})
	}
}

// A few blocks full of logs must not make the indexer ask for the empty ones
// around them one at a time.
func TestDenseBlocksLeaveOtherRangesWideIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	chain := newFakeChain(t)
	for i := range 2 {
		tx := fakeTx{hash: fmt.Sprintf("tx-%d", i)}
		for j := range 9 {
			tx.ops = append(tx.ops, fakeOp{hash: fmt.Sprintf("op-%d-%d", i, j), success: true})
		}
		chain.appendBlock([]fakeTx{tx})
	}
	chain.mineEmpty(253)

	service := newChainService(t, chain.serve(), pool, chainServiceConfig{batch: 256, window: 3, responseMax: 12_000})
	if err := service.indexOnce(t.Context()); err != nil {
		t.Fatalf("index: %v", err)
	}
	assertMatchesChain(t, pool, chain, 0)
	if calls := len(chain.getLogsRanges); calls > 20 {
		t.Errorf("256 blocks took %d eth_getLogs calls, want about two for each halving", calls)
	}
}

// A provider that refuses every eth_getLogs call must fail the pass.
func TestProviderRefusingAllLogsIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	chain := newFakeChain(t)
	chain.mineEmpty(20)
	chain.refuseWideLogs = func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "Must be authenticated!", http.StatusUnauthorized)
	}

	service := newChainService(t, chain.serve(), pool, chainServiceConfig{batch: 500, window: 3})
	if err := service.indexOnce(t.Context()); err == nil {
		t.Fatal("the pass succeeded without reading any logs")
	}
	if cursor, ok := readCursor(t, pool); ok {
		t.Errorf("cursor = %d after a pass that read nothing", cursor)
	}
}

// A null result is not an empty list: it says nothing about the blocks, so it
// must not replace the rows already stored for them.
func TestNullLogsKeepStoredRowsIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	chain := newFakeChain(t)
	chain.appendBlock([]fakeTx{{hash: "tx", ops: []fakeOp{deployedOp("op")}}})
	service := newChainService(t, chain.serve(), pool, chainServiceConfig{batch: 500, window: 3})
	if err := service.indexOnce(t.Context()); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	chain.mineEmpty(1)
	chain.nullLogs = true
	if err := service.indexOnce(t.Context()); err == nil {
		t.Error("a pass that got null for its logs reported no error")
	}
	if got := storedChainEvents(t, pool)["user_operations"]; len(got) != 1 {
		t.Errorf("stored operations after the null answer: %v, want the one from block 1", got)
	}

	chain.nullLogs = false
	if err := service.indexOnce(t.Context()); err != nil {
		t.Fatalf("pass after the node recovered: %v", err)
	}
	assertMatchesChain(t, pool, chain, 0)
}
