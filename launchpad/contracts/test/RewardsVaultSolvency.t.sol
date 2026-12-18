// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {MockERC20} from "../src/mocks/MockERC20.sol";

/// Holder rewards on ElysPad launches (2026-11-05) are the pad's existing RewardsVault, fed by the creator tax. This
/// suite pins the property holders rely on: the vault never promises more than it was paid. A handler moves the launch
/// token between holders (reporting each balance as the token does), pays creator tax into the vault, distributes and
/// lets holders claim, in any order; the invariants then hold after every call.
contract VaultHandler is Test {
    RewardsVault public vault;
    MockERC20 public token;
    MockERC20 public quote;
    address[] public holders;
    uint256 public deposited; // all quote paid into the vault
    uint256 public claimed; // all quote holders took out
    uint16 public constant HOLDERS_BPS = 5000;

    constructor(RewardsVault v, MockERC20 t, MockERC20 q, address[] memory h) {
        vault = v; token = t; quote = q; holders = h;
    }

    function _report(address a) internal {
        uint256 bal = token.balanceOf(a); // read first: vm.prank applies to the NEXT call
        vm.prank(address(token));
        vault.setBalance(a, bal);
    }

    function move(uint256 fromSeed, uint256 toSeed, uint256 amount) external {
        address from = holders[fromSeed % holders.length];
        address to = holders[toSeed % holders.length];
        amount = bound(amount, 0, token.balanceOf(from));
        vm.prank(from);
        token.transfer(to, amount);
        _report(from);
        _report(to);
    }

    function payTax(uint256 amount) external {
        amount = bound(amount, 0, 1_000 ether);
        quote.mint(address(vault), amount);
        deposited += amount;
    }

    function distribute() external {
        vault.distribute();
    }

    function claim(uint256 seed) external {
        address h = holders[seed % holders.length];
        uint256 before = quote.balanceOf(h);
        vm.prank(h);
        vault.claim();
        claimed += quote.balanceOf(h) - before;
    }

    function claimFor(uint256 seed) external {
        address h = holders[seed % holders.length];
        uint256 before = quote.balanceOf(h);
        vault.claimFor(h); // anyone may; the holder is paid, never the caller
        claimed += quote.balanceOf(h) - before;
    }

    function holderCount() external view returns (uint256) { return holders.length; }
}

contract RewardsVaultSolvencyTest is Test {
    VaultHandler handler;
    RewardsVault vault;
    MockERC20 token;
    MockERC20 quote;
    address creator = address(0xC0FFEE);
    address[] holders;

    function setUp() public {
        token = new MockERC20("Launch", "LNCH", 18, 0);
        quote = new MockERC20("Wrapped HYPE", "WHYPE", 18, 0);
        vault = new RewardsVault(address(token), address(quote), address(this), address(this), creator, address(0), 5000, 0);
        for (uint256 i = 0; i < 8; i++) {
            address h = address(uint160(0x1000 + i));
            holders.push(h);
            token.mint(h, 10_000_000 ether);
            vm.prank(address(token));
            vault.setBalance(h, 10_000_000 ether);
        }
        handler = new VaultHandler(vault, token, quote, holders);
        targetContract(address(handler));
    }

    /// The handler's transfers really move shares (else the invariants above would test a frozen ledger).
    function test_handlerMovesShares() public {
        handler.payTax(100 ether);
        handler.distribute();
        handler.move(0, 1, 5_000_000 ether);
        handler.payTax(100 ether);
        handler.distribute();
        assertGt(vault.withdrawableOf(holders[1]), vault.withdrawableOf(holders[0]));
        handler.claim(1);
        assertEq(vault.withdrawableOf(holders[1]), 0);
    }

    /// What holders can still claim never exceeds what the vault has reserved for them.
    function invariant_claimableWithinReserve() public view {
        uint256 sum;
        for (uint256 i = 0; i < holders.length; i++) sum += vault.withdrawableOf(holders[i]);
        assertLe(sum, vault.reservedQuote(), "promised more than reserved");
    }

    /// The reserve is always backed by quote the vault actually holds.
    function invariant_reserveBacked() public view {
        assertLe(vault.reservedQuote(), quote.balanceOf(address(vault)), "reserve not backed");
    }

    /// Holders never take out more than their share of what was paid in (the rest is the creator's).
    function invariant_claimsWithinHoldersShare() public view {
        assertLe(handler.claimed(), (handler.deposited() * handler.HOLDERS_BPS()) / 10_000 + handler.holderCount(), "holders took more than their share");
    }

    /// Everything paid in is accounted for: claimed + reserved + creator's + still undistributed.
    function invariant_noValueCreated() public view {
        assertLe(handler.claimed() + vault.reservedQuote(), handler.deposited(), "value out of thin air");
    }
}
