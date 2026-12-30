// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Test} from "forge-std/Test.sol";
import {IEntryPoint} from "@account-abstraction/contracts/interfaces/IEntryPoint.sol";
import {ERC721} from "@openzeppelin/contracts/token/ERC721/ERC721.sol";
import {ERC1155} from "@openzeppelin/contracts/token/ERC1155/ERC1155.sol";
import {SmartAccount} from "../src/SmartAccount.sol";
import {SmartAccountFactory} from "../src/SmartAccountFactory.sol";

contract Collectible is ERC721("Collectible", "ONE") {
    function safeMint(address to, uint256 id) external {
        _safeMint(to, id);
    }
}

contract Items is ERC1155("") {
    function mint(address to, uint256[] calldata ids, uint256[] calldata amounts) external {
        ids.length == 1 ? _mint(to, ids[0], amounts[0], "") : _mintBatch(to, ids, amounts, "");
    }
}

/// @notice ERC-1155 tokens, and ERC-721 tokens sent with safeTransferFrom, only go to
///         contracts that say they can hold them.
contract TokenReceiptTest is Test {
    SmartAccount internal account;

    function setUp() public {
        account = new SmartAccountFactory(IEntryPoint(makeAddr("entryPoint"))).createAccount(makeAddr("owner"), 0);
    }

    function test_holdsASafelySentErc721() public {
        Collectible token = new Collectible();
        token.safeMint(address(account), 7);
        assertEq(token.ownerOf(7), address(account));
    }

    function test_holdsErc1155Tokens() public {
        Items items = new Items();
        uint256[] memory one = new uint256[](1);
        uint256[] memory two = new uint256[](2);
        (one[0], two[0], two[1]) = (5, 6, 7);

        items.mint(address(account), one, one);
        items.mint(address(account), two, two);
        assertEq(items.balanceOf(address(account), 5), 5);
        assertEq(items.balanceOf(address(account), 7), 7);
    }
}
