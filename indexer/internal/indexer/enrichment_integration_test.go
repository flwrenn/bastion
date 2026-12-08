package indexer

import (
	"bytes"
	"context"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

// A UserOp's callData is opaque to the EntryPoint, so a sender can put any
// bytes there and still land a successful UserOperationEvent.
func TestIndexOnceStoresOperationWithUndecodableCallDataIntegration(t *testing.T) {
	pool := reorgTestPool(t)
	ctx := context.Background()

	sender := mustAddressBytes(strings.TrimPrefix(reorgSenderTopic, "0x")[24:])
	target := mustAddressBytes("00000000000000000000000000000000000000aa")

	poisonedExecute := buildExecuteCallData(target, nil)
	copy(poisonedExecute[4+2*32:], uintWord(uint64(math.MaxInt)))

	node := &enrichingStubNode{
		stubNode: stubNode{chain: stubChain{
			head: 105,
			logs: []rpcLog{
				userOperationLog("op-honest", "tx-honest", 101, 0, true),
				userOperationLog("op-poisoned", "tx-poisoned", 102, 0, true),
			},
		}},
		inputs: map[string][]byte{
			labelHash("tx-honest"):   buildHandleOpsInput(sender, 0, buildExecuteCallData(target, []byte{0xca, 0xfe})),
			labelHash("tx-poisoned"): buildHandleOpsInput(sender, 0, poisonedExecute),
		},
	}
	server := httptest.NewServer(node)
	defer server.Close()

	service, err := New(Config{
		RPCURL:              server.URL,
		EntryPoint:          defaultEntryPoint,
		StartBlock:          100,
		HasStartBlock:       true,
		BatchSize:           defaultBatchSize,
		Confirmations:       0,
		ReorgWindow:         0,
		PollInterval:        time.Second,
		RequestTimeout:      5 * time.Second,
		RPCConcurrency:      2,
		RPCResponseMaxBytes: 1 << 20,
		RPCMaxRetries:       1,
		RPCRetryBaseDelay:   time.Millisecond,
		RPCRetryMaxDelay:    time.Millisecond,
		EnableTxEnrichment:  true,
		StateKey:            stateKeyLastIndexedBlock,
	}, pool)
	if err != nil {
		t.Fatalf("New: %v", err)
	}

	if err := service.indexOnce(ctx); err != nil {
		t.Fatalf("indexOnce: %v", err)
	}

	rows, err := pool.Query(ctx, `
		SELECT user_op_hash, target, calldata, target IS NULL, calldata IS NULL
		FROM user_operations ORDER BY block_number`)
	if err != nil {
		t.Fatalf("query user_operations: %v", err)
	}
	defer rows.Close()

	var got []string
	for rows.Next() {
		var (
			userOpHash, rowTarget, rowCalldata []byte
			targetNull, calldataNull           bool
		)
		if err := rows.Scan(&userOpHash, &rowTarget, &rowCalldata, &targetNull, &calldataNull); err != nil {
			t.Fatalf("scan user_operations row: %v", err)
		}
		got = append(got, fmt.Sprintf("op=%s target=%s calldata=%s",
			hashLabel(userOpHash), nullableHex(rowTarget, targetNull), nullableHex(rowCalldata, calldataNull)))
	}
	if err := rows.Err(); err != nil {
		t.Fatalf("read user_operations rows: %v", err)
	}

	want := []string{
		"op=op-honest target=" + hex.EncodeToString(target) + " calldata=cafe",
		"op=op-poisoned target=NULL calldata=NULL",
	}
	if strings.Join(got, "\n") != strings.Join(want, "\n") {
		t.Fatalf("user_operations rows:\n%s\nwant:\n%s", strings.Join(got, "\n"), strings.Join(want, "\n"))
	}
}

func nullableHex(b []byte, null bool) string {
	if null {
		return "NULL"
	}
	return hex.EncodeToString(b)
}

// enrichingStubNode adds eth_getTransactionByHash to stubNode.
type enrichingStubNode struct {
	stubNode
	inputs map[string][]byte
}

func (n *enrichingStubNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Method string            `json:"method"`
		Params []json.RawMessage `json:"params"`
	}
	body, err := io.ReadAll(r.Body)
	if err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	r.Body = io.NopCloser(bytes.NewReader(body))
	if err := json.Unmarshal(body, &req); err != nil {
		http.Error(w, err.Error(), http.StatusBadRequest)
		return
	}
	if req.Method != "eth_getTransactionByHash" {
		n.stubNode.ServeHTTP(w, r)
		return
	}

	var hash string
	if len(req.Params) == 0 || json.Unmarshal(req.Params[0], &hash) != nil {
		http.Error(w, "eth_getTransactionByHash: bad params", http.StatusBadRequest)
		return
	}
	input, ok := n.inputs[hash]
	if !ok {
		http.Error(w, "unknown transaction "+hash, http.StatusBadRequest)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"jsonrpc": jsonRPCVersion,
		"id":      1,
		"result":  rpcTransaction{Hash: hash, Input: "0x" + hex.EncodeToString(input)},
	})
}
