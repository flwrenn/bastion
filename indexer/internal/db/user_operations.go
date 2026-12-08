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
// It returns the operations whose stored form is new: an operation stored
// before with the same transaction, log index, block, timestamp, and outcome
// is left out, since a client would see nothing change.
func ReplaceEventsFromBlock(
	ctx context.Context,
	pool *pgxpool.Pool,
	stateKey string,
	fromBlock uint64,
	toBlock uint64,
	operations []UserOperation,
	deployments []AccountDeployment,
	reverts []UserOperationRevert,
) ([]UserOperation, error) {
	if stateKey == "" {
		return nil, fmt.Errorf("state key is required")
	}
	if pool == nil {
		return nil, fmt.Errorf("pool is required")
	}
	if fromBlock > toBlock && fromBlock-1 != toBlock {
		return nil, fmt.Errorf("invalid block range: from %d > to %d", fromBlock, toBlock)
	}

	from, err := toInt64(fromBlock)
	if err != nil {
		return nil, fmt.Errorf("convert from block: %w", err)
	}
	if _, err := toInt64(toBlock); err != nil {
		return nil, fmt.Errorf("convert to block: %w", err)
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
		return nil, fmt.Errorf("begin tx: %w", err)
	}
	defer tx.Rollback(ctx)

	rows, err := tx.Query(ctx, `
		DELETE FROM user_operations
		WHERE block_number >= $1 OR user_op_hash = ANY($2)
		RETURNING user_op_hash, tx_hash, log_index, block_number, block_timestamp,
			success, actual_gas_cost::text, actual_gas_used::text
	`, from, hashes)
	if err != nil {
		return nil, fmt.Errorf("delete user_operations from block %d: %w", fromBlock, err)
	}
	replaced := make(map[string]struct{})
	for rows.Next() {
		var op UserOperation
		if err := rows.Scan(
			&op.UserOpHash, &op.TxHash, &op.LogIndex, &op.BlockNumber, &op.BlockTimestamp,
			&op.Success, &op.ActualGasCost, &op.ActualGasUsed,
		); err != nil {
			rows.Close()
			return nil, fmt.Errorf("scan deleted user_operation: %w", err)
		}
		replaced[inclusionKey(op)] = struct{}{}
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("delete user_operations from block %d: %w", fromBlock, err)
	}

	for _, table := range []string{"account_deployments", "user_operation_reverts"} {
		if _, err := tx.Exec(ctx,
			fmt.Sprintf("DELETE FROM %s WHERE block_number >= $1 OR user_op_hash = ANY($2)", table),
			from,
			hashes,
		); err != nil {
			return nil, fmt.Errorf("delete %s from block %d: %w", table, fromBlock, err)
		}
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
				return nil, fmt.Errorf("insert user_operation at index %d: %w", i, err)
			}
		}
		if err := results.Close(); err != nil {
			return nil, fmt.Errorf("close user_operations batch: %w", err)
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
				return nil, fmt.Errorf("insert account_deployment at index %d: %w", i, err)
			}
		}
		if err := results.Close(); err != nil {
			return nil, fmt.Errorf("close account_deployments batch: %w", err)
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
				return nil, fmt.Errorf("insert user_operation_revert at index %d: %w", i, err)
			}
		}
		if err := results.Close(); err != nil {
			return nil, fmt.Errorf("close user_operation_reverts batch: %w", err)
		}
	}

	if err := setStateTx(ctx, tx, stateKey, strconv.FormatUint(toBlock, 10)); err != nil {
		return nil, err
	}

	if err := tx.Commit(ctx); err != nil {
		return nil, fmt.Errorf("commit tx: %w", err)
	}

	var added []UserOperation
	for i := range operations {
		if _, ok := replaced[inclusionKey(operations[i])]; !ok {
			added = append(added, operations[i])
		}
	}
	return added, nil
}

func inclusionKey(op UserOperation) string {
	return fmt.Sprintf(
		"%x/%x/%d/%d/%d/%t/%s/%s",
		op.UserOpHash, op.TxHash, op.LogIndex, op.BlockNumber, op.BlockTimestamp,
		op.Success, op.ActualGasCost, op.ActualGasUsed,
	)
}

func toInt64(v uint64) (int64, error) {
	return numconv.Uint64ToInt64(v)
}
