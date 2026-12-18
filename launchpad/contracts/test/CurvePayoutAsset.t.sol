// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {RewardsVault} from "../src/RewardsVault.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {V3DividendRouter} from "../src/v3/V3DividendRouter.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

// ═════════════════════════════════════════════════════════════════════════════════════════
//  CAN A BONDING-CURVE LAUNCH PAY ITS HOLDERS IN A CHOSEN PAYOUT ASSET?
//
//  Answered by RUNNING IT, on a fork of BNB Chain, through the LIVE pad at
//  0xD12334077e0f44EF4A467794AaC1cf38312E7e67 - not by reading the code and concluding it
//  looks like it should. The question has two halves and they have DIFFERENT answers, which
//  is exactly why a single "does it work" verdict would have been wrong:
//
//    BEFORE GRADUATION  yes, and the money comes from the SELL side. `Launchpad.sell` takes
//                       the creator tax in BASE (`sellTax`, line 874) and sends it to
//                       `_taxSink`, which is the vault. That lands on `distribute()`'s QUOTE
//                       side, where the holders' slice is accrued UNCONDITIONALLY and
//                       converted through the swapper into the creator's asset. The BUY side
//                       is taxed in TOKENS (line 846) and cannot be converted at all while
//                       the curve holds the whole supply, because the launch token has no
//                       venue yet.
//
//    AFTER GRADUATION   yes, but through the other half. The curve stops, so the quote side
//                       receives nothing ever again; the pair levies in-token on both legs,
//                       so everything now arrives on the TOKEN side, which pays holders only
//                       when `taxTokenToHolders` is on AND the swapper can route
//                       launchToken -> payout asset.
//
//  Two consequences a creator has to be told and neither is visible in the code's shape:
//
//   • `setRewardToken(asset, includeTokenTax = TRUE)` is not optional for a curve. With it
//     FALSE the launch pays dividends until it graduates and then silently stops, because
//     `distribute()` gates the token side on that flag and folds the whole holders' slice
//     into the creator. `test_a_curve_with_includeTokenTax_false_stops_paying_at_graduation`
//     stages precisely that.
//
//   • THE ADAPTER HAS TO BE THE V2 ONE. Post-graduation the conversion is
//     launchToken -> payout, and the launch token's only pool is against WBNB. The v2
//     adapter hops through WBNB and gets there. `V3DividendRouter`'s single hop on this
//     chain is USDT, so for a USDT payout the hop is skipped entirely (hop == tokenOut) and
//     the direct launchToken/USDT v3 pool does not exist - the conversion fails and the
//     round degrades to quote. That is the router's own documented degradation, and
//     `test_the_v3_adapter_cannot_convert_the_launch_token` measures it rather than
//     repeating it.
//
//  USDT is the payout asset here for a reason beyond being the honest default: the repo's
//  default profile pins `evm_version = "berlin"`, so a PUSH0-compiled token (every bStocks /
//  Ondo / xStocks equity) is an invalid opcode in this harness. USDT on BNB Chain predates
//  Shanghai and is real.
//
//  RUN (nothing here broadcasts; chain-guarded so a normal `forge test` skips it):
//    ~/.foundry/bin/anvil --fork-url https://bsc-mainnet.public.blastapi.io \
//        --fork-block-number <head-2000> --port 8652 --silent &
//    ~/.foundry/bin/forge test --match-contract CurvePayoutAsset --rpc-url http://127.0.0.1:8652 -vv
// ═════════════════════════════════════════════════════════════════════════════════════════

contract CurvePayoutAssetForkTest is Test {
    address constant PAD = 0xD12334077e0f44EF4A467794AaC1cf38312E7e67;
    address constant VAULT_FACTORY = 0x57eE13493991b1C83F89C84aB85A491ccCEDb451;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant USDT = 0x55d398326f99059fF775485246999027B3197955;
    address constant CAKE_V2_ROUTER = 0x10ED43C718714eb63d5aA57B78B54704E256024E;
    address constant UNI_QUOTER = 0x78D78E420Da98ad378D7799bE8f4AF69033EB077;
    address constant CAKE_QUOTER = 0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997;

    bool onBsc;
    Launchpad pad;
    address creator = address(0xC0FFEE01);
    address buyer = address(0xB0B);
    address other = address(0xA11CE);

    function setUp() public {
        onBsc = block.chainid == 56;
        if (!onBsc) return;
        pad = Launchpad(PAD);
    }

    // ── helpers ────────────────────────────────────────────────────────────────────────

    function _fundWbnb(address who, uint256 amount) internal {
        // WBNB is a plain wrapper: mint by depositing real value rather than by writing a
        // storage slot, so `totalSupply` and the contract's own BNB balance stay consistent
        // with every pool that prices against it.
        vm.deal(who, amount);
        vm.prank(who);
        (bool ok,) = WBNB.call{value: amount}(abi.encodeWithSignature("deposit()"));
        require(ok, "wbnb deposit");
    }

    function _launchCurve(uint16 holdersBps) internal returns (address token) {
        Launchpad.LaunchParams memory p;
        p.name = "Curve Payout";
        p.symbol = "CPAY";
        p.metadataURI = "";
        p.mode = Launchpad.Mode.CURVE;
        p.category = Launchpad.Category.UTILITY;
        p.taxBps = 500; // 5% creator tax, inside the UTILITY cap
        p.lpMode = Launchpad.LpMode.BURN;
        p.quote = address(0); // curve is hard-wired to the base
        p.lockDuration = 0;
        p.holdersBps = holdersBps;
        p.marketingBps = 0;
        p.marketing = address(0);
        vm.prank(creator);
        token = pad.launch(p);
    }

    function _buy(address who, uint256 baseIn, address token) internal returns (uint256 out) {
        _fundWbnb(who, baseIn);
        vm.startPrank(who);
        IERC20(WBNB).approve(PAD, baseIn);
        out = pad.buy(token, baseIn, 0, block.timestamp + 1);
        vm.stopPrank();
    }

    function _sell(address who, uint256 tokensIn, address token) internal returns (uint256 out) {
        vm.startPrank(who);
        IERC20(token).approve(PAD, tokensIn);
        out = pad.sell(token, tokensIn, 0, block.timestamp + 1);
        vm.stopPrank();
    }

    /// The adapter a creator would actually wire on this chain: PancakeSwap v2, hopping
    /// through WBNB. Deployed from the LIVE VaultFactory, which is the one call a creator has
    /// to make - the pad deliberately wires no swapper (`V2Launcher._wireVault`).
    function _v2Swapper() internal returns (address) {
        return VaultFactory(VAULT_FACTORY).createV2Swapper(CAKE_V2_ROUTER, WBNB);
    }

    // ══════════════════════════════════════════════════════════════════════════════════
    //  1. A CURVE LAUNCH DOES GET A VAULT, AND IT IS GATED ON THE SPLIT AND NOT THE MODE
    // ══════════════════════════════════════════════════════════════════════════════════
    function test_a_curve_launch_creates_a_rewards_vault() public {
        if (!onBsc) return;
        address token = _launchCurve(3000);
        address vault = pad.vaultOf(token);
        assertTrue(vault != address(0), "curve launch must create a vault");
        assertEq(address(RewardsVault(vault).quote()), WBNB, "vault quote is the pad base");
        assertEq(address(RewardsVault(vault).token()), token, "vault token is the launch token");

        // ...and a launch with no split gets none, which is what proves the gate is the split.
        address plain = _launchCurve(0);
        assertEq(pad.vaultOf(plain), address(0), "no split, no vault");
    }

    // ══════════════════════════════════════════════════════════════════════════════════
    //  2. BEFORE GRADUATION: A HOLDER CAN CLAIM IN THE CHOSEN ASSET, FUNDED BY SELL TAX
    // ══════════════════════════════════════════════════════════════════════════════════
    function test_before_graduation_a_holder_claims_in_the_chosen_asset() public {
        if (!onBsc) return;
        address token = _launchCurve(3000);
        RewardsVault vault = RewardsVault(pad.vaultOf(token));

        vm.startPrank(creator);
        vault.setRewardToken(USDT, true);
        vault.setSwapper(_v2Swapper(), 500);
        vm.stopPrank();
        assertEq(vault.rewardAsset(), USDT, "payout asset recorded");

        uint256 got = _buy(buyer, 1 ether, token);
        assertGt(got, 0, "buyer holds the launch token");
        assertGt(vault.sharesOf(buyer), 0, "buyer is a share holder");

        // The BUY tax arrives as the launch TOKEN and there is no venue for it yet.
        uint256 tokenTax = IERC20(token).balanceOf(address(vault));
        assertGt(tokenTax, 0, "buy tax lands in the vault, in tokens");
        assertEq(IERC20(WBNB).balanceOf(address(vault)), 0, "and no quote has arrived yet");

        // The SELL tax arrives as BASE. This is the money the pre-graduation dividend is
        // made of, and nothing else on the curve path sends this vault quote.
        _sell(buyer, got / 2, token);
        uint256 quoteIn = IERC20(WBNB).balanceOf(address(vault));
        assertGt(quoteIn, 0, "sell tax lands in the vault, in the quote asset");

        uint256 beforeR = vault.reservedReward();
        vault.distribute();
        uint256 accrued = vault.reservedReward() - beforeR;
        assertGt(accrued, 0, "the quote slice was converted into the payout asset");

        uint256 owed = vault.rewardWithdrawableOf(buyer);
        assertGt(owed, 0, "the holder is owed the payout asset");
        uint256 before = IERC20(USDT).balanceOf(buyer);
        vm.prank(buyer);
        vault.claimReward();
        uint256 paid = IERC20(USDT).balanceOf(buyer) - before;
        assertGt(paid, 0, "the holder was PAID in the payout asset, pre-graduation");
        console2.log("pre-graduation: quote tax in (wei)", quoteIn);
        console2.log("pre-graduation: USDT accrued to holders (wei)", accrued);
        console2.log("pre-graduation: USDT claimed by one holder (wei)", paid);
    }

    // ══════════════════════════════════════════════════════════════════════════════════
    //  3. THE BUY-SIDE TAX IS THE HALF THAT DOES NOT WORK BEFORE GRADUATION
    // ══════════════════════════════════════════════════════════════════════════════════
    /// The token slice cannot be converted while the curve holds the whole supply, so it
    /// degrades exactly as documented: `RewardSwapFailed`, and the slice folds to the creator
    /// rather than being lost. Measured, because "it should degrade" and "it degrades" are
    /// different claims.
    function test_before_graduation_the_token_side_cannot_be_converted() public {
        if (!onBsc) return;
        address token = _launchCurve(3000);
        RewardsVault vault = RewardsVault(pad.vaultOf(token));
        vm.startPrank(creator);
        vault.setRewardToken(USDT, true);
        vault.setSwapper(_v2Swapper(), 500);
        vm.stopPrank();

        _buy(buyer, 1 ether, token);
        uint256 tokenTax = IERC20(token).balanceOf(address(vault));
        assertGt(tokenTax, 0, "there is a token-denominated tax to convert");

        uint256 creatorBefore = IERC20(token).balanceOf(creator);
        vm.recordLogs();
        vault.distribute();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool failed;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == keccak256("RewardSwapFailed(address,uint256,address)")) failed = true;
        }
        assertTrue(failed, "the token-side conversion is reported as failed, not silently dropped");
        assertEq(
            IERC20(token).balanceOf(creator) - creatorBefore,
            tokenTax,
            "and the whole token slice folds back to the creator, exactly as before the feature existed"
        );
    }

    // ══════════════════════════════════════════════════════════════════════════════════
    //  4. AFTER GRADUATION: THE SAME CHOICE KEEPS PAYING, THROUGH THE OTHER SIDE
    // ══════════════════════════════════════════════════════════════════════════════════
    function test_after_graduation_the_chosen_asset_still_pays_holders() public {
        if (!onBsc) return;
        address token = _launchCurve(3000);
        RewardsVault vault = RewardsVault(pad.vaultOf(token));
        vm.startPrank(creator);
        vault.setRewardToken(USDT, true);
        vault.setSwapper(_v2Swapper(), 1000);
        vm.stopPrank();

        _buy(buyer, 1 ether, token);
        // Fill the curve. GRAD_BASE_TARGET is 8 WBNB on the live pad, and the pad refunds
        // whatever the last buy could not consume.
        _buy(other, 12 ether, token);
        assertTrue(_view(token).graduated, "the curve graduated onto its v2 venue");

        // `reflectTokenTax` DEFERS to a creator who already chose. The payout asset must
        // still be USDT, not the launch token.
        assertEq(vault.rewardAsset(), USDT, "graduation did not re-point the creator's asset");
        assertTrue(vault.taxTokenToHolders(), "the creator's own includeTokenTax survives");

        // Trade on the graduated pair so the in-token levy reaches the vault.
        address pair = _view(token).pool;
        assertTrue(pair != address(0), "graduated onto a pair");
        uint256 vaultTokBefore = IERC20(token).balanceOf(address(vault));
        _swapOnPair(other, pair, token, 1 ether);
        uint256 levied = IERC20(token).balanceOf(address(vault)) - vaultTokBefore;
        assertGt(levied, 0, "the pair's levy reaches the vault in-token");

        uint256 beforeR = vault.reservedReward();
        vault.distribute();
        assertGt(vault.reservedReward() - beforeR, 0, "the token slice was converted into the payout asset");

        uint256 before = IERC20(USDT).balanceOf(buyer);
        vm.prank(buyer);
        vault.claimReward();
        uint256 paid = IERC20(USDT).balanceOf(buyer) - before;
        assertGt(paid, 0, "a holder is PAID in the payout asset, post-graduation");
        console2.log("post-graduation: token levy (wei)", levied);
        console2.log("post-graduation: USDT claimed by one holder (wei)", paid);
    }

    // ══════════════════════════════════════════════════════════════════════════════════
    //  5. THE TRAP: includeTokenTax FALSE PAYS UNTIL GRADUATION AND THEN STOPS
    // ══════════════════════════════════════════════════════════════════════════════════
    function test_a_curve_with_includeTokenTax_false_stops_paying_at_graduation() public {
        if (!onBsc) return;
        address token = _launchCurve(3000);
        RewardsVault vault = RewardsVault(pad.vaultOf(token));
        vm.startPrank(creator);
        vault.setRewardToken(USDT, false); // <- the default the pad's own launcher passes
        vault.setSwapper(_v2Swapper(), 1000);
        vm.stopPrank();

        uint256 got = _buy(buyer, 1 ether, token);
        _sell(buyer, got / 2, token);
        vault.distribute();
        uint256 paidOnCurve = vault.reservedReward();
        assertGt(paidOnCurve, 0, "on the curve the QUOTE side pays regardless of the flag");

        _buy(other, 12 ether, token);
        address pair = _view(token).pool;
        _swapOnPair(other, pair, token, 1 ether);
        uint256 creatorBefore = IERC20(token).balanceOf(creator);
        uint256 pot = IERC20(token).balanceOf(address(vault));
        uint256 beforeR = vault.reservedReward();
        vault.distribute();
        assertEq(vault.reservedReward(), beforeR, "after graduation NOTHING more reaches holders");
        assertEq(IERC20(token).balanceOf(creator) - creatorBefore, pot, "the holders' slice became creator revenue");
    }

    // ══════════════════════════════════════════════════════════════════════════════════
    //  6. WHICH ADAPTER, AND WHY THE ANSWER IS NOT "THE NEWER ONE"
    // ══════════════════════════════════════════════════════════════════════════════════
    /// `V3DividendRouter` is the right adapter for the QUOTE side and cannot serve the TOKEN
    /// side at all, and after graduation the token side is the whole dividend. Its single hop
    /// on this chain is USDT, so for a USDT payout the hop is skipped (hop == tokenOut) and
    /// the only candidate left is a direct launchToken/USDT v3 pool, which does not exist and
    /// never will - the launch token's only pool is the graduation pair, against WBNB.
    ///
    /// This is the router's own documented degradation and nobody loses value; it is measured
    /// here because a creator picking the adapter needs the fact, not the reassurance.
    function test_the_v3_adapter_cannot_convert_the_launch_token() public {
        if (!onBsc) return;
        address token = _launchCurve(3000);
        RewardsVault vault = RewardsVault(pad.vaultOf(token));

        V3DividendRouter.VenueInit[] memory v = new V3DividendRouter.VenueInit[](2);
        v[0] = V3DividendRouter.VenueInit({quoter: UNI_QUOTER, tiers: _uniTiers()});
        v[1] = V3DividendRouter.VenueInit({quoter: CAKE_QUOTER, tiers: _cakeTiers()});
        V3DividendRouter r = new V3DividendRouter(PAD, v, USDT, 3_000_000, 1 days, 1000, WBNB, USDT, 1e16);

        vm.startPrank(creator);
        vault.setRewardToken(USDT, true);
        vault.setSwapper(address(r), 1000);
        vm.stopPrank();

        // The QUOTE side works: WBNB -> USDT is a real pool on both venues, and the curve's
        // sell tax arrives in WBNB.
        uint256 got = _buy(buyer, 1 ether, token);
        _sell(buyer, got / 2, token);
        vault.distribute();
        assertGt(vault.reservedReward(), 0, "the v3 adapter converts the QUOTE side fine");

        // The TOKEN side does not, and after graduation the token side is all there is.
        _buy(other, 12 ether, token);
        _swapOnPair(other, _view(token).pool, token, 1 ether);
        uint256 pot = IERC20(token).balanceOf(address(vault));
        assertGt(pot, 0, "there is an in-token levy to convert");
        uint256 creatorBefore = IERC20(token).balanceOf(creator);
        uint256 beforeR = vault.reservedReward();
        vm.recordLogs();
        vault.distribute();
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool failed;
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics[0] == keccak256("RewardSwapFailed(address,uint256,address)")) failed = true;
        }
        assertTrue(failed, "the launch-token conversion fails on the v3 adapter");
        assertEq(vault.reservedReward(), beforeR, "so nothing new reaches holders");
        assertEq(IERC20(token).balanceOf(creator) - creatorBefore, pot, "and the slice folds to the creator");
    }

    function _uniTiers() internal pure returns (uint24[] memory t) {
        t = new uint24[](4);
        (t[0], t[1], t[2], t[3]) = (uint24(100), 500, 3000, 10000);
    }

    function _cakeTiers() internal pure returns (uint24[] memory t) {
        t = new uint24[](4);
        (t[0], t[1], t[2], t[3]) = (uint24(100), 500, 2500, 10000);
    }

    // ── reads that keep the tests above honest ────────────────────────────────────────

    /// The pad's own launch record, read through its view struct.
    function _view(address token) internal view returns (Launchpad.LaunchView memory) {
        return pad.getLaunch(token);
    }

    /// A real swap on the graduated pair, driven directly so the levy lands the way a
    /// trader's would.
    function _swapOnPair(address who, address pair, address token, uint256 wbnbIn) internal {
        _fundWbnb(who, wbnbIn);
        vm.startPrank(who);
        IERC20(WBNB).transfer(pair, wbnbIn);
        (uint112 r0, uint112 r1,) = IPairMin(pair).getReserves();
        address t0 = IPairMin(pair).token0();
        (uint256 rIn, uint256 rOut) = t0 == WBNB ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
        uint256 amountIn = wbnbIn * 9975;
        uint256 out = (amountIn * rOut) / (rIn * 10000 + amountIn);
        (uint256 a0, uint256 a1) = t0 == WBNB ? (uint256(0), out) : (out, uint256(0));
        IPairMin(pair).swap(a0, a1, who, "");
        vm.stopPrank();
        token; // the levy is measured by the caller on the vault's balance
    }
}

interface IPairMin {
    function getReserves() external view returns (uint112, uint112, uint32);
    function token0() external view returns (address);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}
