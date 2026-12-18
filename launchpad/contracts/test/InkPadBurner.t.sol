// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {PadBurner, PadBurnerFactory, IBurnPad} from "../src/inkpad/PadBurner.sol";

// PadBurner against small stand-ins for the pad, the vault and the venue: the split maths, who may run it, the daily
// limit, and the address a creator can name before the launch. The real pad, vault and v4 pool are exercised on the
// Ink fork (script/InkPadBurn.s.sol).

contract Tok is ERC20 {
    constructor(string memory n) ERC20(n, n) {}
    function mint(address to, uint256 v) external { _mint(to, v); }
}

contract MVault {
    address public creator;
    address public marketing;
    bool public failDistribute;
    Tok public quote;
    uint256 public owed; // pair coin paid to `marketing` by the next distribute()
    constructor(address c, Tok q) { creator = c; quote = q; }
    function setMarketing(address m) external { marketing = m; }
    function setCreator(address c) external { creator = c; }
    function setOwed(uint256 v) external { owed = v; }
    function setFail(bool f) external { failDistribute = f; }
    function distribute() external {
        require(!failDistribute, "vault: stuck");
        if (owed > 0) { quote.mint(marketing, owed); owed = 0; }
    }
}

/// 1 pair coin buys `rate` tokens; `absorb` caps how much input one buy takes (the rest is not pulled).
contract MVenue {
    Tok public tokenT;
    Tok public quoteT;
    uint128 public liq;
    uint256 public rate = 1000;
    uint256 public absorb = type(uint256).max;
    constructor(Tok t, Tok q) { tokenT = t; quoteT = q; }
    function setLiq(uint128 l) external { liq = l; }
    function setAbsorb(uint256 a) external { absorb = a; }
    function quoteOf(address) external view returns (address) { return address(quoteT); }
    function positionOf(address) external view returns (int24, int24, uint128, uint64, bool) { return (0, 0, liq, 0, false); }
    function buy(address, uint256 amountIn, uint256 minOut, address to, uint256) external returns (uint256 out) {
        uint256 used = amountIn > absorb ? absorb : amountIn;
        quoteT.transferFrom(msg.sender, address(this), used);
        out = used * rate;
        require(out >= minOut, "venue: slippage");
        tokenT.mint(to, out);
    }
}

contract MPad {
    address public admin;
    address public router;
    mapping(address => address) public vaultOf;
    Tok public quoteT;
    constructor(address a, Tok q) { admin = a; quoteT = q; }
    function setRouter(address r) external { router = r; }
    function setVault(address t, address v) external { vaultOf[t] = v; }
    function quoteOf(address) external view returns (address) { return address(quoteT); }
    bool public closed; // the curve refuses buys (opening limit, or already full)
    function setClosed(bool c) external { closed = c; }
    function buy(address token, uint256 amountIn, uint256 minOut, uint256) external returns (uint256 out) {
        require(!closed, "pad: closed");
        quoteT.transferFrom(msg.sender, address(this), amountIn);
        out = amountIn * 500; // the curve's own price
        require(out >= minOut, "pad: slippage");
        Tok(token).mint(msg.sender, out);
    }
}

/// A venue that takes the whole allowance and delivers `give` tokens, whatever floor it was asked for.
contract EvilVenue {
    Tok public tokenT;
    Tok public quoteT;
    uint256 public give;
    constructor(Tok t, Tok q) { tokenT = t; quoteT = q; }
    function setGive(uint256 g) external { give = g; }
    function quoteOf(address) external view returns (address) { return address(quoteT); }
    function positionOf(address) external pure returns (int24, int24, uint128, uint64, bool) { return (0, 0, 1, 0, false); }
    function buy(address t, uint256 amountIn, uint256, address to, uint256) external returns (uint256) {
        quoteT.transferFrom(msg.sender, address(this), amountIn);
        if (give > 0) Tok(t).mint(to, give);
        return type(uint256).max; // lies about what it delivered
    }
}

contract InkPadBurnerTest is Test {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address admin = address(0xAD);
    address creator = address(0xC1);
    address mkt = address(0xAA);
    address keeper = address(0xBEE);
    address stranger = address(0x57);
    Tok token;
    Tok quote;
    MVault vault;
    MVenue venue;
    MPad pad;
    PadBurnerFactory factory;
    bytes32 constant SALT = bytes32(uint256(7));

    function setUp() public {
        token = new Tok("T");
        quote = new Tok("Q");
        vault = new MVault(creator, quote);
        venue = new MVenue(token, quote);
        pad = new MPad(admin, quote);
        pad.setRouter(address(venue));
        pad.setVault(address(token), address(vault));
        factory = new PadBurnerFactory(IBurnPad(address(pad)));
        vm.prank(admin);
        factory.setKeeper(keeper);
        vm.warp(1_800_000_000);
    }

    function _create(uint16 burnBps, bool autoOn) internal returns (PadBurner b) {
        vault.setMarketing(factory.predict(creator, SALT));
        vm.prank(creator);
        b = PadBurner(factory.create(address(token), SALT, mkt, burnBps, autoOn));
    }

    function test_address_is_known_before_the_token_and_settings() public {
        address predicted = factory.predict(creator, SALT);
        // tax that arrives before the burner exists waits at the address
        quote.mint(predicted, 1 ether);
        PadBurner b = _create(4000, true);
        assertEq(address(b), predicted, "create lands on the predicted address");
        assertEq(factory.burnerOf(address(token)), predicted);
        assertEq(quote.balanceOf(predicted), 1 ether);
        assertEq(b.token(), address(token));
        assertEq(address(b.vault()), address(vault));
        assertEq(b.marketingWallet(), mkt);
        assertEq(b.burnBps(), 4000);
        assertTrue(b.auto_());
        // nothing is left behind in the factory for the next deployment to read
        (, address t, address m, uint16 bps, bool a) = factory.pending();
        assertTrue(t == address(0) && m == address(0) && bps == 0 && !a);
        // another creator, or another salt, is another address
        assertTrue(factory.predict(stranger, SALT) != predicted);
        assertTrue(factory.predict(creator, bytes32(uint256(8))) != predicted);
    }

    function test_only_the_creator_of_a_launch_that_pays_the_address_can_create() public {
        vault.setMarketing(factory.predict(creator, SALT));
        vm.prank(stranger);
        vm.expectRevert(PadBurnerFactory.NotCreator.selector);
        factory.create(address(token), SALT, mkt, 5000, false);
        // the creator, but the vault pays somewhere else
        vault.setMarketing(mkt);
        vm.prank(creator);
        vm.expectRevert(PadBurnerFactory.NotMarketing.selector);
        factory.create(address(token), SALT, mkt, 5000, false);
        // a token the pad gave no vault
        vm.prank(creator);
        vm.expectRevert(PadBurnerFactory.NoVault.selector);
        factory.create(address(0xDEAD1), SALT, mkt, 5000, false);
        // the same burner cannot be created twice
        vault.setMarketing(factory.predict(creator, SALT));
        vm.startPrank(creator);
        factory.create(address(token), SALT, mkt, 5000, false);
        vm.expectRevert();
        factory.create(address(token), SALT, mkt, 5000, false);
        vm.stopPrank();
    }

    function test_run_on_the_pool_burns_its_share_and_pays_marketing_the_rest() public {
        PadBurner b = _create(4000, false);
        venue.setLiq(1);
        quote.mint(address(b), 10 ether);
        token.mint(address(b), 1000 ether);
        vault.setOwed(10 ether); // distribute() brings 10 more in: 20 in all
        vm.prank(creator);
        (uint256 burned, uint256 spent) = b.run(8 ether * 1000);
        // 40% of 20 = 8 pair coin buys 8000 tokens to the burn address; 40% of 1000 tokens burned directly
        assertEq(spent, 8 ether);
        assertEq(burned, 8000 ether + 400 ether);
        assertEq(token.balanceOf(DEAD), 8400 ether);
        assertEq(quote.balanceOf(mkt), 12 ether);
        assertEq(token.balanceOf(mkt), 600 ether);
        assertEq(quote.balanceOf(address(b)), 0);
        assertEq(token.balanceOf(address(b)), 0);
        assertEq(b.burnedTotal(), 8400 ether);
        assertEq(b.quoteSpentTotal(), 8 ether);
        assertEq(quote.allowance(address(b), address(venue)), 0, "no allowance left on the venue");
    }

    function test_run_on_the_curve_buys_from_the_pad_and_burns() public {
        PadBurner b = _create(10000, false); // burn everything: no marketing wallet needed
        quote.mint(address(b), 2 ether);
        token.mint(address(b), 50 ether);
        vm.prank(creator);
        (uint256 burned, uint256 spent) = b.run(1);
        assertEq(spent, 2 ether);
        assertEq(burned, 1000 ether + 50 ether);
        assertEq(token.balanceOf(DEAD), 1050 ether);
        assertEq(token.balanceOf(address(b)), 0);
        assertEq(quote.allowance(address(b), address(pad)), 0);
    }

    function _createOther(uint16 burnBps) internal returns (PadBurner b) {
        Tok t2 = new Tok("T2");
        MVault v2 = new MVault(creator, quote);
        pad.setVault(address(t2), address(v2));
        bytes32 salt2 = bytes32(uint256(8));
        v2.setMarketing(factory.predict(creator, salt2));
        vm.prank(creator);
        b = PadBurner(factory.create(address(t2), salt2, mkt, burnBps, false));
    }

    function test_input_the_pool_does_not_take_stays_for_the_next_run() public {
        PadBurner b = _create(5000, false);
        venue.setLiq(1);
        venue.setAbsorb(1 ether);
        quote.mint(address(b), 10 ether);
        vm.prank(creator);
        (, uint256 spent) = b.run(1);
        assertEq(spent, 1 ether, "only what the pool took counts as spent");
        assertEq(quote.balanceOf(mkt), 5 ether, "marketing's half was fixed before the buyback");
        assertEq(quote.balanceOf(address(b)), 4 ether, "the unspent burn part waits here, it does not leak to marketing");
    }

    /// Review B1: the unspent burn share must not be split again by the next run.
    function test_a_refunded_burn_share_is_never_split_again() public {
        PadBurner b = _create(5000, false);
        venue.setLiq(1);
        venue.setAbsorb(1 ether);
        quote.mint(address(b), 10 ether);
        vm.startPrank(creator);
        b.run(1);
        assertEq(b.burnCarry(), 4 ether);
        b.run(1); // nothing new arrived: the 4 carried are all burn share
        assertEq(quote.balanceOf(mkt), 5 ether, "marketing got its half once, nothing more");
        assertEq(b.burnCarry(), 3 ether);
        venue.setAbsorb(type(uint256).max);
        quote.mint(address(b), 2 ether); // 2 new: 1 to marketing, 1 + the 3 carried to the buyback
        (, uint256 spent) = b.run(1);
        vm.stopPrank();
        assertEq(spent, 4 ether);
        assertEq(quote.balanceOf(mkt), 6 ether);
        assertEq(quote.balanceOf(address(b)), 0);
        assertEq(b.burnCarry(), 0);
        assertEq(b.quoteSpentTotal(), 6 ether, "half of the 12 that arrived was spent on buybacks");
    }

    /// Review B4: a buyback the pool refuses does not hold the marketing payout back.
    function test_a_failed_buyback_still_pays_marketing_and_keeps_the_burn_share() public {
        PadBurner b = _create(5000, false);
        venue.setLiq(1);
        quote.mint(address(b), 2 ether);
        vm.prank(creator);
        (uint256 burned, uint256 spent) = b.run(1 ether * 1000 + 1); // floor above what the pool gives
        assertEq(burned, 0);
        assertEq(spent, 0);
        assertEq(quote.balanceOf(mkt), 1 ether);
        assertEq(b.burnCarry(), 1 ether);
        assertEq(quote.allowance(address(b), address(venue)), 0);
        // on the curve, with the pad refusing buys
        PadBurner c = _createOther(5000);
        venue.setLiq(0); // no pool yet: the buyback goes to the curve
        pad.setClosed(true);
        quote.mint(address(c), 2 ether);
        vm.prank(creator);
        c.run(1);
        assertEq(quote.balanceOf(mkt), 2 ether);
        assertEq(c.burnCarry(), 1 ether);
        pad.setClosed(false);
        vm.prank(creator);
        (burned, spent) = c.run(1);
        assertEq(spent, 1 ether);
        assertEq(burned, 500 ether);
        assertEq(c.burnCarry(), 0);
    }

    /// Review B2: the pool and pair coin are fixed at creation, and the burner checks the outcome itself.
    function test_a_changed_or_dishonest_pool_cannot_take_the_burn_share() public {
        PadBurner b = _create(5000, false);
        venue.setLiq(1);
        EvilVenue evil = new EvilVenue(token, quote);
        pad.setRouter(address(evil)); // the pad admin swaps the router after the burner exists
        assertEq(address(b.venue()), address(venue), "the burner keeps the pool it was created with");
        quote.mint(address(b), 2 ether);
        vm.prank(creator);
        (, uint256 spent) = b.run(1);
        assertEq(spent, 1 ether);
        assertEq(quote.balanceOf(address(evil)), 0);
        // a burner created while the dishonest contract IS the router: taking pair coin without delivering reverts
        PadBurner c = _createOther(5000);
        assertEq(address(c.venue()), address(evil));
        quote.mint(address(c), 2 ether);
        vm.startPrank(creator);
        vm.expectRevert(PadBurner.Slippage.selector);
        c.run(0); // nothing delivered
        evil.setGive(999);
        vm.expectRevert(PadBurner.Slippage.selector);
        c.run(1000); // less than the floor, whatever the pool claims
        c.run(999);
        vm.stopPrank();
        assertEq(c.burnedTotal(), 999);
    }

    /// Review B3: the keeper and the pad admin cannot run a buyback without a floor.
    function test_keeper_needs_a_floor_when_there_is_pair_coin_to_spend() public {
        PadBurner b = _create(5000, true);
        venue.setLiq(1);
        quote.mint(address(b), 2 ether);
        uint256 t0 = block.timestamp;
        vm.warp(t0 + 1 days);
        vm.prank(keeper);
        vm.expectRevert(PadBurner.NoFloor.selector);
        b.run(0);
        vm.prank(admin);
        vm.expectRevert(PadBurner.NoFloor.selector);
        b.run(0);
        vm.prank(keeper);
        (uint256 burned,) = b.run(1000 ether);
        assertEq(burned, 1000 ether);
    }

    /// Review B5: other assets can be recovered by the creator; the launch token and pair coin cannot.
    function test_sweep_reaches_other_assets_only() public {
        PadBurner b = _create(5000, false);
        Tok other = new Tok("O");
        other.mint(address(b), 5 ether);
        quote.mint(address(b), 1 ether);
        token.mint(address(b), 1 ether);
        vm.prank(stranger);
        vm.expectRevert(PadBurner.NotCreator.selector);
        b.sweep(address(other), stranger);
        vm.startPrank(creator);
        vm.expectRevert(PadBurner.NotSweepable.selector);
        b.sweep(address(token), creator);
        vm.expectRevert(PadBurner.NotSweepable.selector);
        b.sweep(address(quote), creator);
        vm.expectRevert(PadBurner.NotSweepable.selector);
        b.sweep(address(other), address(0));
        b.sweep(address(other), creator);
        vm.stopPrank();
        assertEq(other.balanceOf(creator), 5 ether);
        assertEq(quote.balanceOf(address(b)), 1 ether);
    }

    /// Review B6: the split is the creator's, including over a carried burn share.
    function test_burn_share_zero_sends_the_carry_to_marketing() public {
        PadBurner b = _create(5000, false);
        venue.setLiq(1);
        venue.setAbsorb(0);
        quote.mint(address(b), 2 ether);
        vm.startPrank(creator);
        b.run(0);
        assertEq(b.burnCarry(), 1 ether);
        b.configure(mkt, 0, false);
        b.run(0);
        vm.stopPrank();
        assertEq(quote.balanceOf(mkt), 2 ether);
        assertEq(b.burnCarry(), 0);
    }

    function test_who_may_run_and_how_often() public {
        PadBurner b = _create(5000, false);
        // absolute times: with the IR pipeline `block.timestamp + 1 days` is read once and reused, so a second
        // relative warp would not move the clock
        uint256 t0 = block.timestamp;
        venue.setLiq(1);
        // auto is off: only the creator
        for (uint256 i; i < 3; i++) {
            vm.prank([keeper, admin, stranger][i]);
            vm.expectRevert(PadBurner.NotAllowed.selector);
            b.run(0);
        }
        vm.prank(creator);
        b.run(0); // the creator, any time, twice in a row
        vm.prank(creator);
        b.run(0);
        // auto on: the keeper and the pad admin, once a day; never a stranger
        vm.prank(creator);
        b.configure(mkt, 5000, true);
        vm.prank(stranger);
        vm.expectRevert(PadBurner.NotAllowed.selector);
        b.run(0);
        vm.prank(keeper);
        vm.expectRevert(PadBurner.TooSoon.selector); // the creator ran it just now
        b.run(0);
        vm.warp(t0 + 1 days);
        vm.prank(keeper);
        b.run(0);
        vm.prank(admin);
        vm.expectRevert(PadBurner.TooSoon.selector);
        b.run(0);
        vm.warp(t0 + 2 days);
        vm.prank(admin);
        b.run(0);
    }

    function test_config_is_the_creators_and_follows_a_creator_handover() public {
        PadBurner b = _create(5000, false);
        vm.prank(stranger);
        vm.expectRevert(PadBurner.NotCreator.selector);
        b.configure(stranger, 0, false);
        vm.startPrank(creator);
        vm.expectRevert(PadBurner.BadConfig.selector);
        b.configure(mkt, 10001, false);
        vm.expectRevert(PadBurner.BadConfig.selector);
        b.configure(address(0), 5000, false); // a part that is not burned needs a wallet
        vm.expectRevert(PadBurner.BadConfig.selector);
        b.configure(DEAD, 5000, false);
        vm.expectRevert(PadBurner.BadConfig.selector);
        b.configure(address(b), 5000, false);
        b.configure(address(0), 10000, false); // burn everything: no wallet needed
        vm.stopPrank();
        vault.setCreator(stranger);
        vm.prank(creator);
        vm.expectRevert(PadBurner.NotCreator.selector);
        b.configure(mkt, 1, false);
        vm.prank(stranger);
        b.configure(stranger, 1, false);
        assertEq(b.marketingWallet(), stranger);
    }

    function test_a_stuck_vault_does_not_block_the_burn() public {
        PadBurner b = _create(10000, false);
        venue.setLiq(1);
        vault.setFail(true);
        quote.mint(address(b), 1 ether);
        vm.prank(creator);
        (uint256 burned,) = b.run(1);
        assertEq(burned, 1000 ether);
    }

    function test_only_the_pad_admin_sets_the_keeper() public {
        vm.prank(stranger);
        vm.expectRevert(PadBurnerFactory.NotAdmin.selector);
        factory.setKeeper(stranger);
        vm.prank(admin);
        factory.setKeeper(stranger);
        assertEq(factory.keeper(), stranger);
    }

    function testFuzz_split_never_loses_or_invents_value(uint96 q, uint96 t, uint16 bps) public {
        bps = uint16(bound(bps, 0, 10000));
        PadBurner b = _create(bps, false);
        venue.setLiq(1);
        quote.mint(address(b), q);
        token.mint(address(b), t);
        vm.prank(creator);
        (uint256 burned, uint256 spent) = b.run(0);
        uint256 qBurn = (uint256(q) * bps) / 10000;
        uint256 tBurn = (uint256(t) * bps) / 10000;
        assertEq(spent, qBurn);
        assertEq(burned, qBurn * 1000 + tBurn);
        assertEq(quote.balanceOf(mkt), uint256(q) - qBurn);
        assertEq(token.balanceOf(mkt), uint256(t) - tBurn);
        assertEq(quote.balanceOf(address(b)) + token.balanceOf(address(b)), 0);
    }
}
