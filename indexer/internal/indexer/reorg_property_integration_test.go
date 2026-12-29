package indexer

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"math/rand/v2"
	"os"
	"slices"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// TestReorgInvariantsHoldUnderRandomReorgsIntegration drives the indexer
// through random histories of mining, reorgs, and RPC failures injected part
// way through a pass, and checks I1-I5 after every pass.
//
// Reorgs that fork below the next pass's rescan range are deeper than the
// design handles. After one, only the structural invariants are checked:
// liveness, no row outside [start, cursor], one row per user_op_hash, I2, I3
// and I4.
//
// The histories vary the start block, batch size, confirmations, rewind
// window, cursor trimming, and the RPC response size limit.
//
// INDEXER_PROPERTY_RUNS sets the number of histories (default 40) and
// INDEXER_PROPERTY_SEED replays one.
func TestReorgInvariantsHoldUnderRandomReorgsIntegration(t *testing.T) {
	pool := reorgTestPool(t)

	runs := 40
	if v := os.Getenv("INDEXER_PROPERTY_RUNS"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			t.Fatalf("INDEXER_PROPERTY_RUNS=%q: want a positive integer", v)
		}
		runs = n
	}
	firstSeed := uint64(time.Now().UnixNano())
	if v := os.Getenv("INDEXER_PROPERTY_SEED"); v != "" {
		seed, err := strconv.ParseUint(v, 10, 64)
		if err != nil {
			t.Fatalf("INDEXER_PROPERTY_SEED=%q: %v", v, err)
		}
		firstSeed, runs = seed, 1
	}

	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(io.Discard, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	var stats propertyStats
	for i := range runs {
		seed := firstSeed + uint64(i)
		if !t.Run(fmt.Sprintf("seed=%d", seed), func(t *testing.T) {
			runReorgHistory(t, pool, seed, &stats)
		}) {
			break
		}
	}
	t.Logf(
		"%d histories, %d passes (%d with an injected failure), %d shallow and %d deep reorgs, "+
			"%d histories still diverging from the chain after a deep reorg",
		stats.histories, stats.passes, stats.failedPasses, stats.shallowReorgs, stats.deepReorgs, stats.divergedAfterDeep,
	)
}

type propertyStats struct {
	histories, passes, failedPasses int
	shallowReorgs, deepReorgs       int
	divergedAfterDeep               int
}

type reorgHistory struct {
	t     *testing.T
	rng   *rand.Rand
	chain *fakeChain
	cfg   chainServiceConfig

	nextOp, nextTx int
	pending        []fakeTx // dropped by a reorg, waiting to be re-mined
	versions       [][]fakeBlock
	deep           bool
	trace          []string
}

func runReorgHistory(t *testing.T, pool *pgxpool.Pool, seed uint64, stats *propertyStats) {
	ctx := context.Background()
	if _, err := pool.Exec(ctx, "TRUNCATE user_operations, account_deployments, user_operation_reverts, indexer_state"); err != nil {
		t.Fatalf("reset tables: %v", err)
	}

	rng := rand.New(rand.NewPCG(seed, seed^0x9e3779b97f4a7c15))
	h := &reorgHistory{
		t:     t,
		rng:   rng,
		chain: newFakeChain(t),
		cfg: chainServiceConfig{
			start:         uint64(rng.IntN(5)),
			batch:         uint64(1 + rng.IntN(5)),
			confirmations: uint64(rng.IntN(3)),
			window:        uint64(rng.IntN(5)),
			trim:          rng.IntN(2) == 0,
		},
	}
	// A third of the histories cap eth_getLogs responses at about 15 logs,
	// so wide ranges are fetched in halves. One block never exceeds it.
	if rng.IntN(3) == 0 {
		h.cfg.responseMax = 12_000
	}
	h.logf("config %+v", h.cfg)
	for range rng.IntN(8) {
		h.mineBlock()
	}
	h.snapshot()

	service := newChainService(t, h.chain.serve(), pool, h.cfg)
	var broadcasts broadcastLog
	service.OnOperationsIndexed = broadcasts.record
	service.OnOperationsWithdrawn = broadcasts.withdraw
	stats.histories++

	steps := 20 + rng.IntN(10)
	for step := 0; step <= steps; step++ {
		final := step == steps
		switch {
		case final:
			// Converge: a pass with no failure once the safe head has passed
			// the cursor, which a reorg to a shorter chain can leave ahead.
			n := uint64(1)
			if cursor, ok := readCursor(t, pool); ok && cursor+h.cfg.confirmations+1 > h.chain.head()+n {
				n = cursor + h.cfg.confirmations + 1 - h.chain.head()
			}
			h.chain.mineEmpty(int(n))
			h.snapshot()
			h.logf("mine %d empty (final)", n)
		case rng.IntN(3) == 0:
			if h.reorg(pool) {
				stats.deepReorgs++
			} else {
				stats.shallowReorgs++
			}
		default:
			n := 1 + rng.IntN(3)
			for range n {
				h.mineBlock()
			}
			h.snapshot()
			h.logf("mine %d", n)
		}

		failCall := 0
		if !final && rng.IntN(10) < 3 {
			failCall = 1 + rng.IntN(4)
			stats.failedPasses++
		}
		stats.passes++
		h.pass(ctx, pool, service, &broadcasts, failCall, final)
		if t.Failed() {
			t.Logf("replay with INDEXER_PROPERTY_SEED=%d\n%s", seed, strings.Join(h.trace, "\n"))
			return
		}
	}

	if h.deep {
		cursor, ok := readCursor(t, pool)
		if chainMismatch(storedChainEvents(t, pool), h.chain.canonical(), h.cfg.start, cursor, ok) != "" {
			stats.divergedAfterDeep++
		}
	}
}

func (h *reorgHistory) logf(format string, args ...any) {
	h.trace = append(h.trace, fmt.Sprintf(format, args...))
}

func (h *reorgHistory) snapshot() {
	h.versions = append(h.versions, h.chain.canonical())
}

// blockTxs draws 0-2 transactions, re-mining dropped ones half the time.
func (h *reorgHistory) blockTxs() []fakeTx {
	var txs []fakeTx
	for range h.rng.IntN(3) {
		if len(h.pending) > 0 && h.rng.IntN(2) == 0 {
			i := h.rng.IntN(len(h.pending))
			tx := h.pending[i]
			h.pending = slices.Delete(h.pending, i, i+1)
			if h.rng.IntN(2) == 0 {
				h.nextTx++
				tx = fakeTx{hash: fmt.Sprintf("tx-%d", h.nextTx), ops: tx.ops}
			}
			txs = append(txs, tx)
			continue
		}
		h.nextTx++
		tx := fakeTx{hash: fmt.Sprintf("tx-%d", h.nextTx)}
		for range 1 + h.rng.IntN(2) {
			h.nextOp++
			reverted := h.rng.IntN(4) == 0
			tx.ops = append(tx.ops, fakeOp{
				hash:     fmt.Sprintf("op-%d", h.nextOp),
				deployed: h.rng.IntN(3) == 0,
				reverted: reverted,
				success:  !reverted,
			})
		}
		txs = append(txs, tx)
	}
	return txs
}

func (h *reorgHistory) mineBlock() {
	h.chain.appendBlock(h.blockTxs())
}

// reorg forks the chain and reports whether the fork is deeper than the next
// pass rescans.
func (h *reorgHistory) reorg(pool *pgxpool.Pool) bool {
	head := h.chain.head()
	maxDepth := h.cfg.confirmations + h.cfg.window + 2
	if h.rng.IntN(7) == 0 {
		maxDepth = 12
	}
	depth := 1 + uint64(h.rng.IntN(int(maxDepth)))
	if depth > head {
		depth = head
	}
	keep := head - depth

	for _, b := range h.chain.canonical()[keep+1:] {
		h.pending = append(h.pending, b.txs...)
	}
	length := int(depth) - 2 + h.rng.IntN(5)
	if length < 0 {
		length = 0
	}
	replacement := make([][]fakeTx, length)
	for i := range replacement {
		replacement[i] = h.blockTxs()
	}
	h.chain.reorg(keep, replacement)
	h.snapshot()

	deep := false
	if cursor, ok := readCursor(h.t, pool); ok {
		rescanFrom := h.cfg.start
		if cursor > h.cfg.window && cursor-h.cfg.window > rescanFrom {
			rescanFrom = cursor - h.cfg.window
		}
		deep = keep+1 < rescanFrom
	}
	h.deep = h.deep || deep
	h.logf("reorg keep=%d depth=%d new_len=%d deep=%v", keep, depth, length, deep)
	return deep
}

func (h *reorgHistory) pass(ctx context.Context, pool *pgxpool.Pool, service *Service, broadcasts *broadcastLog, failCall int, final bool) {
	t := h.t
	beforeRows := storedChainEvents(t, pool)
	beforeCursor, hadCursor := readCursor(t, pool)
	h.chain.mu.Lock()
	h.chain.getLogsRanges = nil
	h.chain.mu.Unlock()

	h.chain.resetCalls(failCall)
	err := service.indexOnce(ctx)
	h.chain.resetCalls(0)

	afterRows := storedChainEvents(t, pool)
	cursor, hasCursor := readCursor(t, pool)
	head := h.chain.head()
	safeHead := uint64(0)
	if head >= h.cfg.confirmations {
		safeHead = head - h.cfg.confirmations
	}
	h.logf("  pass fail_call=%d head=%d cursor %d->%d err=%v", failCall, head, beforeCursor, cursor, err)

	// Liveness: without an injected failure every pass succeeds.
	if failCall == 0 && err != nil {
		t.Errorf("pass without injected failure returned %v", err)
	}

	// I1, I5.
	if !h.deep {
		matched := false
		for i := len(h.versions) - 1; i >= 0 && !matched; i-- {
			matched = chainMismatch(afterRows, h.versions[i], h.cfg.start, cursor, hasCursor) == ""
		}
		if !matched {
			t.Errorf("I1: rows match no chain version in [%d, cursor=%d]; against the current chain:\n  %s",
				h.cfg.start, cursor, chainMismatch(afterRows, h.chain.canonical(), h.cfg.start, cursor, hasCursor))
		}
		if final {
			if diff := chainMismatch(afterRows, h.chain.canonical(), h.cfg.start, cursor, hasCursor); diff != "" {
				t.Errorf("I1: after a clean pass the rows still differ from the chain:\n  %s", diff)
			}
		}
	}
	for table, lines := range afterRows {
		seen := map[string]bool{}
		for _, line := range lines {
			block, op := parseStoredLine(line)
			if !hasCursor || block > cursor || block < h.cfg.start {
				t.Errorf("I1/I4: %s row %q lies outside [%d, cursor=%d]", table, line, h.cfg.start, cursor)
			}
			if seen[op] {
				t.Errorf("%s holds more than one row for %s", table, op)
			}
			seen[op] = true
		}
	}

	// I2.
	if hadCursor && (!hasCursor || cursor < beforeCursor) {
		if !h.cfg.trim || beforeCursor <= safeHead || cursor != safeHead {
			t.Errorf("I2: cursor moved %d -> %d (safe head %d, trim %v)", beforeCursor, cursor, safeHead, h.cfg.trim)
		}
	}

	// I3: the reports equal the user_operations rows the pass added.
	before := map[string]bool{}
	for _, line := range beforeRows["user_operations"] {
		before[line] = true
	}
	var added []string
	for _, line := range afterRows["user_operations"] {
		if !before[line] {
			added = append(added, line)
		}
	}
	reported := broadcasts.take()
	slices.Sort(reported)
	slices.Sort(added)
	if !slices.Equal(reported, added) {
		t.Errorf("I3: reported %v, but the pass added %v", reported, added)
	}

	gone := slices.ContainsFunc(beforeRows["user_operations"], func(line string) bool {
		return !slices.Contains(afterRows["user_operations"], line)
	})
	if withdrawn := broadcasts.takeWithdrawn(); withdrawn != gone {
		t.Errorf("I3: withdrawal reported = %v, but the pass dropped or moved a row = %v", withdrawn, gone)
	}

	// I4.
	h.chain.mu.Lock()
	ranges := h.chain.getLogsRanges
	h.chain.mu.Unlock()
	for _, r := range ranges {
		if r[0] < h.cfg.start {
			t.Errorf("I4: eth_getLogs [%d,%d] starts below start block %d", r[0], r[1], h.cfg.start)
		}
	}
}

func parseStoredLine(line string) (uint64, string) {
	var block uint64
	var op string
	for _, field := range strings.Fields(line) {
		key, value, _ := strings.Cut(field, "=")
		switch key {
		case "block":
			block, _ = strconv.ParseUint(value, 10, 64)
		case "op":
			op = value
		}
	}
	return block, op
}
