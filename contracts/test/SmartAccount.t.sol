// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test, Vm} from "forge-std/Test.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {ERC1967Proxy} from "@openzeppelin/contracts/proxy/ERC1967/ERC1967Proxy.sol";
import {SmartAccount} from "../src/SmartAccount.sol";
import {Counter} from "../src/Counter.sol";
import {FaucetToken} from "../src/FaucetToken.sol";

contract SmartAccountTest is Test {
    using MessageHashUtils for bytes32;

    // ───────────────────────────── State ───────────────────────────────

    EntryPoint public entryPoint;
    SmartAccount public account;
    Counter public counter;

    address public owner;
    uint256 public ownerKey;
    address public stranger;
    address payable public beneficiary;

    // ───────────────────────────── Setup ───────────────────────────────

    function setUp() public {
        entryPoint = new EntryPoint();
        (owner, ownerKey) = makeAddrAndKey("owner");
        stranger = makeAddr("stranger");

        // Deploy implementation, then an ERC1967Proxy that delegatecalls initialize(owner)
        SmartAccount implementation = new SmartAccount(IEntryPoint(address(entryPoint)));
        bytes memory initData = abi.encodeCall(SmartAccount.initialize, (owner));
        ERC1967Proxy proxy = new ERC1967Proxy(address(implementation), initData);
        account = SmartAccount(payable(address(proxy)));

        // Fund: EntryPoint deposit (gas for UserOps) + direct ETH (for value-forwarding tests)
        entryPoint.depositTo{value: 1 ether}(address(account));
        vm.deal(address(account), 1 ether);

        counter = new Counter();
        beneficiary = payable(makeAddr("beneficiary"));
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    /// @notice Packs two uint128 values into a single bytes32.
    ///         Used for accountGasLimits (verificationGas | callGas)
    ///         and gasFees (maxPriorityFee | maxFee).
    function _packGas(uint256 upper, uint256 lower) internal pure returns (bytes32) {
        return bytes32((upper << 128) | lower);
    }

    /// @notice Builds a PackedUserOperation with sensible gas defaults.
    function _buildUserOp(bytes memory callData) internal view returns (PackedUserOperation memory) {
        return PackedUserOperation({
            sender: address(account),
            nonce: account.getNonce(),
            initCode: "",
            callData: callData,
            accountGasLimits: _packGas(200_000, 200_000),
            preVerificationGas: 50_000,
            gasFees: _packGas(1 gwei, 1 gwei),
            paymasterAndData: "",
            signature: ""
        });
    }

    /// @notice An operation nobody pays for. Only the owner may make the account pay fees,
    ///         so an operation that anyone else signs has to be free to reach the other checks.
    function _buildFreeUserOp(bytes memory callData) internal view returns (PackedUserOperation memory userOp) {
        userOp = _buildUserOp(callData);
        userOp.gasFees = 0;
    }

    /// @notice Must be `external` so the struct is passed as calldata —
    ///         getUserOpHash requires calldata, and memory→calldata conversion
    ///         only happens at an external call boundary.
    function getUserOpHash(PackedUserOperation calldata userOp) external view returns (bytes32) {
        return entryPoint.getUserOpHash(userOp);
    }

    /// @notice Signs a UserOp: compute hash → EIP-191 prefix → vm.sign → pack (r, s, v).
    function _signUserOp(PackedUserOperation memory userOp, uint256 privateKey) internal view returns (bytes memory) {
        bytes32 userOpHash = this.getUserOpHash(userOp);
        bytes32 ethSignedHash = userOpHash.toEthSignedMessageHash();
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(privateKey, ethSignedHash);
        return abi.encodePacked(r, s, v);
    }

    // ────────────────────── Initialization tests ──────────────────────

    function test_initialize_setsOwner() public view {
        assertEq(account.owner(), owner);
    }

    function test_initialize_setsEntryPoint() public view {
        assertEq(address(account.entryPoint()), address(entryPoint));
    }

    function test_initialize_cannotReinitialize() public {
        vm.expectRevert();
        account.initialize(stranger);
    }

    function test_initialize_revertsOnZeroAddress() public {
        SmartAccount impl = new SmartAccount(IEntryPoint(address(entryPoint)));
        bytes memory initData = abi.encodeCall(SmartAccount.initialize, (address(0)));

        vm.expectRevert("invalid owner");
        new ERC1967Proxy(address(impl), initData);
    }

    function test_constructor_revertsOnZeroEntryPoint() public {
        vm.expectRevert(SmartAccount.InvalidEntryPoint.selector);
        new SmartAccount(IEntryPoint(address(0)));
    }

    // ───────────────── Signature validation tests ─────────────────────

    function test_validateUserOp_validOwnerSignature() public {
        PackedUserOperation memory userOp = _buildUserOp("");
        userOp.signature = _signUserOp(userOp, ownerKey);

        // Must pass the real userOpHash — _validateSignature uses it to recover the signer
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 0); // SIG_VALIDATION_SUCCESS
    }

    function test_validateUserOp_wrongSigner() public {
        (, uint256 wrongKey) = makeAddrAndKey("wrong");

        PackedUserOperation memory userOp = _buildFreeUserOp("");
        userOp.signature = _signUserOp(userOp, wrongKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    function test_validateUserOp_malformedSignature() public {
        PackedUserOperation memory userOp = _buildUserOp("");
        userOp.signature = hex"dead"; // too short — not a valid 65-byte ECDSA sig
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED, no revert
    }

    function test_validateUserOp_onlyEntryPoint() public {
        PackedUserOperation memory userOp = _buildUserOp("");
        userOp.signature = _signUserOp(userOp, ownerKey);

        vm.prank(stranger);
        vm.expectRevert("account: not from EntryPoint");
        account.validateUserOp(userOp, bytes32(0), 0);
    }

    // ──────────────────────── Execution tests ─────────────────────────

    function test_execute_fromEntryPoint() public {
        // Full ERC-4337 flow: handleOps → validateUserOp → execute → counter.increment
        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildUserOp(callData);
        userOp.signature = _signUserOp(userOp, ownerKey);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;
        entryPoint.handleOps(ops, beneficiary);

        assertEq(counter.getCount(address(account)), 1);
    }

    function test_execute_fromOwner() public {
        vm.prank(owner);
        account.execute(address(counter), 0, abi.encodeCall(Counter.increment, ()));
        assertEq(counter.getCount(address(account)), 1);
    }

    function test_execute_revertsFromStranger() public {
        vm.prank(stranger);
        vm.expectRevert(SmartAccount.OnlyOwnerOrEntryPoint.selector);
        account.execute(address(counter), 0, abi.encodeCall(Counter.increment, ()));
    }

    function test_executeBatch_works() public {
        address[] memory targets = new address[](2);
        targets[0] = address(counter);
        targets[1] = address(counter);

        uint256[] memory values = new uint256[](2);

        bytes[] memory calldatas = new bytes[](2);
        calldatas[0] = abi.encodeCall(Counter.increment, ());
        calldatas[1] = abi.encodeCall(Counter.increment, ());

        vm.prank(owner);
        account.executeBatch(targets, values, calldatas);
        assertEq(counter.getCount(address(account)), 2);
    }

    function test_executeBatch_revertsFromStranger() public {
        address[] memory targets = new address[](1);
        targets[0] = stranger;
        uint256[] memory values = new uint256[](1);
        values[0] = 1 ether;

        vm.prank(stranger);
        vm.expectRevert(SmartAccount.OnlyOwnerOrEntryPoint.selector);
        account.executeBatch(targets, values, new bytes[](1));
    }

    function test_executeBatch_revertsOnLengthMismatch() public {
        address[] memory targets = new address[](2);
        uint256[] memory values = new uint256[](1); // mismatch
        bytes[] memory calldatas = new bytes[](2);

        vm.prank(owner);
        vm.expectRevert("length mismatch");
        account.executeBatch(targets, values, calldatas);
    }

    // ─────────────────────── Receive ETH test ─────────────────────────

    function test_receiveEth() public {
        uint256 balanceBefore = address(account).balance;

        vm.deal(stranger, 1 ether);
        vm.prank(stranger);
        (bool success,) = address(account).call{value: 0.5 ether}("");

        assertTrue(success);
        assertEq(address(account).balance, balanceBefore + 0.5 ether);
    }

    // ───────────────── Session key registration tests ─────────────────

    function test_registerSessionKey_emitsEvent() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.expectEmit(true, false, false, true);
        emit SmartAccount.SessionKeyAdded(sessionKey, 2000);

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));
    }

    function test_registerSessionKey_storesData() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));

        (address target, bytes4 selector, uint48 validAfter, uint48 validUntil) = account.sessionKeys(sessionKey);
        assertEq(target, address(counter));
        assertEq(selector, Counter.increment.selector);
        assertEq(validAfter, 1000);
        assertEq(validUntil, 2000);
    }

    function test_registerSessionKey_revertsZeroAddress() public {
        vm.prank(owner);
        vm.expectRevert(SmartAccount.InvalidSessionKeyParams.selector);
        account.registerSessionKey(address(0), address(counter), Counter.increment.selector, uint48(1000), uint48(2000));
    }

    function test_registerSessionKey_revertsZeroTarget() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        vm.expectRevert(SmartAccount.InvalidSessionKeyParams.selector);
        account.registerSessionKey(sessionKey, address(0), Counter.increment.selector, uint48(1000), uint48(2000));
    }

    function test_registerSessionKey_revertsZeroSelector() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        vm.expectRevert(SmartAccount.InvalidSessionKeyParams.selector);
        account.registerSessionKey(sessionKey, address(counter), bytes4(0), uint48(1000), uint48(2000));
    }

    function test_registerSessionKey_revertsZeroValidUntil() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        vm.expectRevert(SmartAccount.InvalidSessionKeyParams.selector);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(0));
    }

    function test_registerSessionKey_revertsValidUntilLteValidAfter() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        vm.expectRevert(SmartAccount.InvalidSessionKeyParams.selector);
        account.registerSessionKey(
            sessionKey,
            address(counter),
            Counter.increment.selector,
            uint48(2000),
            uint48(2000) // equal — should fail
        );
    }

    function test_registerSessionKey_revertsDuplicate() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));

        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(SmartAccount.SessionKeyAlreadyRegistered.selector, sessionKey));
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));
    }

    function test_registerSessionKey_revertsFromStranger() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(stranger);
        vm.expectRevert(SmartAccount.OnlyOwnerOrEntryPoint.selector);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));
    }

    function test_registerSessionKey_viaEntryPoint() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        bytes memory callData = abi.encodeCall(
            SmartAccount.registerSessionKey,
            (sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000))
        );
        PackedUserOperation memory userOp = _buildUserOp(callData);
        userOp.signature = _signUserOp(userOp, ownerKey);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;
        entryPoint.handleOps(ops, beneficiary);

        (,,, uint48 validUntil) = account.sessionKeys(sessionKey);
        assertEq(validUntil, 2000);
    }

    // ─────────────────── Session key revocation tests ─────────────────

    function test_revokeSessionKey_emitsEvent() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));

        vm.expectEmit(true, false, false, false);
        emit SmartAccount.SessionKeyRevoked(sessionKey);

        vm.prank(owner);
        account.revokeSessionKey(sessionKey);
    }

    function test_revokeSessionKey_deletesData() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));

        vm.prank(owner);
        account.revokeSessionKey(sessionKey);

        (,,, uint48 validUntil) = account.sessionKeys(sessionKey);
        assertEq(validUntil, 0);
    }

    function test_revokeSessionKey_revertsIfNotRegistered() public {
        vm.prank(owner);
        vm.expectRevert(abi.encodeWithSelector(SmartAccount.SessionKeyNotRegistered.selector, stranger));
        account.revokeSessionKey(stranger);
    }

    function test_revokeSessionKey_revertsFromStranger() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));

        vm.prank(stranger);
        vm.expectRevert(SmartAccount.OnlyOwnerOrEntryPoint.selector);
        account.revokeSessionKey(sessionKey);
    }

    function test_revokeSessionKey_viaEntryPoint() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(1000), uint48(2000));

        bytes memory callData = abi.encodeCall(SmartAccount.revokeSessionKey, (sessionKey));
        PackedUserOperation memory userOp = _buildUserOp(callData);
        userOp.signature = _signUserOp(userOp, ownerKey);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;
        entryPoint.handleOps(ops, beneficiary);

        (,,, uint48 validUntil) = account.sessionKeys(sessionKey);
        assertEq(validUntil, 0);
    }

    // ──────────────── Session key validation tests (unit) ─────────────

    function test_validateUserOp_sessionKey_validOp() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);

        assertNotEq(validationData, 0);
        assertNotEq(validationData, 1);

        // Decode: lowest 160 bits = aggregator (0), next 48 bits = validUntil, next 48 bits = validAfter.
        // uint48 truncation is safe because each field is a 48-bit slice by ERC-4337 packing spec.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint48 validUntil = uint48(validationData >> 160);
        // forge-lint: disable-next-line(unsafe-typecast)
        uint48 validAfter = uint48(validationData >> 208);
        assertEq(validUntil, 5000);
        assertEq(validAfter, 100);
    }

    function test_validateUserOp_sessionKey_wrongTarget() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");
        address wrongTarget = makeAddr("wrongTarget");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (wrongTarget, 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    function test_validateUserOp_sessionKey_wrongSelector() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(
            sessionKey,
            address(counter),
            Counter.increment.selector, // only increment allowed
            uint48(100),
            uint48(5000)
        );

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.setNumber, (42))));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    function test_validateUserOp_sessionKey_executeBatchRejected() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        address[] memory targets = new address[](1);
        targets[0] = address(counter);
        uint256[] memory values = new uint256[](1);
        bytes[] memory calldatas = new bytes[](1);
        calldatas[0] = abi.encodeCall(Counter.increment, ());

        bytes memory callData = abi.encodeCall(SmartAccount.executeBatch, (targets, values, calldatas));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    function test_validateUserOp_sessionKey_revokedKeyFails() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        vm.prank(owner);
        account.revokeSessionKey(sessionKey);

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    function test_validateUserOp_sessionKey_nonCanonicalOffset() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        // Craft calldata with non-canonical ABI offset.
        // Normal execute(address,uint256,bytes) has offset 0x60 at [68:100].
        // We set offset to 0xA0, place the allowed selector at [132:136] to
        // fool a naive fixed-offset check, and put the real (malicious) data
        // where Solidity's abi.decode would actually read it.
        bytes memory malicious = abi.encodePacked(
            SmartAccount.execute.selector, // [0:4]   outer selector
            bytes32(uint256(uint160(address(counter)))), // [4:36]  target
            bytes32(uint256(0)), // [36:68] value
            bytes32(uint256(0xA0)), // [68:100] non-canonical offset
            bytes32(0), // [100:132] padding
            Counter.increment.selector, // [132:136] decoy selector
            bytes28(0), // [136:164] padding
            bytes32(uint256(4)), // [164:196] length of inner data
            Counter.setNumber.selector, // [196:200] actual malicious selector
            bytes28(0) // [200:228] padding
        );

        PackedUserOperation memory userOp = _buildFreeUserOp(malicious);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    function test_validateUserOp_sessionKey_nonZeroValue() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 1 ether, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    /// @notice Solidity's decoder reverts on an address word with non-zero upper
    ///         12 bytes, so execute() could never run this op. Validation must
    ///         reject it rather than let it burn gas in the execution phase.
    function test_validateUserOp_sessionKey_dirtyTargetUpperBytes() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        // Bytes 4..15 are the upper 12 bytes of the target word; dirty each one in turn.
        for (uint256 i = 4; i < 16; i++) {
            bytes memory callData =
                abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
            callData[i] = 0x01;
            PackedUserOperation memory userOp = _buildFreeUserOp(callData);
            userOp.signature = _signUserOp(userOp, sessionPrivKey);
            bytes32 userOpHash = this.getUserOpHash(userOp);

            vm.prank(address(entryPoint));
            uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
            assertEq(validationData, 1); // SIG_VALIDATION_FAILED
        }
    }

    function test_validateUserOp_sessionKey_zeroDataLength() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        // Craft calldata where data.length is 0 but trailing bytes contain the
        // allowed selector at [132:136]. Without the dataLen check, our validation
        // would read the trailing bytes and pass, while execute would forward empty
        // calldata (hitting the target's fallback instead of increment).
        bytes memory malicious = abi.encodePacked(
            SmartAccount.execute.selector, // [0:4]   outer selector
            bytes32(uint256(uint160(address(counter)))), // [4:36]  target
            bytes32(uint256(0)), // [36:68] value
            bytes32(uint256(0x60)), // [68:100] canonical offset
            bytes32(uint256(0)), // [100:132] data.length = 0
            Counter.increment.selector, // [132:136] trailing decoy
            bytes28(0) // [136:164] padding
        );

        PackedUserOperation memory userOp = _buildFreeUserOp(malicious);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    function test_validateUserOp_sessionKey_truncatedCallData() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        // Craft calldata that is 100 bytes — long enough to pass a naive >= 100
        // check but too short for the [100:132] slice. Must return
        // SIG_VALIDATION_FAILED, not revert.
        bytes memory truncated = abi.encodePacked(
            SmartAccount.execute.selector, // [0:4]   outer selector
            bytes32(uint256(uint160(address(counter)))), // [4:36]  target
            bytes32(uint256(0)), // [36:68] value
            bytes32(uint256(0x60)) // [68:100] canonical offset
            // nothing beyond 100 — triggers OOB without the length fix
        );

        PackedUserOperation memory userOp = _buildFreeUserOp(truncated);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED, no revert
    }

    function test_validateUserOp_sessionKey_hugeDataLen() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        // Craft calldata with a huge data.length that would overflow 132 + dataLen.
        // Must return SIG_VALIDATION_FAILED, not revert with arithmetic overflow.
        bytes memory malicious = abi.encodePacked(
            SmartAccount.execute.selector, // [0:4]   outer selector
            bytes32(uint256(uint160(address(counter)))), // [4:36]  target
            bytes32(uint256(0)), // [36:68] value
            bytes32(uint256(0x60)), // [68:100] canonical offset
            bytes32(type(uint256).max), // [100:132] huge dataLen
            Counter.increment.selector, // [132:136] inner selector
            bytes28(0) // [136:164] padding
        );

        PackedUserOperation memory userOp = _buildFreeUserOp(malicious);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED, no revert
    }

    // ──────────── Session key full EntryPoint flow tests ──────────────

    function test_execute_sessionKey_fullFlow() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        uint48 validAfter = uint48(block.timestamp);
        uint48 validUntil = uint48(block.timestamp + 1 hours);

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, validAfter, validUntil);

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;
        entryPoint.handleOps(ops, beneficiary);

        assertEq(counter.getCount(address(account)), 1);
    }

    function test_execute_sessionKey_expiredKeyRejected() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        uint48 validAfter = uint48(100);
        uint48 validUntil = uint48(200);

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, validAfter, validUntil);

        // Move past expiry
        vm.warp(300);

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;

        // Match on the selector only — the reason string is upstream-specific and may
        // change across account-abstraction versions. The important assertion is that
        // the EntryPoint rejects the operation via FailedOp.
        try entryPoint.handleOps(ops, beneficiary) {
            fail("handleOps should have reverted");
        } catch (bytes memory reason) {
            // bytes4 truncation is safe: FailedOp's selector is exactly the first 4 bytes.
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(reason), IEntryPoint.FailedOp.selector);
        }
    }

    function test_execute_sessionKey_notYetValidRejected() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        uint48 validAfter = uint48(1000);
        uint48 validUntil = uint48(2000);

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, validAfter, validUntil);

        // Stay before validAfter
        vm.warp(500);

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;

        try entryPoint.handleOps(ops, beneficiary) {
            fail("handleOps should have reverted");
        } catch (bytes memory reason) {
            // bytes4 truncation is safe: FailedOp's selector is exactly the first 4 bytes.
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(bytes4(reason), IEntryPoint.FailedOp.selector);
        }
    }

    function test_execute_sessionKey_multipleKeysIndependent() public {
        (address keyA, uint256 privA) = makeAddrAndKey("keyA");
        (address keyB, uint256 privB) = makeAddrAndKey("keyB");

        uint48 validAfter = uint48(block.timestamp);
        uint48 validUntil = uint48(block.timestamp + 1 hours);

        // keyA: only counter.increment
        vm.prank(owner);
        account.registerSessionKey(keyA, address(counter), Counter.increment.selector, validAfter, validUntil);

        // keyB: only counter.setNumber
        vm.prank(owner);
        account.registerSessionKey(keyB, address(counter), Counter.setNumber.selector, validAfter, validUntil);

        // keyA can increment
        bytes memory callDataA =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory opA = _buildFreeUserOp(callDataA);
        opA.signature = _signUserOp(opA, privA);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = opA;
        entryPoint.handleOps(ops, beneficiary);
        assertEq(counter.getCount(address(account)), 1);

        // keyB can setNumber
        bytes memory callDataB =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.setNumber, (42))));
        PackedUserOperation memory opB = _buildFreeUserOp(callDataB);
        opB.signature = _signUserOp(opB, privB);

        ops[0] = opB;
        entryPoint.handleOps(ops, beneficiary);
        assertEq(counter.getCount(address(account)), 42);

        // keyA cannot setNumber (wrong selector for keyA)
        bytes memory callDataBad =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.setNumber, (99))));
        PackedUserOperation memory opBad = _buildFreeUserOp(callDataBad);
        opBad.signature = _signUserOp(opBad, privA);
        bytes32 opBadHash = this.getUserOpHash(opBad);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(opBad, opBadHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    function test_execute_sessionKey_cannotEscalateViaSelfCall() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");

        // Deliberately scope the session key to target the account itself with
        // registerSessionKey's selector. _validateSessionKey passes (target, selector,
        // and time bounds all match), but the self-call during execution hits
        // onlyOwnerOrEntryPoint because msg.sender is address(account), not the
        // EntryPoint or owner. Defense-in-depth: validation alone doesn't prevent
        // this; the modifier does.
        vm.prank(owner);
        account.registerSessionKey(
            sessionKey,
            address(account),
            SmartAccount.registerSessionKey.selector,
            uint48(block.timestamp),
            uint48(block.timestamp + 1 hours)
        );

        // Validation should pass — target and selector match the session key scope.
        bytes memory innerData = abi.encodeCall(
            SmartAccount.registerSessionKey,
            (makeAddr("evil"), address(counter), Counter.increment.selector, uint48(100), uint48(9999))
        );
        bytes memory callData = abi.encodeCall(SmartAccount.execute, (address(account), 0, innerData));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        // Validation succeeds (not 0 = owner success, not 1 = failed) — returns packed time bounds.
        assertNotEq(validationData, 1, "validation should pass for scoped self-call");

        // But the full flow through handleOps records success=false: the inner
        // self-call reverts with OnlyOwnerOrEntryPoint because msg.sender is
        // address(account) during the delegated call.
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;

        vm.recordLogs();
        entryPoint.handleOps(ops, beneficiary);

        // The UserOperationEvent's success field (2nd non-indexed param) should be false.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool foundEvent = false;
        for (uint256 i = 0; i < logs.length; i++) {
            if (
                logs[i].topics[0]
                    == keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)")
            ) {
                (, bool success,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                assertFalse(success, "self-call should fail at execution time");
                foundEvent = true;
                break;
            }
        }
        assertTrue(foundEvent, "UserOperationEvent not emitted");

        // Confirm the escalation had no effect: "evil" key was not registered.
        (,,, uint48 evilValidUntil) = account.sessionKeys(makeAddr("evil"));
        assertEq(evilValidUntil, 0, "evil session key must not be registered");
    }

    // ───────────────────── Ownership transfer tests ────────────────────

    function test_transferOwnership_updatesOwnerAndEmitsEvent() public {
        address newOwner = makeAddr("newOwner");

        vm.expectEmit(true, true, false, false);
        emit SmartAccount.OwnershipTransferred(owner, newOwner);

        vm.prank(owner);
        account.transferOwnership(newOwner);

        assertEq(account.owner(), newOwner);
    }

    function test_transferOwnership_revertsZeroAddress() public {
        vm.prank(owner);
        vm.expectRevert(SmartAccount.InvalidNewOwner.selector);
        account.transferOwnership(address(0));
    }

    function test_transferOwnership_revertsFromStranger() public {
        vm.prank(stranger);
        vm.expectRevert(SmartAccount.OnlyOwnerOrEntryPoint.selector);
        account.transferOwnership(stranger);
    }

    function test_transferOwnership_viaEntryPoint() public {
        address newOwner = makeAddr("newOwner");

        bytes memory callData = abi.encodeCall(SmartAccount.transferOwnership, (newOwner));
        PackedUserOperation memory userOp = _buildUserOp(callData);
        userOp.signature = _signUserOp(userOp, ownerKey);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;
        entryPoint.handleOps(ops, beneficiary);

        assertEq(account.owner(), newOwner);
    }

    function test_transferOwnership_sessionKeyCannotEscalateViaSelfCall() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");
        address attacker = makeAddr("attacker");

        // Deliberately scope the session key to target the account itself with
        // transferOwnership's selector. _validateSessionKey passes (target, selector,
        // and time bounds all match), but the self-call during execution hits
        // onlyOwnerOrEntryPoint because msg.sender is address(account), not the
        // EntryPoint or owner. Defense-in-depth: validation alone doesn't prevent
        // this; the modifier does.
        vm.prank(owner);
        account.registerSessionKey(
            sessionKey,
            address(account),
            SmartAccount.transferOwnership.selector,
            uint48(block.timestamp),
            uint48(block.timestamp + 1 hours)
        );

        bytes memory innerData = abi.encodeCall(SmartAccount.transferOwnership, (attacker));
        bytes memory callData = abi.encodeCall(SmartAccount.execute, (address(account), 0, innerData));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        // Validation succeeds — target and selector match the session key scope.
        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertNotEq(validationData, 1, "validation should pass for scoped self-call");

        // But the full flow through handleOps records success=false: the inner
        // self-call reverts with OnlyOwnerOrEntryPoint because msg.sender is
        // address(account) during the delegated call.
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;

        vm.recordLogs();
        entryPoint.handleOps(ops, beneficiary);

        // The UserOperationEvent's success field (2nd non-indexed param) should be false.
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool foundEvent = false;
        for (uint256 i = 0; i < logs.length; i++) {
            if (
                logs[i].topics[0]
                    == keccak256("UserOperationEvent(bytes32,address,address,uint256,bool,uint256,uint256)")
            ) {
                (, bool success,,) = abi.decode(logs[i].data, (uint256, bool, uint256, uint256));
                assertFalse(success, "self-call should fail at execution time");
                foundEvent = true;
                break;
            }
        }
        assertTrue(foundEvent, "UserOperationEvent not emitted");

        // Confirm the escalation had no effect: owner is unchanged.
        assertEq(account.owner(), owner, "owner must not change via session key self-call");
    }

    function test_transferOwnership_newOwnerSignatureValidAfterTransfer() public {
        (address newOwner, uint256 newOwnerKey) = makeAddrAndKey("newOwner");

        vm.prank(owner);
        account.transferOwnership(newOwner);

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildUserOp(callData);
        userOp.signature = _signUserOp(userOp, newOwnerKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 0); // SIG_VALIDATION_SUCCESS

        // Full flow: the nonce is only consumed by handleOps (a direct
        // validateUserOp call doesn't touch the EntryPoint's NonceManager),
        // so the same op can go through the real path.
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;
        entryPoint.handleOps(ops, beneficiary);

        assertEq(counter.getCount(address(account)), 1);
    }

    function test_transferOwnership_oldOwnerSignatureRejectedAfterTransfer() public {
        address newOwner = makeAddr("newOwner");

        vm.prank(owner);
        account.transferOwnership(newOwner);

        // The old owner is neither the current owner nor a registered session key.
        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, ownerKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, 1); // SIG_VALIDATION_FAILED
    }

    /// @notice A holder of a compromised owner key plants a far-future session key
    ///         scoped to token.transfer, then the real owner rotates. The planted key
    ///         must not be able to drain the account afterwards.
    function test_transferOwnership_revokesSessionKeysRegisteredBefore() public {
        FaucetToken token = new FaucetToken();
        vm.prank(address(account));
        token.claim();
        uint256 balance = token.balanceOf(address(account));

        (address plantedKey, uint256 plantedPrivKey) = makeAddrAndKey("plantedKey");
        address attacker = makeAddr("attacker");

        vm.prank(owner);
        account.registerSessionKey(
            plantedKey, address(token), token.transfer.selector, uint48(block.timestamp), type(uint48).max
        );

        vm.prank(owner);
        account.transferOwnership(makeAddr("newOwner"));

        bytes memory callData = abi.encodeCall(
            SmartAccount.execute, (address(token), 0, abi.encodeCall(token.transfer, (attacker, balance)))
        );
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, plantedPrivKey);
        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;

        vm.expectRevert(abi.encodeWithSelector(IEntryPoint.FailedOp.selector, 0, "AA24 signature error"));
        entryPoint.handleOps(ops, beneficiary);

        assertEq(token.balanceOf(address(account)), balance);
        assertEq(token.balanceOf(attacker), 0);
    }

    function test_transferOwnership_sessionKeysReadAsUnregistered() public {
        (address sessionKey,) = makeAddrAndKey("sessionKey");
        address newOwner = makeAddr("newOwner");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        vm.prank(owner);
        account.transferOwnership(newOwner);

        (address target, bytes4 selector, uint48 validAfter, uint48 validUntil) = account.sessionKeys(sessionKey);
        assertEq(target, address(0));
        assertEq(selector, bytes4(0));
        assertEq(validAfter, 0);
        assertEq(validUntil, 0);

        vm.prank(newOwner);
        vm.expectRevert(abi.encodeWithSelector(SmartAccount.SessionKeyNotRegistered.selector, sessionKey));
        account.revokeSessionKey(sessionKey);
    }

    function test_transferOwnership_newOwnerCanReRegisterKey() public {
        (address sessionKey, uint256 sessionPrivKey) = makeAddrAndKey("sessionKey");
        address newOwner = makeAddr("newOwner");

        vm.prank(owner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(100), uint48(5000));

        vm.prank(owner);
        account.transferOwnership(newOwner);

        vm.prank(newOwner);
        account.registerSessionKey(sessionKey, address(counter), Counter.increment.selector, uint48(200), uint48(6000));

        bytes memory callData =
            abi.encodeCall(SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ())));
        PackedUserOperation memory userOp = _buildFreeUserOp(callData);
        userOp.signature = _signUserOp(userOp, sessionPrivKey);
        bytes32 userOpHash = this.getUserOpHash(userOp);

        vm.prank(address(entryPoint));
        uint256 validationData = account.validateUserOp(userOp, userOpHash, 0);
        assertEq(validationData, (uint256(200) << 208) | (uint256(6000) << 160));
    }

    // ─────────────── Execution: ETH forwarding & reverts ──────────────

    function test_execute_forwardsEthValue() public {
        address payable recipient = payable(makeAddr("recipient"));
        uint256 sendAmount = 0.5 ether;
        uint256 recipientBefore = recipient.balance;

        vm.prank(owner);
        account.execute(recipient, sendAmount, "");

        assertEq(recipient.balance, recipientBefore + sendAmount);
    }

    function test_execute_revertsOnFailedCall() public {
        Reverter reverter = new Reverter();

        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(
                SmartAccount.CallFailed.selector, abi.encodeWithSelector(Reverter.AlwaysReverts.selector)
            )
        );
        account.execute(address(reverter), 0, abi.encodeCall(Reverter.fail, ()));
    }

    function test_executeBatch_forwardsEthValues() public {
        address payable recipientA = payable(makeAddr("recipientA"));
        address payable recipientB = payable(makeAddr("recipientB"));

        address[] memory targets = new address[](2);
        targets[0] = recipientA;
        targets[1] = recipientB;

        uint256[] memory values = new uint256[](2);
        values[0] = 0.3 ether;
        values[1] = 0.2 ether;

        bytes[] memory calldatas = new bytes[](2);
        calldatas[0] = "";
        calldatas[1] = "";

        vm.prank(owner);
        account.executeBatch(targets, values, calldatas);

        assertEq(recipientA.balance, 0.3 ether);
        assertEq(recipientB.balance, 0.2 ether);
    }

    function test_executeBatch_revertsOnFailedCall() public {
        Reverter reverter = new Reverter();

        address[] memory targets = new address[](2);
        targets[0] = address(counter);
        targets[1] = address(reverter);

        uint256[] memory values = new uint256[](2);

        bytes[] memory calldatas = new bytes[](2);
        calldatas[0] = abi.encodeCall(Counter.increment, ());
        calldatas[1] = abi.encodeCall(Reverter.fail, ());

        vm.prank(owner);
        vm.expectRevert(
            abi.encodeWithSelector(
                SmartAccount.CallFailed.selector, abi.encodeWithSelector(Reverter.AlwaysReverts.selector)
            )
        );
        account.executeBatch(targets, values, calldatas);
    }

    function test_executeBatch_viaEntryPoint() public {
        address[] memory targets = new address[](2);
        targets[0] = address(counter);
        targets[1] = address(counter);

        uint256[] memory values = new uint256[](2);

        bytes[] memory calldatas = new bytes[](2);
        calldatas[0] = abi.encodeCall(Counter.increment, ());
        calldatas[1] = abi.encodeCall(Counter.increment, ());

        bytes memory callData = abi.encodeCall(SmartAccount.executeBatch, (targets, values, calldatas));
        PackedUserOperation memory userOp = _buildUserOp(callData);
        userOp.signature = _signUserOp(userOp, ownerKey);

        PackedUserOperation[] memory ops = new PackedUserOperation[](1);
        ops[0] = userOp;
        entryPoint.handleOps(ops, beneficiary);

        assertEq(counter.getCount(address(account)), 2);
    }
}

/// @notice Helper that always reverts — used to test execute/executeBatch error propagation.
contract Reverter {
    error AlwaysReverts();

    function fail() external pure {
        revert AlwaysReverts();
    }
}
