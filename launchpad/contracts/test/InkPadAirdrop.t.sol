// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {PadAirdrop} from "../src/inkpad/PadAirdrop.sol";

contract ATok is ERC20 {
    constructor() ERC20("A", "A") {}
    function mint(address to, uint256 v) external { _mint(to, v); }
}

/// A token that keeps 2% of every transfer (as a launched token with a creator tax does).
contract TaxTok is ERC20 {
    address public immutable sink = address(0xFEE);
    constructor() ERC20("T", "T") {}
    function mint(address to, uint256 v) external { _mint(to, v); }
    function _update(address from, address to, uint256 v) internal override {
        if (from == address(0) || to == address(0)) { super._update(from, to, v); return; }
        uint256 cut = v / 50;
        super._update(from, sink, cut);
        super._update(from, to, v - cut);
    }
}

contract InkPadAirdropTest is Test {
    PadAirdrop air;
    ATok tok;
    address dev = address(0xD0);

    function setUp() public {
        air = new PadAirdrop();
        tok = new ATok();
        tok.mint(dev, 1_000_000 ether);
        vm.prank(dev);
        tok.approve(address(air), type(uint256).max);
    }

    function _list(uint256 n) internal pure returns (address[] memory to, uint256[] memory amt, uint256 total) {
        to = new address[](n); amt = new uint256[](n);
        for (uint256 i; i < n; i++) { to[i] = address(uint160(0x1000 + i)); amt[i] = (i + 1) * 1 ether; total += amt[i]; }
    }

    function test_send_pays_each_wallet_its_amount_and_holds_nothing() public {
        (address[] memory to, uint256[] memory amt, uint256 total) = _list(20);
        vm.prank(dev);
        air.send(IERC20(address(tok)), to, amt, total);
        for (uint256 i; i < 20; i++) assertEq(tok.balanceOf(to[i]), amt[i]);
        assertEq(tok.balanceOf(dev), 1_000_000 ether - total);
        assertEq(tok.balanceOf(address(air)), 0);
    }

    function test_send_equal() public {
        (address[] memory to,,) = _list(7);
        vm.prank(dev);
        air.sendEqual(IERC20(address(tok)), to, 3 ether);
        for (uint256 i; i < 7; i++) assertEq(tok.balanceOf(to[i]), 3 ether);
        assertEq(tok.balanceOf(dev), 1_000_000 ether - 21 ether);
    }

    function test_a_wrong_list_sends_nothing() public {
        (address[] memory to, uint256[] memory amt, uint256 total) = _list(5);
        vm.startPrank(dev);
        vm.expectRevert(PadAirdrop.TotalMismatch.selector);
        air.send(IERC20(address(tok)), to, amt, total - 1);
        amt[3] = 0;
        vm.expectRevert(abi.encodeWithSelector(PadAirdrop.ZeroAmount.selector, 3));
        air.send(IERC20(address(tok)), to, amt, total);
        amt[3] = 4 ether; to[2] = address(0);
        vm.expectRevert(abi.encodeWithSelector(PadAirdrop.ZeroRecipient.selector, 2));
        air.send(IERC20(address(tok)), to, amt, total);
        uint256[] memory short = new uint256[](4);
        to[2] = address(0x77);
        vm.expectRevert(PadAirdrop.LengthMismatch.selector);
        air.send(IERC20(address(tok)), to, short, 0);
        vm.expectRevert(PadAirdrop.Empty.selector);
        air.send(IERC20(address(tok)), new address[](0), new uint256[](0), 0);
        vm.stopPrank();
        assertEq(tok.balanceOf(dev), 1_000_000 ether);
    }

    function test_the_cap_on_wallets() public {
        (address[] memory to, uint256[] memory amt, uint256 total) = _list(501);
        vm.prank(dev);
        vm.expectRevert(PadAirdrop.TooMany.selector);
        air.send(IERC20(address(tok)), to, amt, total);
        (to, amt, total) = _list(500);
        vm.prank(dev);
        air.send(IERC20(address(tok)), to, amt, total);
        assertEq(tok.balanceOf(to[499]), 500 ether);
    }

    function test_only_the_callers_own_tokens_move() public {
        (address[] memory to, uint256[] memory amt, uint256 total) = _list(3);
        address stranger = address(0xBAD);
        vm.prank(stranger); // dev's allowance to the contract cannot be spent by someone else
        vm.expectRevert();
        air.send(IERC20(address(tok)), to, amt, total);
        assertEq(tok.balanceOf(dev), 1_000_000 ether);
    }

    function test_a_taxed_token_delivers_less_and_nothing_sticks() public {
        TaxTok t = new TaxTok();
        t.mint(dev, 1000 ether);
        vm.prank(dev);
        t.approve(address(air), type(uint256).max);
        (address[] memory to,,) = _list(4);
        vm.prank(dev);
        air.sendEqual(IERC20(address(t)), to, 100 ether);
        for (uint256 i; i < 4; i++) assertEq(t.balanceOf(to[i]), 98 ether);
        assertEq(t.balanceOf(dev), 600 ether);
        assertEq(t.balanceOf(address(air)), 0);
    }

    function testFuzz_totals(uint8 n, uint64 seed) public {
        uint256 k = bound(uint256(n), 1, 60);
        address[] memory to = new address[](k); uint256[] memory amt = new uint256[](k); uint256 total;
        for (uint256 i; i < k; i++) {
            to[i] = address(uint160(0x5000 + i));
            amt[i] = 1 + (uint256(keccak256(abi.encode(seed, i))) % 1000 ether);
            total += amt[i];
        }
        vm.prank(dev);
        air.send(IERC20(address(tok)), to, amt, total);
        assertEq(tok.balanceOf(dev), 1_000_000 ether - total);
        assertEq(tok.balanceOf(address(air)), 0);
    }
}
