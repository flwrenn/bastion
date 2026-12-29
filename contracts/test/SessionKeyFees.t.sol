// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {EntryPoint} from "@account-abstraction/contracts/core/EntryPoint.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {IPaymaster} from "@account-abstraction/contracts/interfaces/IPaymaster.sol";
import {PackedUserOperation} from "@account-abstraction/contracts/interfaces/PackedUserOperation.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {SmartAccount} from "../src/SmartAccount.sol";
import {SmartAccountFactory} from "../src/SmartAccountFactory.sol";
import {Counter} from "../src/Counter.sol";

/// @notice Pays for every operation.
contract Sponsor is IPaymaster {
    function validatePaymasterUserOp(PackedUserOperation calldata, bytes32, uint256)
        external
        pure
        returns (bytes memory, uint256)
    {
        return ("", 0);
    }

    function postOp(PostOpMode, bytes calldata, uint256, uint256) external pure {}
}

/// @notice Whoever submits a bundle collects its fees, so a key that can make the account
///         pay them can take its ETH while calling nothing but the function it was given.
contract SessionKeyFeesTest is Test {
    using MessageHashUtils for bytes32;

    uint256 internal constant GAS = 1_000_000;

    EntryPoint internal entryPoint;
    SmartAccount internal account;
    Counter internal counter;
    address internal sponsor;
    address internal owner;
    uint256 internal ownerPriv;
    address internal thief;
    uint256 internal thiefPriv;

    function setUp() public {
        entryPoint = new EntryPoint();
        counter = new Counter();
        (owner, ownerPriv) = makeAddrAndKey("owner");
        (thief, thiefPriv) = makeAddrAndKey("thief");
        account = new SmartAccountFactory(IEntryPoint(address(entryPoint))).createAccount(owner, 0);
        vm.prank(owner);
        account.registerSessionKey(thief, address(counter), Counter.increment.selector, 0, type(uint48).max);

        sponsor = address(new Sponsor());
        entryPoint.depositTo{value: 100 ether}(sponsor);
        vm.deal(address(account), 10 ether);
    }

    // ───────────────────────────── Helpers ─────────────────────────────

    /// @dev External so that the operation reaches getUserOpHash as calldata.
    function hashOf(PackedUserOperation calldata op) external view returns (bytes32) {
        return entryPoint.getUserOpHash(op);
    }

    function _bundle(uint256 priv, uint256 feePerGas, bytes memory paymasterAndData)
        internal
        view
        returns (PackedUserOperation[] memory)
    {
        return _bundle(priv, feePerGas, feePerGas, paymasterAndData);
    }

    /// @dev The one call the key is allowed to make, at a price the signer chooses.
    function _bundle(uint256 priv, uint256 priorityFeePerGas, uint256 maxFeePerGas, bytes memory paymasterAndData)
        internal
        view
        returns (PackedUserOperation[] memory ops)
    {
        PackedUserOperation memory op = PackedUserOperation({
            sender: address(account),
            nonce: account.getNonce(),
            initCode: "",
            callData: abi.encodeCall(
                SmartAccount.execute, (address(counter), 0, abi.encodeCall(Counter.increment, ()))
            ),
            accountGasLimits: bytes32((uint256(200_000) << 128) | 200_000),
            preVerificationGas: GAS,
            gasFees: bytes32((priorityFeePerGas << 128) | maxFeePerGas),
            paymasterAndData: paymasterAndData,
            signature: ""
        });
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(priv, this.hashOf(op).toEthSignedMessageHash());
        op.signature = abi.encodePacked(r, s, v);
        ops = new PackedUserOperation[](1);
        ops[0] = op;
    }

    function _paidBy(address paymaster) internal pure returns (bytes memory) {
        return abi.encodePacked(paymaster, uint128(100_000), uint128(0));
    }

    /// @dev Everything the account owns in ETH: its balance and its EntryPoint deposit.
    function _wealth() internal view returns (uint256) {
        return address(account).balance + entryPoint.balanceOf(address(account));
    }

    /// @dev The thief submits their own bundle, as anyone may.
    function _assertRefusedFree(PackedUserOperation[] memory ops) internal {
        uint256 before = _wealth();
        vm.prank(thief, thief);
        try entryPoint.handleOps(ops, payable(thief)) {} catch {}
        assertEq(thief.balance, 0, "the thief was paid");
        assertEq(_wealth(), before, "the account paid");
        assertEq(counter.getCount(address(account)), 0, "the operation ran");
    }

    // ────────────────────────── What a key cannot do ──────────────────────────

    function test_feesCannotTakeTheBalance() public {
        _assertRefusedFree(_bundle(thiefPriv, 5000 gwei, ""));
    }

    function test_feesCannotTakeTheDeposit() public {
        entryPoint.depositTo{value: 10 ether}(address(account));
        vm.deal(address(account), 0);
        _assertRefusedFree(_bundle(thiefPriv, 5000 gwei, ""));
    }

    /// @notice The EntryPoint takes paymaster data that names no paymaster, and then
    ///         charges the account.
    function test_feesCannotHideBehindAnEmptyPaymaster() public {
        _assertRefusedFree(_bundle(thiefPriv, 5000 gwei, _paidBy(address(0))));
    }

    function test_theAccountCannotBeItsOwnPaymaster() public {
        entryPoint.depositTo{value: 10 ether}(address(account));
        _assertRefusedFree(_bundle(thiefPriv, 5000 gwei, _paidBy(address(account))));
    }

    /// @notice Whatever price and paymaster a key signs, the account pays nothing.
    function testFuzz_theAccountNeverPays(uint256 priorityFeePerGas, uint256 maxFeePerGas, uint256 paymaster) public {
        priorityFeePerGas = bound(priorityFeePerGas, 0, 5000 gwei);
        // Half the runs ask for no fee at all, which the account accepts without a sponsor.
        maxFeePerGas = maxFeePerGas % 2 == 0 ? 0 : bound(maxFeePerGas, 0, 5000 gwei);
        entryPoint.depositTo{value: 5 ether}(address(account));
        bytes[4] memory paymasters = [bytes(""), _paidBy(address(0)), _paidBy(address(account)), _paidBy(sponsor)];
        PackedUserOperation[] memory ops =
            _bundle(thiefPriv, priorityFeePerGas, maxFeePerGas, paymasters[paymaster % 4]);

        uint256 before = _wealth();
        vm.prank(thief, thief);
        try entryPoint.handleOps(ops, payable(thief)) {} catch {}
        assertEq(_wealth(), before);
    }

    // ─────────────────────────── What still works ─────────────────────────────

    function test_aSponsoredCallRuns() public {
        uint256 before = _wealth();
        vm.prank(thief, thief);
        entryPoint.handleOps(_bundle(thiefPriv, 100 gwei, _paidBy(sponsor)), payable(thief));
        assertEq(counter.getCount(address(account)), 1);
        assertEq(_wealth(), before);
    }

    function test_aFreeCallRuns() public {
        uint256 before = _wealth();
        vm.prank(thief, thief);
        entryPoint.handleOps(_bundle(thiefPriv, 0, ""), payable(thief));
        assertEq(counter.getCount(address(account)), 1);
        assertEq(_wealth(), before);
    }

    function test_theOwnerMayStillPay() public {
        uint256 before = _wealth();
        vm.prank(thief, thief);
        entryPoint.handleOps(_bundle(ownerPriv, 100 gwei, ""), payable(thief));
        assertEq(counter.getCount(address(account)), 1);
        assertLt(_wealth(), before);
    }
}
