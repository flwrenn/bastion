package indexer

import (
	"encoding/hex"
	"strings"
	"testing"
)

// Seeds live in testdata/fuzz: handleOps calldata and EntryPoint logs captured
// from anvil running EntryPoint v0.7, plus every input that used to panic.

func FuzzDecodeHandleOpsInput(f *testing.F) {
	f.Add(buildHandleOpsInput(
		mustAddressBytes("0000000000000000000000000000000000000001"),
		1,
		buildExecuteCallData(mustAddressBytes("00000000000000000000000000000000000000aa"), []byte{0xde, 0xad}),
	))

	f.Fuzz(func(t *testing.T, input []byte) {
		calls, err := decodeHandleOpsInput(input)
		if err != nil {
			return
		}
		for i, call := range calls {
			if len(call.Sender) != 20 || len(call.Target) != 20 {
				t.Fatalf("call %d: sender %d bytes, target %d bytes", i, len(call.Sender), len(call.Target))
			}
			if len(call.Calldata) > len(input) {
				t.Fatalf("call %d: %d bytes of calldata from %d bytes of input", i, len(call.Calldata), len(input))
			}
		}
	})
}

func FuzzDecodeUserOperationEventLog(f *testing.F) {
	fuzzLogDecoder(f, func(t *testing.T, log rpcLog, data []byte) {
		event, err := decodeUserOperationEventLog(log)
		if err != nil {
			return
		}
		if len(event.UserOpHash) != 32 || len(event.Sender) != 20 || len(event.Paymaster) != 20 || len(event.TxHash) != 32 {
			t.Fatalf("malformed event: %+v", event)
		}
	})
}

func FuzzDecodeAccountDeployedLog(f *testing.F) {
	fuzzLogDecoder(f, func(t *testing.T, log rpcLog, data []byte) {
		event, err := decodeAccountDeployedLog(log)
		if err != nil {
			return
		}
		if len(event.UserOpHash) != 32 || len(event.Sender) != 20 || len(event.Factory) != 20 || len(event.Paymaster) != 20 {
			t.Fatalf("malformed event: %+v", event)
		}
	})
}

func FuzzDecodeUserOperationRevertReasonLog(f *testing.F) {
	fuzzLogDecoder(f, func(t *testing.T, log rpcLog, data []byte) {
		event, err := decodeUserOperationRevertReasonLog(log)
		if err != nil {
			return
		}
		if len(event.UserOpHash) != 32 || len(event.Sender) != 20 || len(event.RevertReason) > len(data) {
			t.Fatalf("malformed event from %d bytes of data: %+v", len(data), event)
		}
	})
}

// fuzzLogDecoder fuzzes every rpcLog field a decoder reads. Topics arrive
// comma-separated so the fuzzer can vary their count.
func fuzzLogDecoder(f *testing.F, check func(t *testing.T, log rpcLog, data []byte)) {
	f.Fuzz(func(t *testing.T, topics string, data []byte, txHash, blockNumber, logIndex string) {
		check(t, rpcLog{
			Topics:          strings.Split(topics, ","),
			Data:            "0x" + hex.EncodeToString(data),
			TransactionHash: txHash,
			BlockNumber:     blockNumber,
			LogIndex:        logIndex,
		}, data)
	})
}
