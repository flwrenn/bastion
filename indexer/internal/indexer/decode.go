package indexer

import (
	"encoding/hex"
	"fmt"
	"math"
	"math/big"
	"strings"
)

var (
	userOperationEventTopic        = "0x49628fd1471006c1482da88028e9ce4dbb080b815c9b0344d39e5a8e6ec1419f"
	accountDeployedTopic           = "0xd51a9c61267aa6196961883ecf5ff2da6619c37dac0fa92122513fb32c032d2d"
	userOperationRevertReasonTopic = "0x1c4fada7374c0a9ee8841fc38afe82932dc0f8e69012e927f061a8bae611a201"
	handleOpsSelector              = []byte{0x76, 0x5e, 0x82, 0x7f}
	executeSelector                = []byte{0xb6, 0x1d, 0x27, 0xf6}
)

type decodedEvent struct {
	UserOpHash    []byte
	Sender        []byte
	Paymaster     []byte
	Nonce         string
	Success       bool
	ActualGasCost string
	ActualGasUsed string
	TxHash        []byte
	TxHashHex     string
	BlockNumber   uint64
	LogIndex      int32
}

type decodedAccountDeployedEvent struct {
	UserOpHash  []byte
	Sender      []byte
	Factory     []byte
	Paymaster   []byte
	TxHash      []byte
	BlockNumber uint64
	LogIndex    int32
}

type decodedUserOperationRevertReasonEvent struct {
	UserOpHash   []byte
	Sender       []byte
	Nonce        string
	RevertReason []byte
	TxHash       []byte
	BlockNumber  uint64
	LogIndex     int32
}

type operationCall struct {
	Sender   []byte
	Nonce    string
	Target   []byte
	Calldata []byte
}

type operationMeta struct {
	Target   []byte
	Calldata []byte
}

func decodeUserOperationEventLog(log rpcLog) (decodedEvent, error) {
	if len(log.Topics) != 4 {
		return decodedEvent{}, fmt.Errorf("expected 4 topics, got %d", len(log.Topics))
	}

	if !strings.EqualFold(log.Topics[0], userOperationEventTopic) {
		return decodedEvent{}, fmt.Errorf("unexpected topic0 %q", log.Topics[0])
	}

	userOpHash, err := decodeHexFixed(log.Topics[1], 32)
	if err != nil {
		return decodedEvent{}, fmt.Errorf("decode userOpHash topic: %w", err)
	}

	sender, err := decodeIndexedAddress(log.Topics[2])
	if err != nil {
		return decodedEvent{}, fmt.Errorf("decode sender topic: %w", err)
	}

	paymaster, err := decodeIndexedAddress(log.Topics[3])
	if err != nil {
		return decodedEvent{}, fmt.Errorf("decode paymaster topic: %w", err)
	}

	data, err := decodeHex(log.Data)
	if err != nil {
		return decodedEvent{}, fmt.Errorf("decode log data: %w", err)
	}
	if len(data) != 32*4 {
		return decodedEvent{}, fmt.Errorf("expected 128 bytes of log data, got %d", len(data))
	}

	nonce := uint256ToDecimal(data[0:32])
	success := !isZeroWord(data[32:64])
	actualGasCost := uint256ToDecimal(data[64:96])
	actualGasUsed := uint256ToDecimal(data[96:128])

	txHash, err := decodeHexFixed(log.TransactionHash, 32)
	if err != nil {
		return decodedEvent{}, fmt.Errorf("decode transaction hash: %w", err)
	}

	blockNumber, err := parseHexUint64(log.BlockNumber)
	if err != nil {
		return decodedEvent{}, fmt.Errorf("parse block number: %w", err)
	}

	logIndexValue, err := parseHexUint64(log.LogIndex)
	if err != nil {
		return decodedEvent{}, fmt.Errorf("parse log index: %w", err)
	}
	if logIndexValue > math.MaxInt32 {
		return decodedEvent{}, fmt.Errorf("log index %d overflows int32", logIndexValue)
	}

	return decodedEvent{
		UserOpHash:    userOpHash,
		Sender:        sender,
		Paymaster:     paymaster,
		Nonce:         nonce,
		Success:       success,
		ActualGasCost: actualGasCost,
		ActualGasUsed: actualGasUsed,
		TxHash:        txHash,
		TxHashHex:     "0x" + hex.EncodeToString(txHash),
		BlockNumber:   blockNumber,
		LogIndex:      int32(logIndexValue),
	}, nil
}

func decodeHandleOpsInput(input []byte) ([]operationCall, error) {
	if len(input) < 4+64 {
		return nil, fmt.Errorf("input too short: %d", len(input))
	}
	if !bytesEqual(input[:4], handleOpsSelector) {
		return nil, fmt.Errorf("unexpected selector 0x%s", hex.EncodeToString(input[:4]))
	}

	args := input[4:]

	opsOffsetWord, err := wordAt(args, 0)
	if err != nil {
		return nil, fmt.Errorf("read ops offset: %w", err)
	}
	opsOffset, err := wordToOffset(opsOffsetWord)
	if err != nil {
		return nil, fmt.Errorf("parse ops offset: %w", err)
	}

	arrayLenWord, err := wordAt(args, opsOffset)
	if err != nil {
		return nil, fmt.Errorf("read ops length: %w", err)
	}
	arrayLen, err := wordToOffset(arrayLenWord)
	if err != nil {
		return nil, fmt.Errorf("parse ops length: %w", err)
	}

	// Tuple offsets are relative to the first word after the array length.
	ops := args[opsOffset+32:]
	if arrayLen > len(ops)/32 {
		return nil, fmt.Errorf("ops offsets exceed calldata length")
	}

	result := make([]operationCall, 0, arrayLen)
	// Op offsets may all point at one tuple, which would turn a small input
	// into one callData copy per op. Honest encodings never overlap, so their
	// callData always fits in the input.
	decodedCallData := 0
	for i := 0; i < arrayLen; i++ {
		relOffset, err := wordToOffset(ops[i*32 : (i+1)*32])
		if err != nil {
			return nil, fmt.Errorf("parse op[%d] offset: %w", i, err)
		}
		if relOffset > len(ops) {
			return nil, fmt.Errorf("op[%d] tuple offset %d out of bounds", i, relOffset)
		}

		tuple, err := parsePackedUserOperation(ops[relOffset:])
		if err != nil {
			return nil, fmt.Errorf("decode op[%d]: %w", i, err)
		}
		decodedCallData += len(tuple.Calldata)
		if decodedCallData > len(args) {
			return nil, fmt.Errorf("ops decode to %d bytes of callData from %d bytes of input", decodedCallData, len(args))
		}

		target, calldata, ok := extractExecuteTargetAndCalldata(tuple.Calldata)
		if !ok {
			continue
		}

		result = append(result, operationCall{
			Sender:   tuple.Sender,
			Nonce:    tuple.Nonce,
			Target:   target,
			Calldata: calldata,
		})
	}

	return result, nil
}

type packedUserOperation struct {
	Sender   []byte
	Nonce    string
	Calldata []byte
}

// parsePackedUserOperation decodes the tuple whose encoding starts at
// tuple[0]; its dynamic offsets are relative to that start.
func parsePackedUserOperation(tuple []byte) (packedUserOperation, error) {
	const tupleHeadSize = 9 * 32
	if len(tuple) < tupleHeadSize {
		return packedUserOperation{}, fmt.Errorf("tuple head out of bounds")
	}

	callDataOffset, err := wordToOffset(tuple[3*32 : 4*32])
	if err != nil {
		return packedUserOperation{}, fmt.Errorf("parse callData offset: %w", err)
	}
	callData, err := readDynamicBytes(tuple, callDataOffset)
	if err != nil {
		return packedUserOperation{}, fmt.Errorf("read callData: %w", err)
	}

	return packedUserOperation{
		Sender:   append([]byte(nil), tuple[12:32]...),
		Nonce:    uint256ToDecimal(tuple[32:64]),
		Calldata: callData,
	}, nil
}

func extractExecuteTargetAndCalldata(callData []byte) ([]byte, []byte, bool) {
	const (
		selectorSize   = 4
		minCallDataLen = selectorSize + 4*32
	)

	if len(callData) < minCallDataLen {
		return nil, nil, false
	}
	if !bytesEqual(callData[:selectorSize], executeSelector) {
		return nil, nil, false
	}

	args := callData[selectorSize:]
	if !isZeroWord(args[32:64]) {
		return nil, nil, false
	}

	offset, err := wordToOffset(args[64:96])
	if err != nil {
		return nil, nil, false
	}
	inner, err := readDynamicBytes(args, offset)
	if err != nil {
		return nil, nil, false
	}

	return append([]byte(nil), args[12:32]...), inner, true
}

func toOperationMetaQueue(calls []operationCall) map[string][]operationMeta {
	queue := make(map[string][]operationMeta)
	for i := range calls {
		call := calls[i]
		key := operationKey(call.Sender, call.Nonce)
		queue[key] = append(queue[key], operationMeta{
			Target:   call.Target,
			Calldata: call.Calldata,
		})
	}
	return queue
}

func decodeIndexedAddress(topic string) ([]byte, error) {
	decoded, err := decodeHexFixed(topic, 32)
	if err != nil {
		return nil, err
	}
	return append([]byte(nil), decoded[12:32]...), nil
}

// readDynamicBytes reads the ABI bytes value whose length word sits at
// offset in data.
func readDynamicBytes(data []byte, offset int) ([]byte, error) {
	lenWord, err := wordAt(data, offset)
	if err != nil {
		return nil, fmt.Errorf("read bytes length: %w", err)
	}
	length, err := wordToOffset(lenWord)
	if err != nil {
		return nil, fmt.Errorf("parse bytes length: %w", err)
	}
	value, err := span(data, offset+32, length)
	if err != nil {
		return nil, fmt.Errorf("read bytes: %w", err)
	}
	return append([]byte(nil), value...), nil
}

func wordAt(data []byte, offset int) ([]byte, error) {
	return span(data, offset, 32)
}

// span returns data[start:start+n]. Offsets and lengths come from untrusted
// words up to math.MaxInt, so the check subtracts instead of computing
// start+n, which would wrap negative and pass.
func span(data []byte, start, n int) ([]byte, error) {
	if start < 0 || n < 0 || start > len(data) || n > len(data)-start {
		return nil, fmt.Errorf("span of %d bytes at offset %d exceeds %d bytes", n, start, len(data))
	}
	return data[start : start+n], nil
}

func wordToOffset(word []byte) (int, error) {
	v := new(big.Int).SetBytes(word)
	if v.Sign() < 0 {
		return 0, fmt.Errorf("negative value")
	}
	if !v.IsUint64() {
		return 0, fmt.Errorf("value overflows uint64")
	}
	u := v.Uint64()
	if u > uint64(math.MaxInt) {
		return 0, fmt.Errorf("value overflows int")
	}
	return int(u), nil
}

func uint256ToDecimal(word []byte) string {
	v := new(big.Int).SetBytes(word)
	return v.String()
}

func operationKey(sender []byte, nonce string) string {
	return hex.EncodeToString(sender) + ":" + nonce
}

func isZeroWord(word []byte) bool {
	for _, b := range word {
		if b != 0 {
			return false
		}
	}
	return true
}

func bytesEqual(a []byte, b []byte) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

// decodeAccountDeployedLog parses an EntryPoint v0.7 AccountDeployed log.
//
// Event signature:
//
//	AccountDeployed(bytes32 indexed userOpHash, address indexed sender,
//	                address factory, address paymaster)
//
// Topics[0] is the event signature hash; topics[1] is userOpHash;
// topics[2] is the indexed sender (right-aligned in a 32-byte word).
// data is exactly 64 bytes: factory (right-aligned) + paymaster (right-aligned).
func decodeAccountDeployedLog(log rpcLog) (decodedAccountDeployedEvent, error) {
	if len(log.Topics) != 3 {
		return decodedAccountDeployedEvent{}, fmt.Errorf("expected 3 topics, got %d", len(log.Topics))
	}

	if !strings.EqualFold(log.Topics[0], accountDeployedTopic) {
		return decodedAccountDeployedEvent{}, fmt.Errorf("unexpected topic0 %q", log.Topics[0])
	}

	userOpHash, err := decodeHexFixed(log.Topics[1], 32)
	if err != nil {
		return decodedAccountDeployedEvent{}, fmt.Errorf("decode userOpHash topic: %w", err)
	}

	sender, err := decodeIndexedAddress(log.Topics[2])
	if err != nil {
		return decodedAccountDeployedEvent{}, fmt.Errorf("decode sender topic: %w", err)
	}

	data, err := decodeHex(log.Data)
	if err != nil {
		return decodedAccountDeployedEvent{}, fmt.Errorf("decode log data: %w", err)
	}
	if len(data) != 32*2 {
		return decodedAccountDeployedEvent{}, fmt.Errorf("expected 64 bytes of log data, got %d", len(data))
	}

	factoryWord, err := wordAt(data, 0)
	if err != nil {
		return decodedAccountDeployedEvent{}, fmt.Errorf("read factory word: %w", err)
	}
	paymasterWord, err := wordAt(data, 32)
	if err != nil {
		return decodedAccountDeployedEvent{}, fmt.Errorf("read paymaster word: %w", err)
	}

	factory := append([]byte(nil), factoryWord[12:32]...)
	paymaster := append([]byte(nil), paymasterWord[12:32]...)

	txHash, err := decodeHexFixed(log.TransactionHash, 32)
	if err != nil {
		return decodedAccountDeployedEvent{}, fmt.Errorf("decode transaction hash: %w", err)
	}

	blockNumber, err := parseHexUint64(log.BlockNumber)
	if err != nil {
		return decodedAccountDeployedEvent{}, fmt.Errorf("parse block number: %w", err)
	}

	logIndexValue, err := parseHexUint64(log.LogIndex)
	if err != nil {
		return decodedAccountDeployedEvent{}, fmt.Errorf("parse log index: %w", err)
	}
	if logIndexValue > math.MaxInt32 {
		return decodedAccountDeployedEvent{}, fmt.Errorf("log index %d overflows int32", logIndexValue)
	}

	return decodedAccountDeployedEvent{
		UserOpHash:  userOpHash,
		Sender:      sender,
		Factory:     factory,
		Paymaster:   paymaster,
		TxHash:      txHash,
		BlockNumber: blockNumber,
		LogIndex:    int32(logIndexValue),
	}, nil
}

// decodeUserOperationRevertReasonLog parses an EntryPoint v0.7
// UserOperationRevertReason log.
//
// Event signature:
//
//	UserOperationRevertReason(bytes32 indexed userOpHash, address indexed sender,
//	                          uint256 nonce, bytes revertReason)
//
// Topics[0] is the event signature hash; topics[1] is userOpHash;
// topics[2] is the indexed sender. Data layout:
//
//	word 0  — nonce (uint256)
//	word 1  — offset to revertReason dynamic bytes (relative to start of data)
//	word 2+ — revertReason length word followed by padded bytes
func decodeUserOperationRevertReasonLog(log rpcLog) (decodedUserOperationRevertReasonEvent, error) {
	if len(log.Topics) != 3 {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("expected 3 topics, got %d", len(log.Topics))
	}

	if !strings.EqualFold(log.Topics[0], userOperationRevertReasonTopic) {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("unexpected topic0 %q", log.Topics[0])
	}

	userOpHash, err := decodeHexFixed(log.Topics[1], 32)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("decode userOpHash topic: %w", err)
	}

	sender, err := decodeIndexedAddress(log.Topics[2])
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("decode sender topic: %w", err)
	}

	data, err := decodeHex(log.Data)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("decode log data: %w", err)
	}
	if len(data) < 32*2 {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("data too short for revert reason: %d bytes", len(data))
	}

	nonceWord, err := wordAt(data, 0)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("read nonce: %w", err)
	}
	nonce := uint256ToDecimal(nonceWord)

	offsetWord, err := wordAt(data, 32)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("read bytes offset: %w", err)
	}
	offset, err := wordToOffset(offsetWord)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("parse bytes offset: %w", err)
	}

	revertReason, err := readDynamicBytes(data, offset)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("read revertReason bytes: %w", err)
	}

	txHash, err := decodeHexFixed(log.TransactionHash, 32)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("decode transaction hash: %w", err)
	}

	blockNumber, err := parseHexUint64(log.BlockNumber)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("parse block number: %w", err)
	}

	logIndexValue, err := parseHexUint64(log.LogIndex)
	if err != nil {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("parse log index: %w", err)
	}
	if logIndexValue > math.MaxInt32 {
		return decodedUserOperationRevertReasonEvent{}, fmt.Errorf("log index %d overflows int32", logIndexValue)
	}

	return decodedUserOperationRevertReasonEvent{
		UserOpHash:   userOpHash,
		Sender:       sender,
		Nonce:        nonce,
		RevertReason: revertReason,
		TxHash:       txHash,
		BlockNumber:  blockNumber,
		LogIndex:     int32(logIndexValue),
	}, nil
}
