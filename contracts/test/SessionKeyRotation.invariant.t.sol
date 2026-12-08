// SPDX-License-Identifier: UNLICENSED
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {SmartAccount} from "../src/SmartAccount.sol";
import {Counter} from "../src/Counter.sol";

/// @notice Drives register / revoke / transferOwnership from arbitrary actors and
///         tracks, per key, whether its current registration happened after the
///         latest successful ownership transfer.
contract RotationHandler is Test {
    using MessageHashUtils for bytes32;

    uint256 internal constant KEY_COUNT = 4;
    uint256 internal constant ACTOR_COUNT = 4;

    SmartAccount public immutable ACCOUNT;
    address public immutable ENTRY_POINT;
    address public immutable TARGET;

    address[] internal _keys;
    uint256[] internal _keyPrivs;
    address[] internal _actors;

    /// @notice True iff the key's live registration happened after the latest transfer.
    mapping(address => bool) public registeredSinceTransfer;
    mapping(address => uint48) public ghostValidAfter;
    mapping(address => uint48) public ghostValidUntil;

    uint256 public transfers;
    uint256 public registrations;
    uint256 public revocations;
    uint256 public rejectedCalls;

    constructor(SmartAccount account_, address entryPoint_, address target_) {
        ACCOUNT = account_;
        ENTRY_POINT = entryPoint_;
        TARGET = target_;
        for (uint256 i; i < KEY_COUNT; i++) {
            (address key, uint256 priv) = makeAddrAndKey(string.concat("key", vm.toString(i)));
            _keys.push(key);
            _keyPrivs.push(priv);
        }
        for (uint256 i; i < ACTOR_COUNT; i++) {
            _actors.push(makeAddr(string.concat("actor", vm.toString(i))));
        }
    }

    function keyCount() external pure returns (uint256) {
        return KEY_COUNT;
    }

    function keyAt(uint256 i) external view returns (address, uint256) {
        return (_keys[i], _keyPrivs[i]);
    }

    function registerSessionKey(uint256 callerSeed, uint256 keySeed, uint48 validAfter, uint48 validUntil) external {
        address key = _keys[keySeed % KEY_COUNT];
        if (validAfter == type(uint48).max) validAfter--;
        validUntil = uint48(bound(validUntil, uint256(validAfter) + 1, type(uint48).max));

        vm.prank(_caller(callerSeed));
        try ACCOUNT.registerSessionKey(key, TARGET, Counter.increment.selector, validAfter, validUntil) {
            registeredSinceTransfer[key] = true;
            ghostValidAfter[key] = validAfter;
            ghostValidUntil[key] = validUntil;
            registrations++;
        } catch {
            rejectedCalls++;
        }
    }

    function revokeSessionKey(uint256 callerSeed, uint256 keySeed) external {
        address key = _keys[keySeed % KEY_COUNT];
        vm.prank(_caller(callerSeed));
        try ACCOUNT.revokeSessionKey(key) {
            registeredSinceTransfer[key] = false;
            revocations++;
        } catch {
            rejectedCalls++;
        }
    }

    function transferOwnership(uint256 callerSeed, uint256 newOwnerSeed) external {
        // New owners come from the actor pool so a previous owner can become owner again.
        address newOwner = _actors[newOwnerSeed % ACTOR_COUNT];
        vm.prank(_caller(callerSeed));
        try ACCOUNT.transferOwnership(newOwner) {
            for (uint256 i; i < KEY_COUNT; i++) {
                registeredSinceTransfer[_keys[i]] = false;
            }
            transfers++;
        } catch {
            rejectedCalls++;
        }
    }

    function warp(uint32 delta) external {
        vm.warp(block.timestamp + delta);
    }

    /// @dev Half the calls come from the current owner so state actually evolves;
    ///      the rest come from strangers, previous owners, session keys, or the EntryPoint.
    function _caller(uint256 seed) internal view returns (address) {
        if (seed % 2 == 0) return ACCOUNT.owner();
        uint256 pick = (seed >> 1) % (ACTOR_COUNT + KEY_COUNT + 1);
        if (pick < ACTOR_COUNT) return _actors[pick];
        if (pick < ACTOR_COUNT + KEY_COUNT) return _keys[pick - ACTOR_COUNT];
        return ENTRY_POINT;
    }
}

contract SessionKeyRotationInvariantTest is Test {
    using MessageHashUtils for bytes32;

    bytes32 internal constant USER_OP_HASH = keccak256("rotation-invariant");

    EntryPoint internal entryPoint;
    SmartAccount internal account;
    Counter internal counter;
    RotationHandler internal handler;

    function setUp() public {
        entryPoint = new EntryPoint();
        SmartAccount implementation = new SmartAccount(IEntryPoint(address(entryPoint)));
        ERC1967Proxy proxy =
            new ERC1967Proxy(address(implementation), abi.encodeCall(SmartAccount.initialize, (makeAddr("actor0"))));
        account = SmartAccount(payable(address(proxy)));
        counter = new Counter();
        handler = new RotationHandler(account, address(entryPoint), address(counter));

        bytes4[] memory selectors = new bytes4[](4);
        selectors[0] = RotationHandler.registerSessionKey.selector;
        selectors[1] = RotationHandler.revokeSessionKey.selector;
        selectors[2] = RotationHandler.transferOwnership.selector;
        selectors[3] = RotationHandler.warp.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
        targetContract(address(handler));
    }

    /// @notice No session key registered before the latest transfer validates, and
    ///         every key registered since validates with exactly its own time bounds.
    function invariant_onlyKeysRegisteredSinceLastTransferValidate() public {
        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));

        for (uint256 i; i < handler.keyCount(); i++) {
            (address key, uint256 priv) = handler.keyAt(i);
            (uint8 v, bytes32 r, bytes32 s) = vm.sign(priv, USER_OP_HASH.toEthSignedMessageHash());
            PackedUserOperation memory userOp = PackedUserOperation({
                sender: address(account),
                nonce: 0,
                initCode: "",
                callData: callData,
                accountGasLimits: bytes32(0),
                preVerificationGas: 0,
                gasFees: bytes32(0),
                paymasterAndData: "",
                signature: abi.encodePacked(r, s, v)
            });

            vm.prank(address(entryPoint));
            uint256 validationData = account.validateUserOp(userOp, USER_OP_HASH, 0);

            if (handler.registeredSinceTransfer(key)) {
                uint256 expected =
                    (uint256(handler.ghostValidAfter(key)) << 208) | (uint256(handler.ghostValidUntil(key)) << 160);
                assertEq(validationData, expected, "live key must validate with its own bounds");
            } else {
                assertEq(validationData, 1, "key registered before the latest transfer validated");
            }
        }
    }

    /// @notice Fails the run if the handler never exercised the interesting paths.
    function afterInvariant() public view {
        assertGt(handler.transfers(), 0, "no transfer happened");
        assertGt(handler.registrations(), 0, "no registration happened");
    }
}
