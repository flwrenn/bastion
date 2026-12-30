// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {SmartAccount} from "../src/SmartAccount.sol";
import {Counter} from "../src/Counter.sol";

/// @notice Same external signature as SmartAccount.execute, so the compiler's own
///         dispatcher and ABI decoder act as the reference for what execute() accepts.
contract ExecuteDecoder {
    function execute(address target, uint256 value, bytes calldata data)
        external
        pure
        returns (address, uint256, bytes memory)
    {
        return (target, value, data);
    }
}

/// @notice Differential fuzz: session-key validation must accept a callData only if
///         Solidity decodes it as execute(address,uint256,bytes) and the decoded call is
///         in scope. Canonical in-scope encodings must always be accepted.
contract SessionKeyCallDataTest is Test {
    using MessageHashUtils for bytes32;

    bytes32 internal constant USER_OP_HASH = keccak256("calldata-differential");
    uint48 internal constant VALID_AFTER = 100;
    uint48 internal constant VALID_UNTIL = 5000;

    EntryPoint internal entryPoint;
    SmartAccount internal account;
    ExecuteDecoder internal decoder;
    address internal allowedTarget;
    bytes4 internal constant ALLOWED_SELECTOR = Counter.increment.selector;
    bytes internal signature;

    function setUp() public {
        entryPoint = new EntryPoint();
        address owner = makeAddr("owner");
        SmartAccount implementation = new SmartAccount(IEntryPoint(address(entryPoint)));
        ERC1967Proxy proxy = new ERC1967Proxy(address(implementation), abi.encodeCall(SmartAccount.initialize, (owner)));
        account = SmartAccount(payable(address(proxy)));
        decoder = new ExecuteDecoder();
        allowedTarget = address(new Counter());

        (address sessionKey, uint256 sessionPriv) = makeAddrAndKey("sessionKey");
        vm.prank(owner);
        account.registerSessionKey(sessionKey, allowedTarget, ALLOWED_SELECTOR, VALID_AFTER, VALID_UNTIL);

        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sessionPriv, USER_OP_HASH.toEthSignedMessageHash());
        signature = abi.encodePacked(r, s, v);
    }

    // ───────────────────────────── Oracles ─────────────────────────────

    function _accepted(bytes memory callData) internal returns (bool) {
        PackedUserOperation memory userOp = PackedUserOperation({
            sender: address(account),
            nonce: 0,
            initCode: "",
            callData: callData,
            accountGasLimits: bytes32(0),
            preVerificationGas: 0,
            gasFees: bytes32(0),
            paymasterAndData: "",
            signature: signature
        });
        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, USER_OP_HASH, 0);
        if (validationData == 1) return false;
        assertEq(validationData, (uint256(VALID_AFTER) << 208) | (uint256(VALID_UNTIL) << 160), "unexpected bounds");
        return true;
    }

    function _decodesInScope(bytes memory callData) internal view returns (bool) {
        (bool ok, bytes memory ret) = address(decoder).staticcall(callData);
        if (!ok) return false;
        (address target, uint256 value, bytes memory data) = abi.decode(ret, (address, uint256, bytes));
        return target == allowedTarget && value == 0 && data.length >= 4 && bytes4(data) == ALLOWED_SELECTOR;
    }

    function _checkSound(bytes memory callData) internal {
        if (_accepted(callData)) {
            assertTrue(_decodesInScope(callData), "validation accepted callData that execute() cannot run in scope");
        }
    }

    function _canonical(bytes memory args) internal view returns (bytes memory) {
        return abi.encodeCall(SmartAccount.execute, (allowedTarget, 0, abi.encodePacked(ALLOWED_SELECTOR, args)));
    }

    // ──────────────────────────── Properties ───────────────────────────

    function testFuzz_acceptsCanonicalInScope(bytes calldata args) public {
        bytes memory callData = _canonical(args);
        assertTrue(_decodesInScope(callData));
        assertTrue(_accepted(callData), "canonical in-scope callData rejected");
    }

    /// @notice One step past each limit, where an off-by-one in a check would let a call in.
    function test_refusesOneStepPastEachLimit() public {
        assertTrue(_accepted(_message(0, 4)), "the allowed call");
        assertFalse(_accepted(_message(1, 4)), "one wei");
        assertFalse(_accepted(_message(0, 3)), "a three-byte call");
        assertFalse(_accepted(_message(0, 33)), "a length one byte past the end");
    }

    /// @dev The allowed call with its value and length overwritten.
    function _message(uint256 value, uint256 dataLength) internal view returns (bytes memory) {
        return abi.encodePacked(
            SmartAccount.execute.selector,
            abi.encode(allowedTarget, value, 0x60, dataLength),
            ALLOWED_SELECTOR,
            new bytes(28)
        );
    }

    /// @notice Arbitrary head words, including dirty address bits, odd offsets and lengths.
    function testFuzz_soundOnArbitraryHead(
        uint96 targetUpper,
        bool useAllowedTarget,
        address otherTarget,
        uint256 value,
        uint256 offset,
        uint256 dataLength,
        bytes calldata tail
    ) public {
        address target = useAllowedTarget ? allowedTarget : otherTarget;
        // Bias toward the values validation special-cases so the fuzzer reaches deep branches.
        if (value % 4 != 0) value = 0;
        if (offset % 4 != 0) offset = 0x60;
        if (dataLength % 4 != 0) dataLength = bound(dataLength, 0, tail.length + 8);
        bytes memory callData = abi.encodePacked(
            SmartAccount.execute.selector,
            (uint256(targetUpper) << 160) | uint160(target),
            value,
            offset,
            dataLength,
            ALLOWED_SELECTOR,
            tail
        );
        _checkSound(callData);
    }

    /// @notice A canonical in-scope encoding with up to three bytes overwritten and an
    ///         optional truncation: the neighbourhood where parser bugs live.
    function testFuzz_soundOnMutatedCanonical(
        bytes calldata args,
        uint16[3] calldata positions,
        bytes1[3] calldata values,
        uint16 truncateTo
    ) public {
        bytes memory callData = _canonical(args);
        for (uint256 i; i < 3; i++) {
            callData[positions[i] % callData.length] = values[i];
        }
        if (truncateTo < callData.length) {
            assembly {
                mstore(callData, truncateTo)
            }
        }
        _checkSound(callData);
    }
}
