// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {BaseAccount} from "@account-abstraction/contracts/core/BaseAccount.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {UserOperationLib} from "@account-abstraction/contracts/core/UserOperationLib.sol";
import {
    SIG_VALIDATION_FAILED,
    SIG_VALIDATION_SUCCESS,
    _packValidationData
} from "@account-abstraction/contracts/core/Helpers.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {Initializable} from "@openzeppelin/contracts/proxy/utils/Initializable.sol";
import {ERC721Holder} from "@openzeppelin/contracts/token/ERC721/utils/ERC721Holder.sol";
import {ERC1155Holder} from "@openzeppelin/contracts/token/ERC1155/utils/ERC1155Holder.sol";

/// @title SmartAccount
/// @notice ERC-4337 compliant smart account with ECDSA owner validation and session keys.
///         Designed to be deployed as a proxy via SmartAccountFactory (CREATE2).
///         The holder contracts let it receive ERC-1155 and safely sent ERC-721 tokens.
contract SmartAccount is BaseAccount, Initializable, ERC721Holder, ERC1155Holder {
    using ECDSA for bytes32;
    using MessageHashUtils for bytes32;
    using UserOperationLib for PackedUserOperation;

    // ───────────────────────────── Storage ─────────────────────────────

    /// @notice The EOA that owns this account and can sign UserOperations.
    address public owner;

    /// @notice Incremented by every ownership transfer. Packed into `owner`'s slot.
    ///         Session keys are stored per epoch, so a transfer leaves every key
    ///         registered under a previous owner unreachable in O(1). There is no key
    ///         list to iterate, so planting many keys cannot make rotation run out of gas.
    uint96 public ownerEpoch;

    /// @notice The canonical EntryPoint v0.7 contract. Set once at construction
    ///         and shared across all proxies (lives in the implementation, not storage).
    IEntryPoint private immutable _ENTRY_POINT;

    /// @notice Configuration for a session key — scoped, time-bounded execution rights.
    struct SessionKeyData {
        address allowedTarget;
        bytes4 allowedSelector;
        uint48 validAfter;
        uint48 validUntil;
    }

    /// @notice Session keys by owner epoch. A key with `validUntil == 0` is not registered.
    mapping(uint256 epoch => mapping(address key => SessionKeyData)) private _sessionKeys;

    // ───────────────────────────── Events ──────────────────────────────

    event SmartAccountInitialized(IEntryPoint indexed entryPoint, address indexed owner);

    /// @notice Emitted when the owner registers a new session key.
    event SessionKeyAdded(address indexed key, uint256 expiry);

    /// @notice Emitted when the owner revokes a session key.
    event SessionKeyRevoked(address indexed key);

    /// @notice Emitted when ownership of the account is transferred.
    event OwnershipTransferred(address indexed previousOwner, address indexed newOwner);

    // ───────────────────────────── Errors ──────────────────────────────

    error InvalidEntryPoint();
    error OnlyOwnerOrEntryPoint();
    error CallFailed(bytes returnData);
    error SessionKeyAlreadyRegistered(address key);
    error SessionKeyNotRegistered(address key);
    error InvalidSessionKeyParams();
    error InvalidNewOwner();

    // ───────────────────────────── Modifiers ───────────────────────────

    /// @notice Restricts to the EntryPoint (during UserOp execution) or the owner (direct calls).
    modifier onlyOwnerOrEntryPoint() {
        _checkOwnerOrEntryPoint();
        _;
    }

    // ─────────────────────────── Constructor ───────────────────────────

    /// @notice Sets the EntryPoint. Called once on the *implementation* contract.
    ///         `_disableInitializers()` prevents anyone from calling `initialize`
    ///         on the implementation itself — only proxies can be initialized.
    /// @param entryPoint_ The EntryPoint v0.7 address (same on all EVM chains).
    constructor(IEntryPoint entryPoint_) {
        if (address(entryPoint_) == address(0)) revert InvalidEntryPoint();
        _ENTRY_POINT = entryPoint_;
        _disableInitializers();
    }

    // ─────────────────────────── Initializer ───────────────────────────

    /// @notice Initializes a proxy clone. Called once by the factory during CREATE2 deployment.
    /// @param owner_ The EOA that will own this smart account.
    function initialize(address owner_) external initializer {
        require(owner_ != address(0), "invalid owner");
        owner = owner_;
        emit SmartAccountInitialized(_ENTRY_POINT, owner_);
    }

    // ──────────────────── BaseAccount implementation ───────────────────

    /// @inheritdoc BaseAccount
    function entryPoint() public view override returns (IEntryPoint) {
        return _ENTRY_POINT;
    }

    /// @notice Validates the UserOperation signature against the owner or a session key.
    ///
    ///         Flow:
    ///         1. Recover the signer from the signature (tryRecover — never reverts).
    ///         2. If signer == owner → return success (owner can do anything).
    ///         3. If the account would pay the fees → return SIG_VALIDATION_FAILED.
    ///         4. If signer is a registered session key → parse userOp.callData to enforce
    ///            target + selector restrictions, return packed validationData with time bounds.
    ///         5. Otherwise → return SIG_VALIDATION_FAILED.
    ///
    ///         Session key enforcement happens here (not in execute) because userOp.callData
    ///         is signed — it cannot be tampered with between validation and execution.
    ///
    /// @inheritdoc BaseAccount
    function _validateSignature(PackedUserOperation calldata userOp, bytes32 userOpHash)
        internal
        view
        override
        returns (uint256 validationData)
    {
        bytes32 ethSignedHash = userOpHash.toEthSignedMessageHash();

        (address recovered, ECDSA.RecoverError err,) = ethSignedHash.tryRecover(userOp.signature);
        if (err != ECDSA.RecoverError.NoError) {
            return SIG_VALIDATION_FAILED;
        }

        if (recovered == owner) {
            return SIG_VALIDATION_SUCCESS;
        }

        // Whoever submits the bundle collects its fees, so a key that could make the account
        // pay them could take its ETH. The EntryPoint charges the account when the paymaster
        // is address(0), even if paymasterAndData is not empty.
        if (userOp.unpackMaxFeePerGas() != 0 && bytes20(userOp.paymasterAndData) == bytes20(0)) {
            return SIG_VALIDATION_FAILED;
        }

        return _validateSessionKey(recovered, userOp.callData);
    }

    // ──────────────────── Session key management ───────────────────────

    /// @notice Register a new session key. Callable by the owner directly or
    ///         via the EntryPoint (owner-signed UserOp). Session keys cannot
    ///         reach this function: _validateSessionKey requires the outer call
    ///         to be execute(), and a self-call via execute has msg.sender =
    ///         address(this), which fails the modifier.
    /// @param key             The session key address (will sign UserOps).
    /// @param allowedTarget   The contract this key may call.
    /// @param allowedSelector The function selector this key may invoke.
    /// @param validAfter      Timestamp after which the key is active.
    /// @param validUntil      Timestamp after which the key expires. Must be > 0.
    function registerSessionKey(
        address key,
        address allowedTarget,
        bytes4 allowedSelector,
        uint48 validAfter,
        uint48 validUntil
    ) external onlyOwnerOrEntryPoint {
        if (
            key == address(0) || allowedTarget == address(0) || allowedSelector == bytes4(0) || validUntil == 0
                || validUntil <= validAfter
        ) {
            revert InvalidSessionKeyParams();
        }
        mapping(address => SessionKeyData) storage keys = _currentSessionKeys();
        if (keys[key].validUntil != 0) {
            revert SessionKeyAlreadyRegistered(key);
        }

        keys[key] = SessionKeyData({
            allowedTarget: allowedTarget,
            allowedSelector: allowedSelector,
            validAfter: validAfter,
            validUntil: validUntil
        });

        emit SessionKeyAdded(key, validUntil);
    }

    /// @notice Revoke a session key. Callable by the owner directly or via the
    ///         EntryPoint (owner-signed UserOp). Same security rationale as
    ///         registerSessionKey — session keys cannot reach this function.
    /// @param key The session key address to revoke.
    function revokeSessionKey(address key) external onlyOwnerOrEntryPoint {
        mapping(address => SessionKeyData) storage keys = _currentSessionKeys();
        if (keys[key].validUntil == 0) {
            revert SessionKeyNotRegistered(key);
        }

        delete keys[key];
        emit SessionKeyRevoked(key);
    }

    /// @notice Returns a session key's configuration under the current owner.
    ///         All fields are zero if the key is not registered, including keys
    ///         registered before the latest ownership transfer.
    /// @param key The session key address.
    /// @return allowedTarget   The contract this key may call.
    /// @return allowedSelector The function selector this key may invoke.
    /// @return validAfter      Timestamp after which the key is active.
    /// @return validUntil      Timestamp after which the key expires (0 = not registered).
    function sessionKeys(address key)
        external
        view
        returns (address allowedTarget, bytes4 allowedSelector, uint48 validAfter, uint48 validUntil)
    {
        SessionKeyData storage sk = _currentSessionKeys()[key];
        return (sk.allowedTarget, sk.allowedSelector, sk.validAfter, sk.validUntil);
    }

    // ──────────────────────────── Ownership ────────────────────────────

    /// @notice Transfer ownership of this account to a new EOA and revoke every
    ///         session key. Callable by the current owner directly or via the
    ///         EntryPoint (owner-signed UserOp). Revoking all keys is what makes
    ///         rotation cut a compromised owner's authority: otherwise a key planted
    ///         with the old owner key would keep working, and keys can't be listed
    ///         on-chain for the new owner to find and revoke one by one.
    ///         Session keys cannot reach this function — same rationale as
    ///         registerSessionKey: a self-call via execute has msg.sender =
    ///         address(this), which fails the modifier.
    /// @dev    Note: SmartAccountFactory.getAddress(owner, salt) derives the
    ///         counterfactual address from the INITIAL owner — after a transfer,
    ///         the factory mapping no longer corresponds to the current owner.
    /// @param newOwner The EOA that will own this account. Must not be address(0).
    function transferOwnership(address newOwner) external onlyOwnerOrEntryPoint {
        if (newOwner == address(0)) revert InvalidNewOwner();
        address previousOwner = owner;
        owner = newOwner;
        ownerEpoch++;
        emit OwnershipTransferred(previousOwner, newOwner);
    }

    // ──────────────────────────── Execution ────────────────────────────

    /// @notice Execute a single call from this account.
    ///         Called by the EntryPoint after successful validation (via userOp.callData),
    ///         or directly by the owner for convenience.
    /// @param target  The contract (or EOA) to call.
    /// @param value   The ETH value to send.
    /// @param data    The calldata (function selector + arguments).
    function execute(address target, uint256 value, bytes calldata data) external onlyOwnerOrEntryPoint {
        (bool success, bytes memory returnData) = target.call{value: value}(data);
        if (!success) {
            revert CallFailed(returnData);
        }
    }

    /// @notice Execute multiple calls in a single UserOperation.
    ///         Useful for batching (e.g., approve + swap in one op).
    /// @param targets  Array of addresses to call.
    /// @param values   Array of ETH values to send.
    /// @param calldatas Array of calldata payloads.
    function executeBatch(address[] calldata targets, uint256[] calldata values, bytes[] calldata calldatas)
        external
        onlyOwnerOrEntryPoint
    {
        require(targets.length == values.length && values.length == calldatas.length, "length mismatch");
        for (uint256 i = 0; i < targets.length; i++) {
            (bool success, bytes memory returnData) = targets[i].call{value: values[i]}(calldatas[i]);
            if (!success) {
                revert CallFailed(returnData);
            }
        }
    }

    // ───────────────────────────── Receive ─────────────────────────────

    /// @notice Accept ETH deposits. The account needs ETH to pay for gas
    ///         (deposited to the EntryPoint, or held directly).
    receive() external payable {}

    // ──────────────────────── Internal helpers ─────────────────────────

    /// @notice Validates a session key's permissions by parsing userOp.callData.
    ///
    ///         callData layout for execute(address,uint256,bytes):
    ///         [0:4]     — execute selector (0xb61d27f6)
    ///         [4:36]    — target address (left-padded to 32 bytes)
    ///         [36:68]   — value (uint256)
    ///         [68:100]  — offset to bytes data (must be 0x60 for canonical encoding)
    ///         [100:132] — length of bytes data
    ///         [132:136] — inner function selector (first 4 bytes of data)
    ///
    ///         Security invariants:
    ///         - The target word must be a clean address (upper 12 bytes zero), as
    ///           Solidity's decoder requires. Otherwise validation would pass ops
    ///           that execute() reverts on.
    ///         - Offset must equal 0x60 (canonical ABI encoding). Non-canonical offsets
    ///           would let an attacker place the allowed selector where we check while
    ///           encoding a different selector where Solidity actually decodes.
    ///         - Value must be 0. Session keys cannot transfer ETH.
    ///         - data.length (at [100:132]) must be >= 4 and callData must be long enough
    ///           to contain it. Otherwise an attacker could set length to 0, append trailing
    ///           bytes with the allowed selector, and have execute forward empty calldata.
    ///
    /// @param signer  The recovered session key address.
    /// @param callData The full userOp.callData.
    /// @return validationData Packed (sigFailed, validUntil, validAfter) or SIG_VALIDATION_FAILED.
    function _validateSessionKey(address signer, bytes calldata callData) internal view returns (uint256) {
        SessionKeyData storage sk = _currentSessionKeys()[signer];

        if (sk.validUntil == 0) {
            return SIG_VALIDATION_FAILED;
        }

        // Min 136 bytes: 4 (selector) + 3×32 (head) + 32 (data length) + 4 (inner selector).
        // Shorter calldata would cause OOB reads, reverting instead of returning
        // SIG_VALIDATION_FAILED (violating ERC-4337).
        if (callData.length < 136 || bytes4(callData[:4]) != this.execute.selector) {
            return SIG_VALIDATION_FAILED;
        }

        // Whole-word compare: dirty upper 12 bytes pass a bytes20 slice but make
        // execute()'s ABI decoder revert, burning the op's gas after validation.
        if (bytes32(callData[4:36]) != bytes32(uint256(uint160(sk.allowedTarget)))) {
            return SIG_VALIDATION_FAILED;
        }

        if (uint256(bytes32(callData[36:68])) != 0) {
            return SIG_VALIDATION_FAILED;
        }

        // Canonical offset only — non-canonical offsets let an attacker place the
        // allowed selector at [132:136] while Solidity decodes from elsewhere.
        if (uint256(bytes32(callData[68:100])) != 0x60) {
            return SIG_VALIDATION_FAILED;
        }

        // Subtraction avoids overflow when dataLen is huge (e.g. type(uint256).max).
        // Safe because callData.length >= 136 is guaranteed above.
        uint256 dataLen = uint256(bytes32(callData[100:132]));
        if (dataLen < 4 || dataLen > callData.length - 132) {
            return SIG_VALIDATION_FAILED;
        }

        bytes4 innerSelector = bytes4(callData[132:136]);
        if (innerSelector != sk.allowedSelector) {
            return SIG_VALIDATION_FAILED;
        }

        return _packValidationData(false, sk.validUntil, sk.validAfter);
    }

    function _currentSessionKeys() internal view returns (mapping(address => SessionKeyData) storage) {
        return _sessionKeys[ownerEpoch];
    }

    function _checkOwnerOrEntryPoint() internal view {
        if (msg.sender != address(entryPoint()) && msg.sender != owner) {
            revert OnlyOwnerOrEntryPoint();
        }
    }
}
