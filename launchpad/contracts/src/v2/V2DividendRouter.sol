// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IUniswapV2Pair} from "./interfaces/IUniswapV2.sol";

/// @dev The three reads this router needs from the launch record, and nothing else.
/// Declared locally rather than importing `V2Launcher.sol`: an import would pull
/// `V2LaunchToken`'s creation code and `V2LpLocker` into this compilation unit for two
/// getters. The same escape hatch `RewardsVault` uses for the v4 PoolManager.
interface IV2LauncherMin {
    function factory() external view returns (address);
    function pairOf(address token) external view returns (address);
}

/// @dev The launch token's own immutable config. `pair` is the second half of the venue
/// proof; `distributor` and `quoteSkimBps` are the skim.
interface IV2LaunchTokenMin {
    function pair() external view returns (address);
    function distributor() external view returns (address);
    function quoteSkimBps() external view returns (uint16);
}

/// @dev `RewardsVault.fundHolders` - pull-based, credits the MEASURED receipt, and runs no
/// creator/marketing split: every wei handed over lands on holders.
interface IRewardsVaultFund {
    function fundHolders(uint256 quoteAmount) external returns (uint256 credited);
}

/// @dev The venue's own periphery, asked for two things: which factory it belongs to, and
/// what its own pricing says. NOTHING here moves value through it. `getAmountOut` is on
/// `IUniswapV2Router01`, so every fork of the periphery ships it - and ships it with ITS OWN
/// fee baked in, which is exactly why it is asked rather than copied. PancakeSwap charges
/// 0.25% where Uniswap v2 charges 0.30%, and a router that hardcodes 997/1000 asks a Pancake
/// pair for less than it was willing to give and leaves the difference behind, silently, on
/// every trade. `UniV2RewardSwapper` documents the measured size of that mistake.
interface IV2PricerMin {
    function factory() external view returns (address);
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut)
        external
        view
        returns (uint256 amountOut);
}

/// @title V2DividendRouter
/// @notice The trade path that funds holder dividends WITHOUT EVER SELLING THE LAUNCH TOKEN.
///
/// ── THE PROBLEM THIS EXISTS TO SOLVE ────────────────────────────────────────────────
/// On the v2 venue the creator levy arrives as the TOKEN, because that is the only currency
/// a fee-on-transfer hook can take. So paying holders in anything else - a stablecoin, the
/// pairing asset, a bluechip - means `RewardsVault._swapToReward` selling the launch token to
/// fund it. That is real sell pressure on the creator's own chart, on every distribution, for
/// the life of the token, and it is the single most common reason a creator turns dividends
/// off. The dividend is supposed to be a reason to hold; funded that way it is a reason to
/// leave.
///
/// ── THE MECHANISM ───────────────────────────────────────────────────────────────────
/// A buy arrives here as QUOTE. This router takes `quoteSkimBps` of that quote BEFORE the
/// swap and hands it to `RewardsVault.fundHolders`, which either accrues it as a quote
/// dividend or converts quote -> the creator's chosen reward asset. Either way the launch
/// token is never on the sell side of anything: the skim never reaches the pair, so it does
/// not move the price, and the remainder buys exactly as it would have.
///
/// 100% of the skim goes to holders. It does NOT run the vault's creator/marketing split, on
/// purpose - `holdersBps` is a knob the creator can turn down after launch, and a dividend
/// lever that the creator can quietly redirect is not a lever holders can price. The skim
/// rate itself is an immutable on the token, set at launch, with no setter anywhere.
///
/// ── THE TRADEOFF, STATED PLAINLY ────────────────────────────────────────────────────
/// A BUY ROUTED STRAIGHT THROUGH PANCAKESWAP PAYS NO SKIM. Only something in the path can
/// take a cut denominated in quote, and on a raw `pair.swap` the only thing in the path is
/// the pair. There is no version of this that an aggregator cannot route around, and any
/// claim otherwise would be a lie a creator would repeat to their holders.
///
/// That is precisely why the token-level tax in `V2LaunchToken` is a SEPARATE lever and is
/// not being replaced. The two are opposites and a creator should run whichever they mean:
///
///   TOKEN TAX (`taxBps`)          QUOTE SKIM (`quoteSkimBps`)
///   unavoidable on every route    avoidable by routing around this contract
///   levied in the launch token    levied in quote
///   funding a non-token dividend  never sells the token, at any size
///     means selling the token
///   costs the chart               costs the buyer, not the chart
///
/// Both are reported side by side by `V2LaunchToken.feeConfig()` so a UI can show which is
/// which rather than presenting one number and hoping.
///
/// ── WHAT THIS ROUTER DELIBERATELY DOES NOT DO ───────────────────────────────────────
/// It does not skim SELLS. The brief for the skim is the incoming quote on a buy; on a sell
/// the quote is outgoing, and taking a cut of somebody's exit is a different product
/// decision that this contract will not make on a creator's behalf. `sell` exists so the
/// router is usable end to end and so a seller gets a deadline and a real slippage bound -
/// and it proves the token-level sell tax still bites when the trade comes through us.
///
/// It also holds nothing between transactions and has no sweep, exactly like `LaunchRouter`.
/// Every balance it touches is measured in the same call and sent onward in the same call.
contract V2DividendRouter is ReentrancyGuard {
    using SafeERC20 for IERC20;

    /// @notice The pad whose launches this router will trade. Immutable: the venue proof
    /// below is only worth anything if the thing making it cannot be repointed.
    IV2LauncherMin public immutable launcher;
    /// @notice The venue's periphery. Read-only to this contract - see `IV2PricerMin`.
    IV2PricerMin public immutable pricer;

    error Expired();
    error UnknownLaunch();
    error Slippage();
    error BadVenue();
    error ZeroAmount();
    error BadRecipient();

    /// @param quoteIn what this router actually RECEIVED, measured on its own balance, which
    /// for a fee-on-transfer quote is less than the caller asked to spend. An indexer adding
    /// these up is adding up money that really moved.
    /// @param skimmed the quote that went to holders. Zero when the launch configured no skim
    /// or has no vault, which is a valid launch and not an error.
    event SkimmedBuy(
        address indexed token,
        address indexed buyer,
        address indexed to,
        uint256 quoteIn,
        uint256 skimmed,
        uint256 tokensOut
    );
    event Sold(address indexed token, address indexed seller, address indexed to, uint256 tokensIn, uint256 quoteOut);

    constructor(address launcher_, address pricer_) {
        if (launcher_ == address(0) || pricer_ == address(0)) revert BadVenue();
        // The pricer must belong to the SAME AMM deployment the launcher builds pairs on.
        // Without this, a router pointed at Uniswap's periphery while the pad launches on
        // PancakeSwap would price every trade with the wrong fee and ask each pair for an
        // output its own K check silently declines to be generous about.
        if (IV2PricerMin(pricer_).factory() != IV2LauncherMin(launcher_).factory()) revert BadVenue();
        // Probe the pricing ONCE, here, where a periphery that does not answer costs nothing
        // but a failed deployment. 1e18 into a 1e24/1e24 pool: any fee at all puts the answer
        // strictly under 1e18, and a non-zero answer is real pool math rather than a stub.
        // Leaving it unprobed pushes the discovery to the first live trade, where it reverts
        // on a user.
        uint256 probe = IV2PricerMin(pricer_).getAmountOut(1e18, 1e24, 1e24);
        if (probe == 0 || probe >= 1e18) revert BadVenue();
        launcher = IV2LauncherMin(launcher_);
        pricer = IV2PricerMin(pricer_);
    }

    // =====================================================================
    //                              TRADING
    // =====================================================================

    /// @notice Buy `token` with `quoteIn` of its pairing asset (pre-approved to this router).
    /// The dividend skim comes off `quoteIn` before any of it reaches the pair.
    /// @param minTokensOut checked against what `to` ACTUALLY receives - net of the skim, net
    /// of the pool's own fee and net of the token's buy tax. Not the pool's pre-tax quote,
    /// which is the number that makes a slippage bound a decoration.
    function buy(address token, uint256 quoteIn, uint256 minTokensOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 tokensOut)
    {
        if (block.timestamp > deadline) revert Expired();
        if (quoteIn == 0) revert ZeroAmount();
        (address pair, address quote, address vault, uint16 skimBps) = _launch(token);
        // Two recipients that silently destroy the trade rather than reverting it. This
        // contract has no sweep, so tokens delivered here are gone; and the pair pays a buy
        // out of its own reserves, so delivering back into it is a donation to the next
        // trader dressed up as a purchase. Both are user error, both cost the whole trade,
        // and both are one comparison to refuse.
        if (to == address(this) || to == pair) revert BadRecipient();

        // MEASURED, not requested. The quote allowlist is meant to hold plain ERC-20s, but a
        // fee-on-transfer one that slipped through would deliver less than `quoteIn` - and
        // every number after this line has to be a number this contract can actually pay out.
        uint256 held = IERC20(quote).balanceOf(address(this));
        IERC20(quote).safeTransferFrom(msg.sender, address(this), quoteIn);
        uint256 received = IERC20(quote).balanceOf(address(this)) - held;

        uint256 skim = (vault != address(0) && skimBps != 0) ? (received * skimBps) / 10000 : 0;
        if (skim != 0) {
            // BEFORE the swap, and accrued before it too. The buyer is not a holder yet at
            // this instant, which is the point: their skim pays the holders who were already
            // there rather than partly refunding itself to them. The one exception is the
            // very first buy into a launch, where there is no eligible share base at all and
            // the vault's documented fallback routes the round to the creator - there is
            // nobody else it could go to, and the next buy funds that buyer's predecessors
            // normally.
            //
            // Approved for EXACTLY the skim, then reset. The vault is the one this pad's own
            // launcher wired, so this is belt-and-braces rather than distrust; a standing
            // allowance from a contract that routinely holds other people's quote mid-trade
            // is not worth the gas it saves.
            IERC20(quote).forceApprove(vault, skim);
            IRewardsVaultFund(vault).fundHolders(skim);
            IERC20(quote).forceApprove(vault, 0);
        }

        uint256 before = IERC20(token).balanceOf(to);
        _swapExactIn(pair, quote, token, received - skim, to);
        tokensOut = IERC20(token).balanceOf(to) - before;
        if (tokensOut < minTokensOut) revert Slippage();
        emit SkimmedBuy(token, msg.sender, to, received, skim, tokensOut);
    }

    /// @notice Sell `tokensIn` of `token` for its pairing asset (pre-approved to this router).
    /// @dev NO SKIM HERE - see the contract note. The token's own sell tax still applies in
    /// full: this router is not `taxExempt` and must never be, so the leg it makes into the
    /// pair is levied exactly like a seller's own would be. `seller -> router` is not a pool
    /// leg and is untaxed, so a sale through here is taxed once, never twice.
    function sell(address token, uint256 tokensIn, uint256 minQuoteOut, address to, uint256 deadline)
        external
        nonReentrant
        returns (uint256 quoteOut)
    {
        if (block.timestamp > deadline) revert Expired();
        if (tokensIn == 0) revert ZeroAmount();
        (address pair, address quote,,) = _launch(token);
        if (to == address(this) || to == pair) revert BadRecipient();

        uint256 tokHeld = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), tokensIn);
        uint256 amountIn = IERC20(token).balanceOf(address(this)) - tokHeld;

        uint256 before = IERC20(quote).balanceOf(address(this));
        _swapExactIn(pair, token, quote, amountIn, address(this));
        quoteOut = IERC20(quote).balanceOf(address(this)) - before;
        if (quoteOut < minQuoteOut) revert Slippage();
        IERC20(quote).safeTransfer(to, quoteOut);
        emit Sold(token, msg.sender, to, tokensIn, quoteOut);
    }

    // =====================================================================
    //                              VIEWS
    // =====================================================================

    /// @notice What a buy of `quoteIn` would cost and roughly return, for a UI that has to
    /// show a user the skim as a line item rather than as unexplained slippage.
    /// @return skim the quote that will go to holders.
    /// @return swapIn what actually reaches the pair.
    /// @return grossOut the pool's own quote for `swapIn`, BEFORE the token's buy tax. The
    /// tax is not applied here because it is the token's to compute and it moves between
    /// blocks; a UI should net `V2LaunchToken.totalFeeBps()` off this and treat the result as
    /// an estimate, which is what a `minTokensOut` is for.
    function previewBuy(address token, uint256 quoteIn)
        external
        view
        returns (uint256 skim, uint256 swapIn, uint256 grossOut)
    {
        (address pair, address quote, address vault, uint16 skimBps) = _launch(token);
        if (vault != address(0) && skimBps != 0) skim = (quoteIn * skimBps) / 10000;
        swapIn = quoteIn - skim;
        (uint256 rIn, uint256 rOut) = _reserves(pair, quote);
        if (swapIn != 0 && rIn != 0 && rOut != 0) grossOut = pricer.getAmountOut(swapIn, rIn, rOut);
    }

    /// @notice The launch record this router will trade against, or a revert. Public so a UI
    /// or an integrator can check a token is routable here before building a transaction.
    function launchOf(address token)
        external
        view
        returns (address pair, address quote, address vault, uint16 skimBps)
    {
        return _launch(token);
    }

    // =====================================================================
    //                             INTERNALS
    // =====================================================================

    /// @dev Resolve the venue and refuse anything that cannot be tied back to a live launch
    /// of THIS pad, rather than trading whatever sits at an address a caller named.
    ///
    /// TWO RECORDS, WRITTEN BY THE PAD AND ONLY BY THE PAD, HAVE TO AGREE: `pairOf` on the
    /// launcher and the one-shot `pair` on the token, which are set together inside the launch
    /// transaction and can never be set again. The same test `LaunchRouter._venue` makes on
    /// the v3 path, and it is not spoofable: `launcher` is immutable here, and a token that
    /// this pad did not deploy is not in `pairOf` at all.
    ///
    /// It matters for more than hygiene. This function's answer decides which contract gets
    /// `forceApprove`d for the skim; without the launcher's half of the check, a token
    /// contract that a caller wrote could name any address as its `distributor` and this
    /// router would approve it. The blast radius would still be one trade's own quote - the
    /// router holds nothing between calls - but "bounded by our own statelessness" is not the
    /// answer to give when the pad already knows which pairs are real.
    ///
    /// The quote is derived from the PAIR rather than read from the launcher, because the
    /// pair's `token0`/`token1` is the definition of what the pool actually trades, and the
    /// launcher's copy of it would only ever be a second place for the two to disagree.
    function _launch(address token)
        internal
        view
        returns (address pair, address quote, address vault, uint16 skimBps)
    {
        pair = launcher.pairOf(token);
        if (pair == address(0) || pair != IV2LaunchTokenMin(token).pair()) revert UnknownLaunch();
        address t0 = IUniswapV2Pair(pair).token0();
        quote = t0 == token ? IUniswapV2Pair(pair).token1() : t0;
        vault = IV2LaunchTokenMin(token).distributor();
        skimBps = IV2LaunchTokenMin(token).quoteSkimBps();
    }

    /// @dev One exact-input hop, driven against the PAIR the launcher recorded.
    ///
    /// NOT through the periphery's `swapExactTokensForTokensSupportingFeeOnTransferTokens`,
    /// which would be shorter. That entry point resolves the pair itself, with a CREATE2
    /// `pairFor` whose init-code hash is baked into the periphery - different on PancakeSwap
    /// than on Uniswap, and different again on the next fork. Every address in `src/v2` is
    /// asked for, never derived, and this is the same rule: we trade the pair the pad
    /// recorded at launch or we trade nothing. It also avoids handing a third-party contract
    /// an allowance over the launch token mid-trade.
    ///
    /// `paid` is the pair's REALISED receipt, not what we sent. On a sell the launch token
    /// levies the leg into the pair, so the pair was paid less than `amountIn` - reading its
    /// balance is what makes that a smaller trade instead of a K-check failure. This is
    /// exactly the netting step the periphery's fee-on-transfer path performs, and it is the
    /// reason a v2 pair can host a taxed token at all.
    /// The third parameter is the OUTPUT asset and is deliberately unnamed: which side the
    /// pair pays from is decided by comparing `input` against its own `token0`, and taking
    /// the caller's word for the other side would be a second source of truth for the same
    /// fact. It stays in the signature so the call sites read as `(pair, quote, token, …)`.
    function _swapExactIn(address pair, address input, address, uint256 amountIn, address to)
        private
        returns (uint256 out)
    {
        (uint256 rIn, uint256 rOut) = _reserves(pair, input);
        IERC20(input).safeTransfer(pair, amountIn);
        uint256 paid = IERC20(input).balanceOf(pair) - rIn;
        // The venue's own fee, asked rather than assumed. Reverts on a zero input or an empty
        // pool, which is the correct outcome for a trade that would return nothing.
        out = pricer.getAmountOut(paid, rIn, rOut);
        (uint256 a0, uint256 a1) =
            input == IUniswapV2Pair(pair).token0() ? (uint256(0), out) : (out, uint256(0));
        IUniswapV2Pair(pair).swap(a0, a1, to, "");
    }

    function _reserves(address pair, address input) private view returns (uint256 rIn, uint256 rOut) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        return input == IUniswapV2Pair(pair).token0() ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }
}
