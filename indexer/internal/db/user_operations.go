package db

import (
	"context"
	"fmt"
	"strconv"

	"github.com/flwrenn/bastion/indexer/internal/numconv"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const upsertUserOperationSQL = `
	INSERT INTO user_operations (
		user_op_hash,
		sender,
		paymaster,
		target,
		calldata,
		nonce,
		success,
		actual_gas_cost,
		actual_gas_used,
		tx_hash,
		block_number,
		block_timestamp,
		log_index
	)
	VALUES (
		$1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
	)
	ON CONFLICT (tx_hash, log_index) DO UPDATE SET
		user_op_hash = EXCLUDED.user_op_hash,
		sender = EXCLUDED.sender,
		paymaster = EXCLUDED.paymaster,
		target = EXCLUDED.target,
		calldata = EXCLUDED.calldata,
		nonce = EXCLUDED.nonce,
		success = EXCLUDED.success,
		actual_gas_cost = EXCLUDED.actual_gas_cost,
		actual_gas_used = EXCLUDED.actual_gas_used,
		block_number = EXCLUDED.block_number,
		block_timestamp = EXCLUDED.block_timestamp
`

const upsertAccountDeploymentSQL = `
	INSERT INTO account_deployments (
		user_op_hash,
		sender,
		factory,
		paymaster,
		tx_hash,
		block_number,
		block_timestamp,
		log_index
	)
	VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
	ON CONFLICT (tx_hash, log_index) DO UPDATE SET
		user_op_hash = EXCLUDED.user_op_hash,
		sender = EXCLUDED.sender,
		factory = EXCLUDED.factory,
		paymaster = EXCLUDED.paymaster,
		block_number = EXCLUDED.block_number,
		block_timestamp = EXCLUDED.block_timestamp
`

const upsertUserOperationRevertSQL = `
	INSERT INTO user_operation_reverts (
		user_op_hash,
		sender,
		nonce,
		revert_reason,
		tx_hash,
		block_number,
		block_timestamp,
		log_index
	)
	VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
	ON CONFLICT (tx_hash, log_index) DO UPDATE SET
		user_op_hash = EXCLUDED.user_op_hash,
		sender = EXCLUDED.sender,
		nonce = EXCLUDED.nonce,
		revert_reason = EXCLUDED.revert_reason,
		block_number = EXCLUDED.block_number,
		block_timestamp = EXCLUDED.block_timestamp
`

// Changes is what one commit did to the stored operations, as a client sees it.
type Changes struct {
	// Added holds the operations whose stored form is new.
	Added []UserOperation
	// Withdrawn is set when a form stored before is gone: a reorg or a cursor
	// trim dropped the operation, or a rescan stored it differently, which also
	// adds its new form.
	Withdrawn bool
}

// ReplaceEventsFromBlock makes the stored events at and above fromBlock equal
// the given events and sets the cursor to toBlock, in one transaction. The
// events must lie in [fromBlock, toBlock]; rows above toBlock are deleted, so
// no row is ever left above the cursor. toBlock may be fromBlock-1, which only
// deletes.
//
// EntryPoint consumes a nonce per UserOperation, so a user_op_hash is included
// at most once on a canonical chain. An incoming event whose hash is already
// stored below fromBlock therefore means a reorg deeper than the rescan moved
// the operation, and every stored row of that operation is replaced.
//
// It returns what a client would see change. An operation stored before with the
// same transaction, log index, block, timestamp, outcome, revert reason, target,
// calldata, and deployment flag is not part of it.
func ReplaceEventsFromBlock(
	ctx context.Context,
	pool *pgxpool.Pool,
	stateKey string,
	fromBlock uint64,
	toBlock uint64,
	operations []UserOperation,
	deployments []AccountDeployment,
	reverts []UserOperationRevert,
) (Changes, error) {
	if stateKey == "" {
		return Changes{}, fmt.Errorf("state key is required")
	}
	if pool == nil {
		return Changes{}, fmt.Errorf("pool is required")
	}
	if fromBlock > toBlock && fromBlock-1 != toBlock {
		return Changes{}, fmt.Errorf("invalid block range: from %d > to %d", fromBlock, toBlock)
	}

	from, err := toInt64(fromBlock)
	if err != nil {
		return Changes{}, fmt.Errorf("convert from block: %w", err)
	}
	if _, err := toInt64(toBlock); err != nil {
		return Changes{}, fmt.Errorf("convert to block: %w", err)
	}

	hashes := make([][]byte, 0, len(operations)+len(deployments)+len(reverts))
	for i := range operations {
		hashes = append(hashes, operations[i].UserOpHash)
	}
	for i := range deployments {
		hashes = append(hashes, deployments[i].UserOpHash)
	}
	for i := range reverts {
		hashes = append(hashes, reverts[i].UserOpHash)
	}

	tx, err := pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return Changes{}, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	rows, err := tx.Query(ctx, `
		DELETE FROM user_operations
		WHERE block_number >= $1 OR user_op_hash = ANY($2)
		RETURNING user_op_hash, tx_hash, log_index, block_number, block_timestamp,
			success, actual_gas_cost::text, actual_gas_used::text, target, calldata,
			EXISTS (SELECT 1 FROM account_deployments d WHERE d.user_op_hash = user_operations.user_op_hash)
	`, from, hashes)
	if err != nil {
		return Changes{}, fmt.Errorf("delete user_operations from block %d: %w", fromBlock, err)
	}
	var deleted []UserOperation
	for rows.Next() {
		var op UserOperation
		if err := rows.Scan(
			&op.UserOpHash, &op.TxHash, &op.LogIndex, &op.BlockNumber, &op.BlockTimestamp,
			&op.Success, &op.ActualGasCost, &op.ActualGasUsed, &op.Target, &op.Calldata,
			&op.AccountDeployed,
		); err != nil {
			rows.Close()
			return Changes{}, fmt.Errorf("scan deleted user_operation: %w", err)
		}
		deleted = append(deleted, op)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return Changes{}, fmt.Errorf("delete user_operations from block %d: %w", fromBlock, err)
	}

	if _, err := tx.Exec(ctx,
		"DELETE FROM account_deployments WHERE block_number >= $1 OR user_op_hash = ANY($2)",
		from,
		hashes,
	); err != nil {
		return Changes{}, fmt.Errorf("delete account_deployments from block %d: %w", fromBlock, err)
	}

	rows, err = tx.Query(ctx, `
		DELETE FROM user_operation_reverts
		WHERE block_number >= $1 OR user_op_hash = ANY($2)
		RETURNING user_op_hash, revert_reason
	`, from, hashes)
	if err != nil {
		return Changes{}, fmt.Errorf("delete user_operation_reverts from block %d: %w", fromBlock, err)
	}
	deletedReasons := make(map[string][]byte)
	for rows.Next() {
		var hash, reason []byte
		if err := rows.Scan(&hash, &reason); err != nil {
			rows.Close()
			return Changes{}, fmt.Errorf("scan deleted user_operation_revert: %w", err)
		}
		deletedReasons[string(hash)] = reason
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return Changes{}, fmt.Errorf("delete user_operation_reverts from block %d: %w", fromBlock, err)
	}

	replaced := make(map[string]struct{}, len(deleted))
	for _, op := range deleted {
		replaced[inclusionKey(op, deletedReasons[string(op.UserOpHash)], op.AccountDeployed)] = struct{}{}
	}

	// Batch-upsert each table.
	if len(operations) > 0 {
		batch := &pgx.Batch{}
		for i := range operations {
			op := operations[i]
			batch.Queue(
				upsertUserOperationSQL,
				op.UserOpHash,
				op.Sender,
				op.Paymaster,
				op.Target,
				op.Calldata,
				op.Nonce,
				op.Success,
				op.ActualGasCost,
				op.ActualGasUsed,
				op.TxHash,
				op.BlockNumber,
				op.BlockTimestamp,
				op.LogIndex,
			)
		}
		results := tx.SendBatch(ctx, batch)
		for i := range operations {
			if _, err := results.Exec(); err != nil {
				_ = results.Close()
				return Changes{}, fmt.Errorf("insert user_operation at index %d: %w", i, err)
			}
		}
		if err := results.Close(); err != nil {
			return Changes{}, fmt.Errorf("close user_operations batch: %w", err)
		}
	}

	if len(deployments) > 0 {
		batch := &pgx.Batch{}
		for i := range deployments {
			d := deployments[i]
			batch.Queue(
				upsertAccountDeploymentSQL,
				d.UserOpHash,
				d.Sender,
				d.Factory,
				d.Paymaster,
				d.TxHash,
				d.BlockNumber,
				d.BlockTimestamp,
				d.LogIndex,
			)
		}
		results := tx.SendBatch(ctx, batch)
		for i := range deployments {
			if _, err := results.Exec(); err != nil {
				_ = results.Close()
				return Changes{}, fmt.Errorf("insert account_deployment at index %d: %w", i, err)
			}
		}
		if err := results.Close(); err != nil {
			return Changes{}, fmt.Errorf("close account_deployments batch: %w", err)
		}
	}

	if len(reverts) > 0 {
		batch := &pgx.Batch{}
		for i := range reverts {
			r := reverts[i]
			batch.Queue(
				upsertUserOperationRevertSQL,
				r.UserOpHash,
				r.Sender,
				r.Nonce,
				r.RevertReason,
				r.TxHash,
				r.BlockNumber,
				r.BlockTimestamp,
				r.LogIndex,
			)
		}
		results := tx.SendBatch(ctx, batch)
		for i := range reverts {
			if _, err := results.Exec(); err != nil {
				_ = results.Close()
				return Changes{}, fmt.Errorf("insert user_operation_revert at index %d: %w", i, err)
			}
		}
		if err := results.Close(); err != nil {
			return Changes{}, fmt.Errorf("close user_operation_reverts batch: %w", err)
		}
	}

	if err := setStateTx(ctx, tx, stateKey, strconv.FormatUint(toBlock, 10)); err != nil {
		return Changes{}, err
	}

	if err := tx.Commit(ctx); err != nil {
		return Changes{}, fmt.Errorf("commit tx: %w", err)
	}

	reasons := make(map[string][]byte, len(reverts))
	for i := range reverts {
		reasons[string(reverts[i].UserOpHash)] = reverts[i].RevertReason
	}
	deployed := make(map[string]bool, len(deployments))
	for i := range deployments {
		deployed[string(deployments[i].UserOpHash)] = true
	}
	var changes Changes
	for i := range operations {
		hash := string(operations[i].UserOpHash)
		key := inclusionKey(operations[i], reasons[hash], deployed[hash])
		if _, ok := replaced[key]; ok {
			delete(replaced, key)
		} else {
			changes.Added = append(changes.Added, operations[i])
		}
	}
	changes.Withdrawn = len(replaced) > 0
	return changes, nil
}

// LowestStoredBlockBelow returns the lowest block below beforeBlock that holds
// a stored row of any of the given operations, and whether one exists.
func LowestStoredBlockBelow(ctx context.Context, pool *pgxpool.Pool, hashes [][]byte, beforeBlock uint64) (uint64, bool, error) {
	before, err := toInt64(beforeBlock)
	if err != nil {
		return 0, false, fmt.Errorf("convert before block: %w", err)
	}
	var lowest *int64
	if err := pool.QueryRow(ctx,
		"SELECT min(block_number) FROM user_operations WHERE user_op_hash = ANY($1) AND block_number < $2",
		hashes, before,
	).Scan(&lowest); err != nil {
		return 0, false, fmt.Errorf("find lowest stored block below %d: %w", beforeBlock, err)
	}
	if lowest == nil {
		return 0, false, nil
	}
	return uint64(*lowest), true, nil
}

func inclusionKey(op UserOperation, revertReason []byte, deployed bool) string {
	return fmt.Sprintf(
		"%x/%x/%d/%d/%d/%t/%s/%s/%x/%x/%x/%t",
		op.UserOpHash, op.TxHash, op.LogIndex, op.BlockNumber, op.BlockTimestamp,
		op.Success, op.ActualGasCost, op.ActualGasUsed, revertReason, op.Target, op.Calldata, deployed,
	)
}

func toInt64(v uint64) (int64, error) {
	return numconv.Uint64ToInt64(v)
}
