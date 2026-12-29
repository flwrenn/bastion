package indexer

import (
	"context"
	"fmt"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/flwrenn/bastion/indexer/internal/db"
	"github.com/jackc/pgx/v5/pgxpool"
)

// The indexer's reorg handling promises, after every committed transaction:
//
//	I1  the event rows equal the canonical events in [start, cursor], and no
//	    row sits above the cursor;
//	I2  the cursor moves backward only through reorg handling, atomically
//	    with the deletes that go with it;
//	I3  OnOperationsIndexed reports each canonical inclusion once, as clients
//	    see it (block number and timestamp, not block hash), except that an
//	    inclusion a reorg or cursor trim deleted is reported again when it
//	    comes back; and OnOperationsWithdrawn is called when, and only when,
//	    a stored inclusion is gone, so that clients never keep it;
//	I4  nothing below INDEXER_START_BLOCK is fetched or stored;
//	I5  every stored timestamp is the timestamp of the canonical block.
//
// I5 is checked as part of I1: storedChainEvents includes block_timestamp.

type chainServiceConfig struct {
	start         uint64
	batch         uint64
	confirmations uint64
	window        uint64
	trim          bool
	enrich        bool
	responseMax   int64
}

func newChainService(t *testing.T, url string, pool *pgxpool.Pool, cfg chainServiceConfig) *Service {
	t.Helper()
	if cfg.responseMax == 0 {
		cfg.responseMax = 1 << 20
	}
	service, err := New(Config{
		RPCURL:              url,
		EntryPoint:          defaultEntryPoint,
		StartBlock:          cfg.start,
		HasStartBlock:       true,
		BatchSize:           cfg.batch,
		Confirmations:       cfg.confirmations,
		ReorgWindow:         cfg.window,
		AllowCursorTrim:     cfg.trim,
		EnableTxEnrichment:  cfg.enrich,
		PollInterval:        time.Second,
		RequestTimeout:      5 * time.Second,
		RPCConcurrency:      2,
		RPCResponseMaxBytes: cfg.responseMax,
		RPCMaxRetries:       1,
		RPCRetryBaseDelay:   time.Millisecond,
		RPCRetryMaxDelay:    time.Millisecond,
		StateKey:            stateKeyLastIndexedBlock,
	}, pool)
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	return service
}

// broadcastLog records what OnOperationsIndexed reported, one line per
// operation, in the stored-row format.
type broadcastLog struct {
	mu        sync.Mutex
	lines     []string
	withdrawn bool
}

func (b *broadcastLog) record(ops []db.UserOperation) {
	b.mu.Lock()
	defer b.mu.Unlock()
	for _, op := range ops {
		b.lines = append(b.lines, storedEventLine(
			uint64(op.BlockNumber), uint64(op.LogIndex), hashLabel(op.TxHash), hashLabel(op.UserOpHash), uint64(op.BlockTimestamp),
		))
	}
}

func (b *broadcastLog) withdraw() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.withdrawn = true
}

func (b *broadcastLog) takeWithdrawn() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := b.withdrawn
	b.withdrawn = false
	return out
}

func (b *broadcastLog) take() []string {
	b.mu.Lock()
	defer b.mu.Unlock()
	out := b.lines
	b.lines = nil
	return out
}

func storedChainEvents(t *testing.T, pool *pgxpool.Pool) map[string][]string {
	t.Helper()
	out := map[string][]string{}
	for _, table := range []string{"user_operations", "account_deployments", "user_operation_reverts"} {
		rows, err := pool.Query(context.Background(), fmt.Sprintf(
			"SELECT block_number, log_index, tx_hash, user_op_hash, block_timestamp FROM %s ORDER BY block_number, log_index, tx_hash",
			table,
		))
		if err != nil {
			t.Fatalf("query %s: %v", table, err)
		}
		for rows.Next() {
			var (
				block, timestamp int64
				logIndex         int32
				txHash, opHash   []byte
			)
			if err := rows.Scan(&block, &logIndex, &txHash, &opHash, &timestamp); err != nil {
				rows.Close()
				t.Fatalf("scan %s: %v", table, err)
			}
			out[table] = append(out[table], storedEventLine(uint64(block), uint64(logIndex), hashLabel(txHash), hashLabel(opHash), uint64(timestamp)))
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			t.Fatalf("read %s: %v", table, err)
		}
	}
	return out
}

func readCursor(t *testing.T, pool *pgxpool.Pool) (uint64, bool) {
	t.Helper()
	cursor, ok, err := db.GetStateUint64(context.Background(), pool, stateKeyLastIndexedBlock)
	if err != nil {
		t.Fatalf("read cursor: %v", err)
	}
	return cursor, ok
}

// chainMismatch describes how the stored rows differ from the canonical
// events of chain in [start, cursor], or returns "" when they match (I1, I5).
func chainMismatch(stored map[string][]string, chain []fakeBlock, start, cursor uint64, hasCursor bool) string {
	want := map[string][]string{}
	if hasCursor {
		want = canonicalEvents(chain, start, cursor)
	}
	var diffs []string
	for _, table := range []string{"user_operations", "account_deployments", "user_operation_reverts"} {
		if !slices.Equal(stored[table], want[table]) {
			diffs = append(diffs, fmt.Sprintf(
				"%s:\n    got:  %s\n    want: %s",
				table, strings.Join(stored[table], "\n          "), strings.Join(want[table], "\n          "),
			))
		}
	}
	return strings.Join(diffs, "\n  ")
}

func assertMatchesChain(t *testing.T, pool *pgxpool.Pool, chain *fakeChain, start uint64) {
	t.Helper()
	cursor, ok := readCursor(t, pool)
	if diff := chainMismatch(storedChainEvents(t, pool), chain.canonical(), start, cursor, ok); diff != "" {
		t.Errorf("rows differ from the canonical events in [%d, cursor=%d]:\n  %s", start, cursor, diff)
	}
}

func deployedOp(hash string) fakeOp { return fakeOp{hash: hash, deployed: true, success: true} }

// A reorg moves a deployment one block earlier, across the boundary between
// two rescan batches. UNIQUE (user_op_hash) on account_deployments must not
// stop the indexer from storing the canonical chain.
func TestReorgMovingOperationAcrossBatchBoundaryIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(99)
	chain.appendBlock([]fakeTx{{hash: "tx-old", ops: []fakeOp{deployedOp("op")}}})

	cfg := chainServiceConfig{start: 97, batch: 3, window: 3}
	service := newChainService(t, chain.serve(), pool, cfg)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	chain.reorg(98, [][]fakeTx{{{hash: "tx-new", ops: []fakeOp{deployedOp("op")}}}, nil, nil})

	for pass := 1; pass <= 2; pass++ {
		if err := service.indexOnce(ctx); err != nil {
			t.Fatalf("pass %d after reorg: %v", pass, err)
		}
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}

// A reorg deeper than confirmations plus the rewind window re-includes an
// operation in a new transaction. The indexer cannot see the fork, but the
// re-inclusion must replace the stale rows instead of wedging on
// UNIQUE (user_op_hash).
func TestDeepReorgReincludingOperationIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(4)
	op := fakeOp{hash: "op", deployed: true, reverted: true}
	chain.appendBlock([]fakeTx{{hash: "tx-a", ops: []fakeOp{op}}})
	chain.mineEmpty(10)

	cfg := chainServiceConfig{start: 0, batch: 500, window: 2}
	service := newChainService(t, chain.serve(), pool, cfg)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	replacement := make([][]fakeTx, 9)
	replacement = append(replacement, []fakeTx{{hash: "tx-b", ops: []fakeOp{op}}})
	chain.reorg(4, replacement)
	chain.mineEmpty(5)

	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass after deep reorg: %v", err)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}

// The second pass rescans [97,100] in two batches and the second batch fails.
// The chain did not reorg, so the cursor must not move back and the row at
// block 100 must stay at or below it.
func TestRewindBatchFailureKeepsCursorAndRowsConsistentIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(99)
	chain.appendBlock([]fakeTx{{hash: "tx", ops: []fakeOp{{hash: "op", success: true}}}})

	cfg := chainServiceConfig{start: 97, batch: 2, window: 3}
	service := newChainService(t, chain.serve(), pool, cfg)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	chain.mineEmpty(1)
	chain.resetCalls(2)
	_ = service.indexOnce(ctx)
	chain.resetCalls(0)

	if cursor, _ := readCursor(t, pool); cursor < 100 {
		t.Errorf("cursor moved back from 100 to %d without a reorg", cursor)
	}
	assertMatchesChain(t, pool, chain, cfg.start)

	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("retry pass: %v", err)
	}
	if cursor, _ := readCursor(t, pool); cursor != 101 {
		t.Errorf("cursor after retry = %d, want 101", cursor)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}

// A reorg replaces block 100 with a block of a different timestamp. The new
// operation must carry the new block's timestamp.
func TestReorgStoresCanonicalBlockTimestampIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(99)
	chain.appendBlock([]fakeTx{{hash: "tx-1", ops: []fakeOp{{hash: "op-1", success: true}}}})

	cfg := chainServiceConfig{start: 100, batch: 500, window: 3}
	service := newChainService(t, chain.serve(), pool, cfg)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	chain.reorg(99, [][]fakeTx{{{hash: "tx-2", ops: []fakeOp{{hash: "op-2", success: true}}}}, nil})

	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass after reorg: %v", err)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}

// The rewind window reaches below INDEXER_START_BLOCK once the cursor is
// within ReorgWindow of it. The operation at block 98 must stay unindexed.
func TestRewindStaysAtOrAboveStartBlockIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(97)
	chain.appendBlock([]fakeTx{{hash: "tx-pre", ops: []fakeOp{{hash: "op-pre", success: true}}}})
	chain.mineEmpty(2)

	cfg := chainServiceConfig{start: 100, batch: 500, window: 3}
	service := newChainService(t, chain.serve(), pool, cfg)
	for pass := 1; pass <= 2; pass++ {
		if err := service.indexOnce(ctx); err != nil {
			t.Fatalf("pass %d: %v", pass, err)
		}
		chain.mineEmpty(1)
	}

	assertMatchesChain(t, pool, chain, cfg.start)
	for _, r := range chain.getLogsRanges {
		if r[0] < cfg.start {
			t.Errorf("eth_getLogs [%d,%d] starts below INDEXER_START_BLOCK %d", r[0], r[1], cfg.start)
		}
	}
}

// Each pass rescans the rewind window. An operation must be reported once
// when it becomes canonical, again only when a reorg moves it, and never for
// a rescan that finds it unchanged.
func TestEachInclusionReportedOnceIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(99)
	chain.appendBlock([]fakeTx{{hash: "tx", ops: []fakeOp{{hash: "op", success: true}}}})

	cfg := chainServiceConfig{start: 100, batch: 500, window: 3}
	service := newChainService(t, chain.serve(), pool, cfg)
	var broadcasts broadcastLog
	service.OnOperationsIndexed = broadcasts.record

	for pass := 0; pass < 4; pass++ {
		if pass > 0 {
			chain.mineEmpty(1)
		}
		if err := service.indexOnce(ctx); err != nil {
			t.Fatalf("pass at head %d: %v", chain.head(), err)
		}
	}
	firstInclusion := canonicalEvents(chain.canonical(), 100, 100)["user_operations"]
	if got := broadcasts.take(); !slices.Equal(got, firstInclusion) {
		t.Errorf("reports across heads 100..103:\n  got:  %v\n  want: %v", got, firstInclusion)
	}

	// The same transaction is mined one block later on the new branch.
	chain.reorg(99, [][]fakeTx{nil, {{hash: "tx", ops: []fakeOp{{hash: "op", success: true}}}}, nil, nil, nil})
	for pass := 0; pass < 2; pass++ {
		if err := service.indexOnce(ctx); err != nil {
			t.Fatalf("pass after reorg at head %d: %v", chain.head(), err)
		}
		chain.mineEmpty(1)
	}
	moved := canonicalEvents(chain.canonical(), 101, 101)["user_operations"]
	if got := broadcasts.take(); !slices.Equal(got, moved) {
		t.Errorf("reports after the reorg:\n  got:  %v\n  want: %v", got, moved)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}

// With trimming on, a chain that falls below INDEXER_START_BLOCK takes the
// rows above it along. When the chain grows back with different blocks, the
// rows must be the new chain's.
func TestTrimBelowStartBlockRemovesOrphanedRowsIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(99)
	chain.appendBlock([]fakeTx{{hash: "tx-old", ops: []fakeOp{{hash: "op-old", success: true}}}})

	cfg := chainServiceConfig{start: 100, batch: 500, window: 3, trim: true}
	service := newChainService(t, chain.serve(), pool, cfg)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	chain.reorg(98, nil)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass with the safe head below the start block: %v", err)
	}
	chain.appendBlock(nil)
	chain.appendBlock([]fakeTx{{hash: "tx-new", ops: []fakeOp{{hash: "op-new", success: true}}}})
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass after the chain grew back: %v", err)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}

// A reorg can land between eth_getLogs and the block fetch. Whether it
// shortens the chain or replaces the block at the same height, the logs
// already read belong to an orphan: the pass must commit and report nothing,
// and a later pass must index the new chain.
func TestReorgBetweenLogsAndBlockFetchCommitsNothingIntegration(t *testing.T) {
	for _, tc := range []struct {
		name     string
		branches [][]fakeTx
	}{
		{name: "shortened", branches: nil},
		{name: "replaced", branches: [][]fakeTx{nil}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			pool := reorgTestPool(t)
			ctx := context.Background()
			chain := newFakeChain(t)
			chain.mineEmpty(99)

			cfg := chainServiceConfig{start: 99, batch: 500, window: 3}
			service := newChainService(t, chain.serve(), pool, cfg)
			var broadcasts broadcastLog
			service.OnOperationsIndexed = broadcasts.record
			if err := service.indexOnce(ctx); err != nil {
				t.Fatalf("first pass: %v", err)
			}

			chain.appendBlock([]fakeTx{{hash: "tx-orphan", ops: []fakeOp{{hash: "op-orphan", success: true}}}})
			var once sync.Once
			chain.mu.Lock()
			chain.beforeGetBlock = func() { once.Do(func() { chain.reorg(99, tc.branches) }) }
			chain.mu.Unlock()
			_ = service.indexOnce(ctx)

			if cursor, _ := readCursor(t, pool); cursor != 99 {
				t.Errorf("cursor = %d after the reorg, want 99", cursor)
			}
			if got := storedChainEvents(t, pool)["user_operations"]; len(got) != 0 {
				t.Errorf("stored orphan operations: %v", got)
			}
			if got := broadcasts.take(); len(got) != 0 {
				t.Errorf("reported orphan operations: %v", got)
			}

			chain.mineEmpty(2)
			if err := service.indexOnce(ctx); err != nil {
				t.Fatalf("pass after the chain grew: %v", err)
			}
			assertMatchesChain(t, pool, chain, cfg.start)
		})
	}
}

// A commit can span several eth_getLogs chunks. When the chain reorgs between
// two of them, the logs come from two forks, and an operation the fork moved
// can show up twice: once in an orphan block whose hash is cached, once in its
// new block. Nothing from that mix may be committed.
func TestReorgBetweenLogChunksMovingOperationIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(99)
	chain.appendBlock([]fakeTx{{hash: "tx-a", ops: []fakeOp{{hash: "op-a", success: true}}}})
	chain.mineEmpty(2)

	cfg := chainServiceConfig{start: 99, batch: 1, window: 3}
	service := newChainService(t, chain.serve(), pool, cfg)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	// The next pass rescans [99, 103] as one commit, in one-block chunks.
	// Right after the chunk for block 100, op-a moves to block 103.
	chain.mineEmpty(20)
	chunks := 0
	chain.mu.Lock()
	chain.afterGetLogs = func() {
		chunks++
		if chunks == 2 {
			chain.reorg(99, [][]fakeTx{nil, nil, nil, {{hash: "tx-a2", ops: []fakeOp{{hash: "op-a", success: true}}}}})
			chain.mineEmpty(19)
		}
	}
	chain.mu.Unlock()
	_ = service.indexOnce(ctx)
	chain.mu.Lock()
	chain.afterGetLogs = nil
	chain.mu.Unlock()

	chain.mineEmpty(1)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass after the reorg: %v", err)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}

// A faulty provider can return the same log twice. The copies are one
// inclusion, not two forks: indexing must go on, storing and reporting it once.
func TestDuplicateLogsFromProviderIndexOnceIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(99)
	chain.appendBlock([]fakeTx{{hash: "tx", ops: []fakeOp{{hash: "op", success: true}}}})
	chain.mu.Lock()
	chain.duplicateLogs = true
	chain.mu.Unlock()

	cfg := chainServiceConfig{start: 99, batch: 500, window: 3}
	service := newChainService(t, chain.serve(), pool, cfg)
	var broadcasts broadcastLog
	service.OnOperationsIndexed = broadcasts.record
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass with duplicated logs: %v", err)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
	want := canonicalEvents(chain.canonical(), 100, 100)["user_operations"]
	if got := broadcasts.take(); !slices.Equal(got, want) {
		t.Errorf("reports:\n  got:  %v\n  want: %v", got, want)
	}
}

// A fork re-includes an operation stored below the rewind window, and the
// original chain returns right after the indexer reads the new block's header,
// so the pass sees only orphan logs. The stored inclusion must survive: once
// the original chain is scanned again, the rows must be its rows.
func TestOrphanReinclusionKeepsInclusionBelowWindowIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	op := fakeOp{hash: "op", deployed: true, success: true}
	chain.mineEmpty(2)
	chain.appendBlock([]fakeTx{{hash: "tx-a", ops: []fakeOp{op}}})
	chain.mineEmpty(4)

	cfg := chainServiceConfig{start: 1, batch: 20, window: 2}
	service := newChainService(t, chain.serve(), pool, cfg)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("first pass: %v", err)
	}

	// Branch B forks at block 2 and re-includes op at block 8. The block 8
	// header is the only one the next pass fetches; right after it is
	// served, branch A comes back.
	chain.mineEmpty(3)
	branchA := chain.canonical()
	chain.reorg(2, make([][]fakeTx, 5))
	chain.appendBlock([]fakeTx{{hash: "tx-b", ops: []fakeOp{op}}})
	chain.mineEmpty(2)
	var once sync.Once
	chain.mu.Lock()
	chain.afterGetBlock = func() {
		once.Do(func() {
			chain.mu.Lock()
			chain.blocks = branchA
			chain.mu.Unlock()
		})
	}
	chain.mu.Unlock()
	_ = service.indexOnce(ctx)
	chain.mu.Lock()
	chain.afterGetBlock = nil
	chain.mu.Unlock()

	chain.mineEmpty(1)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass on branch A: %v", err)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}

// With trimming on, a chain that shrinks below an inclusion deletes it. When
// the same blocks come back, the inclusion is reported again, as I3 says.
func TestInclusionReturningAfterTrimIsReportedAgainIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()
	chain := newFakeChain(t)
	chain.mineEmpty(99)
	chain.appendBlock([]fakeTx{{hash: "tx", ops: []fakeOp{{hash: "op", success: true}}}})
	chain.mineEmpty(2)
	original := chain.canonical()

	cfg := chainServiceConfig{start: 99, batch: 500, window: 3, trim: true}
	service := newChainService(t, chain.serve(), pool, cfg)
	var broadcasts broadcastLog
	service.OnOperationsIndexed = broadcasts.record
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("first pass: %v", err)
	}
	inclusion := canonicalEvents(original, 100, 100)["user_operations"]
	if got := broadcasts.take(); !slices.Equal(got, inclusion) {
		t.Fatalf("first reports:\n  got:  %v\n  want: %v", got, inclusion)
	}

	chain.reorg(99, nil)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass after the chain shrank: %v", err)
	}
	assertMatchesChain(t, pool, chain, cfg.start)

	chain.mu.Lock()
	chain.blocks = original
	chain.mu.Unlock()
	chain.mineEmpty(1)
	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("pass after the blocks came back: %v", err)
	}
	if got := broadcasts.take(); !slices.Equal(got, inclusion) {
		t.Errorf("reports after the blocks came back:\n  got:  %v\n  want: %v", got, inclusion)
	}
	assertMatchesChain(t, pool, chain, cfg.start)
}
