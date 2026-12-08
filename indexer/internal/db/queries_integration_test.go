package db

import (
	"context"
	"fmt"
	"os"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// testPool creates an isolated Postgres schema for the test, runs migrations
// inside it, and returns a pool with search_path pinned to that schema.
// The schema is dropped on test cleanup, so no shared data is touched.
// Skips the test when TEST_DATABASE_URL is not set; uses a dedicated env var
// to avoid accidentally running against a dev/production database.
func testPool(t *testing.T) *pgxpool.Pool {
	t.Helper()

	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("TEST_DATABASE_URL not set — skipping integration test")
	}

	ctx := context.Background()
	schema := fmt.Sprintf("test_%d", time.Now().UnixNano())

	// Bootstrap: connect with default search_path to create the schema.
	bootstrap, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatalf("bootstrap connection: %v", err)
	}
	if _, err := bootstrap.Exec(ctx, fmt.Sprintf("CREATE SCHEMA %q", schema)); err != nil {
		bootstrap.Close()
		t.Fatalf("create test schema: %v", err)
	}
	bootstrap.Close()

	// Create a pool with search_path pinned to the isolated schema.
	config, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatalf("parse DSN: %v", err)
	}
	config.ConnConfig.RuntimeParams["search_path"] = schema

	pool, err := pgxpool.NewWithConfig(ctx, config)
	if err != nil {
		t.Fatalf("create pool with test schema: %v", err)
	}

	if err := Migrate(ctx, pool); err != nil {
		pool.Close()
		t.Fatalf("run migrations: %v", err)
	}

	t.Cleanup(func() {
		pool.Close()
		// Drop the test schema using a fresh connection.
		cleanup, err := pgxpool.New(context.Background(), dsn)
		if err == nil {
			cleanup.Exec(context.Background(), fmt.Sprintf("DROP SCHEMA %q CASCADE", schema))
			cleanup.Close()
		}
	})

	return pool
}

func TestGetStatsIntegration(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()

	// Distinct senders and paymasters.
	senderA := make([]byte, 20)
	senderA[19] = 0x0A
	senderB := make([]byte, 20)
	senderB[19] = 0x0B
	senderC := make([]byte, 20)
	senderC[19] = 0x0C

	noPaymaster := make([]byte, 20) // all zeros = self-funded
	paymaster1 := make([]byte, 20)
	paymaster1[19] = 0xFF

	// Insert 5 operations with mixed paymaster and success values:
	//
	//  #  | success | paymaster    | sender
	//  ---|---------|--------------|-------
	//  1  | true    | zero         | A
	//  2  | true    | zero         | A
	//  3  | true    | paymaster1   | B        <- sponsored
	//  4  | false   | zero         | C
	//  5  | false   | paymaster1   | B        <- sponsored
	//
	// Expected: total=5, success=3, sponsored=2, unique_senders=3
	ops := []UserOperation{
		testIntOp(senderA, noPaymaster, true, 900000, 0),
		testIntOp(senderA, noPaymaster, true, 900000, 1),
		testIntOp(senderB, paymaster1, true, 900001, 0),
		testIntOp(senderC, noPaymaster, false, 900001, 1),
		testIntOp(senderB, paymaster1, false, 900001, 2),
	}

	// After the existing five-op setup, also insert two deployments keyed to
	// ops #1 and #3 (senderA's first op and senderB's first op).
	deployments := []AccountDeployment{
		{
			UserOpHash:     ops[0].UserOpHash,
			Sender:         senderA,
			Factory:        make([]byte, 20),
			Paymaster:      make([]byte, 20),
			TxHash:         ops[0].TxHash,
			BlockNumber:    ops[0].BlockNumber,
			BlockTimestamp: ops[0].BlockTimestamp,
			LogIndex:       99, // deploy log before userOp log in the same tx
		},
		{
			UserOpHash:     ops[2].UserOpHash,
			Sender:         senderB,
			Factory:        make([]byte, 20),
			Paymaster:      make([]byte, 20),
			TxHash:         ops[2].TxHash,
			BlockNumber:    ops[2].BlockNumber,
			BlockTimestamp: ops[2].BlockTimestamp,
			LogIndex:       98,
		},
	}

	err := ReplaceEventsAndSetCursor(ctx, pool, "test_cursor", 900000, 900001, 900001, ops, deployments, nil)
	if err != nil {
		t.Fatalf("insert test operations: %v", err)
	}

	got, err := GetStats(ctx, pool)
	if err != nil {
		t.Fatalf("GetStats: %v", err)
	}

	if got.TotalOps != 5 {
		t.Errorf("TotalOps = %d, want 5", got.TotalOps)
	}
	if got.SuccessCount != 3 {
		t.Errorf("SuccessCount = %d, want 3", got.SuccessCount)
	}
	if got.SponsoredCount != 2 {
		t.Errorf("SponsoredCount = %d, want 2", got.SponsoredCount)
	}
	if got.UniqueSenders != 3 {
		t.Errorf("UniqueSenders = %d, want 3", got.UniqueSenders)
	}
	if got.AccountsDeployedCount != 2 {
		t.Errorf("AccountsDeployedCount = %d, want 2", got.AccountsDeployedCount)
	}
}

func TestListOperationsEnrichmentIntegration(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()

	sender := make([]byte, 20)
	sender[19] = 0x01
	paymaster := make([]byte, 20)
	factory := make([]byte, 20)
	factory[19] = 0xFA

	op := testIntOp(sender, paymaster, false, 900000, 0)
	op.UserOpHash = bytes32("deadbeef")

	dep := AccountDeployment{
		UserOpHash:     op.UserOpHash,
		Sender:         sender,
		Factory:        factory,
		Paymaster:      paymaster,
		TxHash:         op.TxHash,
		BlockNumber:    op.BlockNumber,
		BlockTimestamp: op.BlockTimestamp,
		LogIndex:       1, // different from UserOp's log_index
	}
	rev := UserOperationRevert{
		UserOpHash:     op.UserOpHash,
		Sender:         sender,
		Nonce:          "0",
		RevertReason:   []byte("boom"),
		TxHash:         op.TxHash,
		BlockNumber:    op.BlockNumber,
		BlockTimestamp: op.BlockTimestamp,
		LogIndex:       2,
	}

	if err := ReplaceEventsAndSetCursor(
		ctx, pool, "test_cursor", 900000, 900000, 900000,
		[]UserOperation{op},
		[]AccountDeployment{dep},
		[]UserOperationRevert{rev},
	); err != nil {
		t.Fatalf("insert: %v", err)
	}

	got, total, err := ListOperations(ctx, pool, ListParams{Limit: 10})
	if err != nil {
		t.Fatalf("ListOperations: %v", err)
	}
	if total != 1 {
		t.Fatalf("total = %d, want 1", total)
	}
	if len(got) != 1 {
		t.Fatalf("len = %d, want 1", len(got))
	}
	if !got[0].AccountDeployed {
		t.Errorf("AccountDeployed = false, want true")
	}
	if string(got[0].RevertReason) != "boom" {
		t.Errorf("RevertReason = %q, want %q", got[0].RevertReason, "boom")
	}

	byHash, err := GetOperationByHash(ctx, pool, op.UserOpHash)
	if err != nil {
		t.Fatalf("GetOperationByHash: %v", err)
	}
	if byHash == nil {
		t.Fatal("GetOperationByHash returned nil")
	}
	if !byHash.AccountDeployed || string(byHash.RevertReason) != "boom" {
		t.Errorf("GetOperationByHash enrichment missing: deployed=%v, reason=%q",
			byHash.AccountDeployed, byHash.RevertReason)
	}
}

// bytes32 returns a 32-byte slice with the given ASCII label in the leading
// bytes and zero padding. Handy for distinguishing fixtures.
func bytes32(label string) []byte {
	out := make([]byte, 32)
	copy(out, label)
	return out
}

// testIntOp builds a minimal UserOperation for integration testing.
func testIntOp(sender, paymaster []byte, success bool, block int64, logIdx int32) UserOperation {
	hash := make([]byte, 32)
	hash[0] = byte(block)
	hash[1] = byte(logIdx)

	txHash := make([]byte, 32)
	txHash[0] = byte(block >> 8)
	txHash[1] = byte(block)
	txHash[2] = byte(logIdx)

	return UserOperation{
		UserOpHash:     hash,
		Sender:         sender,
		Paymaster:      paymaster,
		Nonce:          "0",
		Success:        success,
		ActualGasCost:  "21000",
		ActualGasUsed:  "21000",
		TxHash:         txHash,
		BlockNumber:    block,
		BlockTimestamp: 1700000000 + block,
		LogIndex:       logIdx,
	}
}

// count(*) OVER() yields no row on an empty page, so total used to read 0
// once offset passed the last row, with or without a sender filter.
func TestListOperationsTotalOnEveryPageIntegration(t *testing.T) {
	pool := testPool(t)
	ctx := context.Background()

	senderA := make([]byte, 20)
	senderA[19] = 0x0A
	senderB := make([]byte, 20)
	senderB[19] = 0x0B
	paymaster := make([]byte, 20)

	ops := []UserOperation{
		testIntOp(senderA, paymaster, true, 100, 0),
		testIntOp(senderA, paymaster, true, 101, 0),
		testIntOp(senderB, paymaster, true, 102, 0),
	}
	if err := ReplaceEventsAndSetCursor(ctx, pool, "test_cursor", 100, 102, 102, ops, nil, nil); err != nil {
		t.Fatalf("seed: %v", err)
	}

	tests := []struct {
		name      string
		params    ListParams
		wantRows  int
		wantTotal int64
	}{
		{"first page", ListParams{Limit: 2}, 2, 3},
		{"last partial page", ListParams{Limit: 2, Offset: 2}, 1, 3},
		{"offset at total", ListParams{Limit: 2, Offset: 3}, 0, 3},
		{"offset past total", ListParams{Limit: 2, Offset: 50}, 0, 3},
		{"sender filter, offset past total", ListParams{Sender: senderA, Limit: 2, Offset: 2}, 0, 2},
		{"sender with no rows", ListParams{Sender: make([]byte, 20), Limit: 2}, 0, 0},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, total, err := ListOperations(ctx, pool, tt.params)
			if err != nil {
				t.Fatalf("ListOperations: %v", err)
			}
			if len(got) != tt.wantRows {
				t.Errorf("rows = %d, want %d", len(got), tt.wantRows)
			}
			if total != tt.wantTotal {
				t.Errorf("total = %d, want %d", total, tt.wantTotal)
			}
		})
	}
}
