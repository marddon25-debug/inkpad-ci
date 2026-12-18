// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {Launchpad} from "../src/Launchpad.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {WETH9} from "../src/WETH9.sol";
import {IUniswapV3Factory} from "../src/interfaces/IUniswapV3.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// A USDC-like quote with a blocklist: any transfer to or from a blocked address reverts.
contract BlocklistToken is ERC20 {
    mapping(address => bool) public blocked;

    constructor() ERC20("Blocky USD", "BUSD") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }

    function setBlocked(address a, bool v) external {
        blocked[a] = v;
    }

    function _update(address from, address to, uint256 v) internal override {
        require(!blocked[from] && !blocked[to], "Blocked address");
        super._update(from, to, v);
    }
}

/// @notice Arc audit F-1 class, on the paths outside the v4 hook (pad v3.2, 2026-10-16): a fee recipient that the
/// QUOTE token blocklists must never make a trade - or an LP-fee collection - revert. LaunchRouter's buy/sell fee
/// legs and TimelockLocker's fee split now escrow on a failed transfer; the escrow is claimable by its recipient
/// (and, in the locker, redirectable by the platform owner's takeover power). Each test below fails on the code
/// before the fix (every `safeTransfer` to a blocked recipient reverted the whole call).
contract BlocklistedFeeRecipientsTest is Test {
    Launchpad pad;
    LaunchRouter router;
    TimelockLocker locker;
    BlocklistToken usd;
    WETH9 weth;
    address feeRecipient = address(0xFEE);
    address creator = address(0xC0FFEE);
    address alice = address(0xA11CE);
    uint256 constant DL = type(uint256).max;

    function setUp() public {
        IUniswapV3Factory factory = IUniswapV3Factory(deployCode("UniswapV3Factory.sol:UniswapV3Factory"));
        weth = new WETH9();
        pad = new Launchpad(address(factory), address(weth), feeRecipient, 100, 0, 5000, address(new VaultFactory()), 0.4 ether);
        router = new LaunchRouter(address(factory), address(weth), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        locker = pad.locker();
        usd = new BlocklistToken();
        address[] memory q = new address[](1);
        q[0] = address(usd);
        uint256[] memory u = new uint256[](1);
        u[0] = 1e6;
        pad.setQuotes(q, true, u);
    }

    function _launch() internal returns (address token) {
        Launchpad.LaunchParams memory p;
        p.name = "Block";
        p.symbol = "BLK";
        p.mode = Launchpad.Mode.V3LP;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = 300;
        p.lpMode = Launchpad.LpMode.LOCK;
        p.quote = address(usd);
        vm.prank(creator);
        (token,) = pad.launchAt(p, 5000, 0, 0, 0, DL);
    }

    function _buy(address who, address token, uint256 amt) internal returns (uint256 got) {
        usd.mint(who, amt);
        vm.startPrank(who);
        usd.approve(address(router), type(uint256).max);
        IERC20(token).approve(address(router), type(uint256).max);
        got = router.buy(token, amt, 0, who, DL);
        vm.stopPrank();
    }

    function test_router_trades_never_revert_on_a_blocklisted_fee_recipient() public {
        address token = _launch();
        uint256 got = _buy(alice, token, 1_000e6);
        usd.setBlocked(feeRecipient, true);
        usd.setBlocked(creator, true); // the default tax treasury
        // a SELL through our router succeeds, the blocked cuts are booked
        vm.prank(alice);
        uint256 out = router.sell(token, got / 2, 0, alice, DL);
        assertGt(out, 0);
        uint256 pf = router.escrowedOf(feeRecipient, address(usd));
        uint256 cr = router.escrowedOf(creator, address(usd));
        assertGt(pf, 0, "platform cut neither paid nor escrowed");
        assertGt(cr, 0, "creator tax neither paid nor escrowed");
        // and so does a BUY (its platform fee is on the quote input)
        assertGt(_buy(alice, token, 100e6), 0, "buy reverted");
        assertGt(router.escrowedOf(feeRecipient, address(usd)), pf, "the buy's platform fee vanished");
        // the escrow is the recipient's alone, claimable once it can receive
        vm.expectRevert();
        router.claimEscrow(address(usd), creator);
        usd.setBlocked(creator, false);
        vm.prank(address(0xDEAD1));
        router.claimEscrow(address(usd), creator);
        assertEq(usd.balanceOf(creator), cr, "creator not paid its escrow in full");
        assertEq(router.escrowedOf(creator, address(usd)), 0);
        // the router holds exactly what it still owes
        assertEq(usd.balanceOf(address(router)), router.escrowedOf(feeRecipient, address(usd)), "router balance != escrow");
    }

    function test_lp_fee_collection_never_reverts_on_a_blocklisted_recipient() public {
        address token = _launch();
        uint256 got = _buy(alice, token, 5_000e6);
        vm.prank(alice);
        router.sell(token, got / 2, 0, alice, DL); // LP fees in BOTH assets
        usd.setBlocked(creator, true);
        usd.setBlocked(feeRecipient, true); // = the locker's protocolFeeRecipient
        locker.collectFees(token); // must not revert
        uint256 c = locker.escrowedOf(creator, address(usd));
        uint256 pr = locker.escrowedOf(feeRecipient, address(usd));
        assertGt(c, 0, "creator LP fees not escrowed");
        assertGt(pr, 0, "protocol LP fees not escrowed");
        // takeover: the platform owner moves the blocked creator's escrow to a new receiver...
        locker.redirectEscrow(address(usd), creator, address(0xBEEF));
        assertEq(usd.balanceOf(address(0xBEEF)), c);
        // ...but never the protocol's own entry, and nobody else can redirect
        vm.expectRevert(bytes("locker: redirect"));
        locker.redirectEscrow(address(usd), feeRecipient, address(0xBEEF));
        vm.prank(alice);
        vm.expectRevert();
        locker.redirectEscrow(address(usd), creator, alice);
        // the protocol's escrow pays out once unblocked
        usd.setBlocked(feeRecipient, false);
        uint256 b0 = usd.balanceOf(feeRecipient);
        locker.claimEscrow(address(usd), feeRecipient);
        assertEq(usd.balanceOf(feeRecipient) - b0, pr);
    }
}
