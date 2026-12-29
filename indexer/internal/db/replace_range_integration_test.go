package db

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	rangeCursorKey = "test_cursor"

	pgCheckViolation = "23514"
)

var eventTables = []string{"user_operations", "account_deployments", "user_operation_reverts"}

func TestReplaceEventsFromBlockReplacesEverythingFromBlockIntegration(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()

	below := rangeOp("op-below", "tx-below", 99, 0)
	stale := rangeOp("op-stale", "tx-stale", 100, 1)
	staleFailed := rangeOp("op-stale-failed", "tx-stale-failed", 102, 1)
	above := rangeOp("op-above", "tx-above", 103, 0)

	if _, err := ReplaceEventsFromBlock(
		ctx, pool, rangeCursorKey, 99, 103,
		[]UserOperation{below, stale, staleFailed, above},
		[]AccountDeployment{rangeDeployment(below), rangeDeployment(stale), rangeDeployment(above)},
		[]UserOperationRevert{rangeRevert(below), rangeRevert(staleFailed), rangeRevert(above)},
	); err != nil {
		t.Fatalf("seed range: %v", err)
	}

	fresh := rangeOp("op-fresh", "tx-fresh", 101, 1)
	freshFailed := rangeOp("op-fresh-failed", "tx-fresh-failed", 102, 1)

	// Moving the cursor back to 102 must take the row at 103 with it.
	changes, err := ReplaceEventsFromBlock(
		ctx, pool, rangeCursorKey, 100, 102,
		[]UserOperation{fresh, freshFailed},
		[]AccountDeployment{rangeDeployment(fresh)},
		[]UserOperationRevert{rangeRevert(freshFailed)},
	)
	if err != nil {
		t.Fatalf("replace range: %v", err)
	}

	assertStoredEvents(t, pool, map[string][]string{
		"user_operations": {
			"block=99 log=0 tx=tx-below op=op-below",
			"block=101 log=1 tx=tx-fresh op=op-fresh",
			"block=102 log=1 tx=tx-fresh-failed op=op-fresh-failed",
		},
		"account_deployments": {
			"block=99 log=1000 tx=tx-below op=op-below",
			"block=101 log=1001 tx=tx-fresh op=op-fresh",
		},
		"user_operation_reverts": {
			"block=99 log=2000 tx=tx-below op=op-below",
			"block=102 log=2001 tx=tx-fresh-failed op=op-fresh-failed",
		},
	})
	assertCursor(t, pool, 102)
	assertOperations(t, "added", changes.Added, "op-fresh", "op-fresh-failed")
}

// A rescan that finds the same operations reports none of them as added.
func TestReplaceEventsFromBlockReportsOnlyNewInclusionsIntegration(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()

	kept := rangeOp("op-kept", "tx-kept", 100, 0)
	moved := rangeOp("op-moved", "tx-moved", 101, 0)
	if _, err := ReplaceEventsFromBlock(ctx, pool, rangeCursorKey, 100, 101, []UserOperation{kept, moved}, nil, nil); err != nil {
		t.Fatalf("seed range: %v", err)
	}

	// The same transaction mined one block later is a new inclusion.
	movedLater := rangeOp("op-moved", "tx-moved", 102, 0)
	changes, err := ReplaceEventsFromBlock(ctx, pool, rangeCursorKey, 100, 102, []UserOperation{kept, movedLater}, nil, nil)
	if err != nil {
		t.Fatalf("replace range: %v", err)
	}
	assertOperations(t, "added", changes.Added, "op-moved")
	if len(changes.Added) == 1 && changes.Added[0].BlockNumber != 102 {
		t.Errorf("added op-moved at block %d, want 102", changes.Added[0].BlockNumber)
	}

	// A fork can re-execute the same transaction at the same height and
	// timestamp with a different outcome; clients must hear about it.
	reexecuted := kept
	reexecuted.Success = false
	reexecuted.ActualGasCost = "30000"
	changes, err = ReplaceEventsFromBlock(ctx, pool, rangeCursorKey, 100, 102, []UserOperation{reexecuted, movedLater}, nil, nil)
	if err != nil {
		t.Fatalf("replace range again: %v", err)
	}
	assertOperations(t, "added after re-execution", changes.Added, "op-kept")

	// A re-executed failure can also revert with a different reason, which
	// clients display.
	for _, reason := range []string{"balance=5", "balance=7"} {
		failed := rangeRevert(reexecuted)
		failed.RevertReason = []byte(reason)
		changes, err = ReplaceEventsFromBlock(ctx, pool, rangeCursorKey, 100, 102, []UserOperation{reexecuted, movedLater}, nil, []UserOperationRevert{failed})
		if err != nil {
			t.Fatalf("replace range with revert reason %q: %v", reason, err)
		}
		assertOperations(t, "added after reverting with "+reason, changes.Added, "op-kept")
	}

	// A rescan with transaction enrichment turned on fills in the target and
	// calldata, which clients display.
	enriched := movedLater
	enriched.Target = make([]byte, 20)
	enriched.Target[19] = 0xaa
	enriched.Calldata = []byte{0xa9, 0x05, 0x9c, 0xbb}
	failed := rangeRevert(reexecuted)
	failed.RevertReason = []byte("balance=7")
	changes, err = ReplaceEventsFromBlock(ctx, pool, rangeCursorKey, 100, 102, []UserOperation{reexecuted, enriched}, nil, []UserOperationRevert{failed})
	if err != nil {
		t.Fatalf("replace range with enrichment: %v", err)
	}
	assertOperations(t, "added after enrichment", changes.Added, "op-moved")

	// So does the flag for the deployment of the account.
	changes, err = ReplaceEventsFromBlock(ctx, pool, rangeCursorKey, 100, 102, []UserOperation{reexecuted, enriched}, []AccountDeployment{rangeDeployment(enriched)}, []UserOperationRevert{failed})
	if err != nil {
		t.Fatalf("replace range with a deployment: %v", err)
	}
	assertOperations(t, "added after a deployment", changes.Added, "op-moved")
	if !changes.Withdrawn {
		t.Error("the row without the deployment flag was not reported as withdrawn")
	}
	changes, err = ReplaceEventsFromBlock(ctx, pool, rangeCursorKey, 100, 102, []UserOperation{reexecuted, enriched}, []AccountDeployment{rangeDeployment(enriched)}, []UserOperationRevert{failed})
	if err != nil {
		t.Fatalf("replace range with nothing new: %v", err)
	}
	if len(changes.Added) != 0 || changes.Withdrawn {
		t.Errorf("a rescan that changed nothing reported %+v", changes)
	}
}

// A reorg usually re-includes the same UserOperation in a different
// transaction. The stale deployment and revert rows share its user_op_hash, so
// they have to be gone before the new ones can satisfy UNIQUE (user_op_hash),
// even when the stale rows sit below fromBlock.
func TestReplaceEventsFromBlockReincludedOperationIntegration(t *testing.T) {
	for _, originalBlock := range []int64{100, 90} {
		t.Run(fmt.Sprintf("original_block=%d", originalBlock), func(t *testing.T) {
			pool := testPool(t)
			ctx := context.Background()

			original := rangeOp("op-reincluded", "tx-original", originalBlock, 0)
			other := rangeOp("op-other", "tx-other", 95, 0)
			if _, err := ReplaceEventsFromBlock(
				ctx, pool, rangeCursorKey, 90, 101,
				[]UserOperation{original, other},
				[]AccountDeployment{rangeDeployment(original)},
				[]UserOperationRevert{rangeRevert(original)},
			); err != nil {
				t.Fatalf("seed range: %v", err)
			}

			reincluded := rangeOp("op-reincluded", "tx-reorged", 101, 3)
			changes, err := ReplaceEventsFromBlock(
				ctx, pool, rangeCursorKey, 100, 101,
				[]UserOperation{reincluded},
				[]AccountDeployment{rangeDeployment(reincluded)},
				[]UserOperationRevert{rangeRevert(reincluded)},
			)
			if err != nil {
				t.Fatalf("replace range: %v", err)
			}

			assertStoredEvents(t, pool, map[string][]string{
				"user_operations": {
					"block=95 log=0 tx=tx-other op=op-other",
					"block=101 log=3 tx=tx-reorged op=op-reincluded",
				},
				"account_deployments":    {"block=101 log=1003 tx=tx-reorged op=op-reincluded"},
				"user_operation_reverts": {"block=101 log=2003 tx=tx-reorged op=op-reincluded"},
			})
			assertCursor(t, pool, 101)
			assertOperations(t, "added", changes.Added, "op-reincluded")
		})
	}
}

func TestReplaceEventsFromBlockRollsBackOnFailureIntegration(t *testing.T) {
	for _, failingTable := range eventTables {
		t.Run(failingTable, func(t *testing.T) {
			pool := testPool(t)
			ctx := context.Background()

			seeded := rangeOp("op-seeded", "tx-seeded", 100, 0)
			if _, err := ReplaceEventsFromBlock(
				ctx, pool, rangeCursorKey, 100, 102,
				[]UserOperation{seeded},
				[]AccountDeployment{rangeDeployment(seeded)},
				[]UserOperationRevert{rangeRevert(seeded)},
			); err != nil {
				t.Fatalf("seed range: %v", err)
			}

			// The batch is valid up to its last row in failingTable, so the
			// range delete and every earlier insert have already run inside
			// the transaction when the CHECK on user_op_hash length fires.
			first := rangeOp("op-first", "tx-first", 101, 0)
			second := rangeOp("op-second", "tx-second", 102, 0)
			operations := []UserOperation{first, second}
			deployments := []AccountDeployment{rangeDeployment(first), rangeDeployment(second)}
			reverts := []UserOperationRevert{rangeRevert(first), rangeRevert(second)}

			truncated := second.UserOpHash[:31]
			switch failingTable {
			case "user_operations":
				operations[1].UserOpHash = truncated
			case "account_deployments":
				deployments[1].UserOpHash = truncated
			case "user_operation_reverts":
				reverts[1].UserOpHash = truncated
			}

			_, err := ReplaceEventsFromBlock(
				ctx, pool, rangeCursorKey, 100, 104,
				operations, deployments, reverts,
			)

			var pgErr *pgconn.PgError
			if !errors.As(err, &pgErr) {
				t.Fatalf("replace range error = %v, want a Postgres error", err)
			}
			if pgErr.Code != pgCheckViolation || pgErr.TableName != failingTable {
				t.Fatalf(
					"replace range failed with code %s on table %q, want %s on %q: %v",
					pgErr.Code, pgErr.TableName, pgCheckViolation, failingTable, err,
				)
			}

			assertStoredEvents(t, pool, map[string][]string{
				"user_operations":        {"block=100 log=0 tx=tx-seeded op=op-seeded"},
				"account_deployments":    {"block=100 log=1000 tx=tx-seeded op=op-seeded"},
				"user_operation_reverts": {"block=100 log=2000 tx=tx-seeded op=op-seeded"},
			})
			assertCursor(t, pool, 102)
		})
	}
}

func rangeOp(opLabel, txLabel string, block int64, logIdx int32) UserOperation {
	sender := make([]byte, 20)
	sender[19] = 0x01

	return UserOperation{
		UserOpHash:     bytes32(opLabel),
		Sender:         sender,
		Paymaster:      make([]byte, 20),
		Nonce:          "0",
		Success:        true,
		ActualGasCost:  "21000",
		ActualGasUsed:  "21000",
		TxHash:         bytes32(txLabel),
		BlockNumber:    block,
		BlockTimestamp: 1700000000 + block,
		LogIndex:       logIdx,
	}
}

// rangeDeployment and rangeRevert place their log at a fixed offset from the
// operation's log index so the three events of one operation never collide on
// (tx_hash, log_index) within a table.
func rangeDeployment(op UserOperation) AccountDeployment {
	return AccountDeployment{
		UserOpHash:     op.UserOpHash,
		Sender:         op.Sender,
		Factory:        make([]byte, 20),
		Paymaster:      op.Paymaster,
		TxHash:         op.TxHash,
		BlockNumber:    op.BlockNumber,
		BlockTimestamp: op.BlockTimestamp,
		LogIndex:       1000 + op.LogIndex,
	}
}

func rangeRevert(op UserOperation) UserOperationRevert {
	return UserOperationRevert{
		UserOpHash:     op.UserOpHash,
		Sender:         op.Sender,
		Nonce:          op.Nonce,
		RevertReason:   []byte("boom"),
		TxHash:         op.TxHash,
		BlockNumber:    op.BlockNumber,
		BlockTimestamp: op.BlockTimestamp,
		LogIndex:       2000 + op.LogIndex,
	}
}

func assertStoredEvents(t *testing.T, pool *pgxpool.Pool, want map[string][]string) {
	t.Helper()

	for _, table := range eventTables {
		got := storedEvents(t, pool, table)
		if !slices.Equal(got, want[table]) {
			t.Errorf(
				"%s rows:\n  got:\n    %s\n  want:\n    %s",
				table,
				strings.Join(got, "\n    "),
				strings.Join(want[table], "\n    "),
			)
		}
	}
}

// storedEvents returns one line per row of an event table in block order.
// Hashes print as the label bytes32 was given, so a mismatch reads as fixture
// names instead of hex.
func storedEvents(t *testing.T, pool *pgxpool.Pool, table string) []string {
	t.Helper()

	rows, err := pool.Query(context.Background(), fmt.Sprintf(
		"SELECT block_number, log_index, tx_hash, user_op_hash FROM %s ORDER BY block_number, log_index, tx_hash",
		table,
	))
	if err != nil {
		t.Fatalf("query %s: %v", table, err)
	}
	defer rows.Close()

	var lines []string
	for rows.Next() {
		var (
			block      int64
			logIdx     int32
			txHash     []byte
			userOpHash []byte
		)
		if err := rows.Scan(&block, &logIdx, &txHash, &userOpHash); err != nil {
			t.Fatalf("scan %s row: %v", table, err)
		}
		lines = append(lines, fmt.Sprintf(
			"block=%d log=%d tx=%s op=%s",
			block, logIdx, hashLabel(txHash), hashLabel(userOpHash),
		))
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("read %s rows: %v", table, err)
	}

	return lines
}

func hashLabel(hash []byte) string {
	return strings.TrimRight(string(hash), "\x00")
}

func assertOperations(t *testing.T, what string, got []UserOperation, wantLabels ...string) {
	t.Helper()

	labels := make([]string, 0, len(got))
	for _, op := range got {
		labels = append(labels, hashLabel(op.UserOpHash))
	}
	if !slices.Equal(labels, wantLabels) {
		t.Errorf("%s operations = %v, want %v", what, labels, wantLabels)
	}
}

func assertCursor(t *testing.T, pool *pgxpool.Pool, want uint64) {
	t.Helper()

	got, ok, err := GetStateUint64(context.Background(), pool, rangeCursorKey)
	if err != nil {
		t.Fatalf("read cursor: %v", err)
	}
	if !ok {
		t.Fatalf("cursor missing, want %d", want)
	}
	if got != want {
		t.Errorf("cursor = %d, want %d", got, want)
	}
}
