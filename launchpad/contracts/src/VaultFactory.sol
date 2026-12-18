// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

import {RewardsVault, IRewardSwapper} from "./RewardsVault.sol";
import {IUniswapV2Factory, IUniswapV2Pair} from "./v2/interfaces/IUniswapV2.sol";

/// @notice Deploys per-token RewardsVaults on the launchpad's behalf. Kept separate
/// so the RewardsVault creation bytecode isn't embedded in the Launchpad (which
/// would push it over the 24 KB contract-size limit). Permissionless: a standalone
/// vault is inert until the launchpad wires it as a token's tax treasury.
contract VaultFactory {
    function create(
        address token,
        address quote,
        address launchpad,
        address owner,
        address creator,
        address marketing,
        uint16 holdersBps,
        uint16 marketingBps
    ) external returns (address) {
        return address(new RewardsVault(token, quote, launchpad, owner, creator, marketing, holdersBps, marketingBps));
    }

    /// @notice Deploy a venue adapter for a Uniswap-v2-style AMM. Permissionless and
    /// stateless - an adapter holds nothing and is only reachable through whichever vault
    /// a creator points at it. Lives here for the same reason `create` does: so an already
    /// deployed factory is all a launch needs, and so this bytecode stays out of the
    /// Launchpad's 24 KB budget.
    function createV2Swapper(address router, address hop) external returns (address) {
        return address(new UniV2RewardSwapper(router, hop));
    }
}

/// @dev The subset of a v2 router this adapter needs. It is asked two things and nothing
/// else: which factory it belongs to, and what its own pricing says. Everything that MOVES
/// value talks to the PAIR directly (see `swap`).
///
/// `getAmountOut` is on `IUniswapV2Router01`, so every fork of the periphery ships it - and
/// every fork ships it with ITS OWN fee baked in. That is precisely why it is asked rather
/// than copied: see `_amountOut`.
interface IV2RouterMin {
    function factory() external view returns (address);
    function getAmountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut)
        external
        view
        returns (uint256 amountOut);
}

/// @title UniV2RewardSwapper
/// @notice The venue adapter for every Uniswap-v2-shaped AMM: Uniswap v2, PancakeSwap v2,
/// SushiSwap, QuickSwap. One deployment per (router, hop). The vault holds only the address
/// of one of these, which is what "injected, not hardcoded" buys: PancakeSwap's pair
/// init-code hash differs from Uniswap's, its router is at a different address, ITS SWAP FEE
/// IS 0.25% AND NOT 0.30%, and nothing here or in the vault assumes any of the three - the
/// factory is asked for the pair, the router is asked for the price, and the answers are used.
///
/// ── WHY THIS DRIVES THE PAIR AND NOT `swapExactTokensForTokensSupportingFeeOnTransferTokens`
/// Because of who pays. The router's fee-on-transfer entry point moves the input with
/// `transferFrom(msg.sender -> pair)`, and msg.sender would be THIS ADAPTER, not the vault.
/// On the v2 venue the launch token taxes any pool leg whose ends are both non-exempt: the
/// vault is exempt, the adapter is not. So routing the vault's own conversion through the
/// router would levy the full creator tax + platform fee on the holders' dividend slice,
/// hand the creator tax straight back to the vault, and force the next distribution to
/// re-split it. Pulling `vault -> pair` in one hop keeps `from` exempt and the leg untaxed,
/// which is the difference between holders receiving their slice and receiving 93% of it.
///
/// Everything below is the router's own `_swapSupportingFeeOnTransferTokens`, with the
/// netting step (`balanceOf(pair) - reserveIn`) that makes a fee-on-transfer INPUT a smaller
/// trade rather than a failed one.
contract UniV2RewardSwapper is IRewardSwapper {
    using SafeERC20 for IERC20;

    IUniswapV2Factory public immutable factory;
    /// @notice The venue's own periphery, kept because it is the only honest source of the
    /// venue's own swap fee. See `_amountOut`.
    IV2RouterMin public immutable router;
    /// @notice Optional intermediate asset (typically WETH) for pairs that have no direct
    /// pool. Zero means direct-only.
    address public immutable hop;

    error NoRoute();
    error BadSlippage();
    error InsufficientOutput();
    error BadVenue();

    constructor(address router_, address hop_) {
        // Take the factory FROM the router so the two can never disagree about which
        // deployment of the AMM this adapter belongs to.
        factory = IUniswapV2Factory(IV2RouterMin(router_).factory());
        router = IV2RouterMin(router_);
        hop = hop_;
        // Probe the pricing ONCE, here, where a periphery that does not answer costs nothing
        // but a failed deployment. Leaving it unprobed would push the discovery to the first
        // live conversion, where a revert is caught by the vault, reported as "the venue had
        // no liquidity" and quietly degrades every dividend to quote for ever.
        // 1e18 into a 1e24/1e24 pool: any fee at all puts the answer strictly under 1e18,
        // and a non-zero answer is the pool math being applied rather than a stub.
        uint256 probe = IV2RouterMin(router_).getAmountOut(1e18, 1e24, 1e24);
        if (probe == 0 || probe >= 1e18) revert BadVenue();
    }

    /// @inheritdoc IRewardSwapper
    function swap(address tokenIn, address tokenOut, uint256 amountIn, uint16 slippageBps, address recipient)
        external
        returns (uint256 amountOut)
    {
        if (slippageBps > 10000) revert BadSlippage();
        (address[] memory path, address[] memory pairs) = _route(tokenIn, tokenOut);

        uint256 quoted = _quote(amountIn, path, pairs);
        uint256 minOut = (quoted * (10000 - slippageBps)) / 10000;

        // ONE hop, straight into the first pair, with the VAULT as `from`. See the contract
        // note: this is the line that keeps the launch token's own tax off the dividend.
        IERC20(tokenIn).safeTransferFrom(msg.sender, pairs[0], amountIn);

        uint256 before = IERC20(tokenOut).balanceOf(recipient);
        for (uint256 i; i < pairs.length; i++) {
            address to = i < pairs.length - 1 ? pairs[i + 1] : recipient;
            _step(pairs[i], path[i], path[i + 1], to);
        }
        // Measured on the RECIPIENT, so a fee-on-transfer OUTPUT is judged by what actually
        // arrived. The vault re-measures this independently and trusts that, not this number.
        amountOut = IERC20(tokenOut).balanceOf(recipient) - before;
        if (amountOut < minOut) revert InsufficientOutput();
    }

    /// @dev One pair hop. `amountInput` is read from the pair's REALISED balance rather than
    /// from what we thought we sent, which is the whole fee-on-transfer accommodation.
    function _step(address pair, address input, address output, address to) private {
        (uint256 reserveIn, uint256 reserveOut) = _reserves(pair, input, output);
        uint256 amountInput = IERC20(input).balanceOf(pair) - reserveIn;
        uint256 amountOutput = _amountOut(amountInput, reserveIn, reserveOut);
        (uint256 a0, uint256 a1) =
            input == IUniswapV2Pair(pair).token0() ? (uint256(0), amountOutput) : (amountOutput, uint256(0));
        IUniswapV2Pair(pair).swap(a0, a1, to, "");
    }

    /// @dev Expected output at current reserves. Deliberately NOT an oracle: it is literally
    /// the router's own spot quote, manipulable within a block, and `slippageBps` against it
    /// bounds accidental slippage, not a determined sandwicher. Note also that for a
    /// fee-on-transfer INPUT this over-states the output (the pair receives less than
    /// `amountIn`), so a creator converting the launch token itself must allow at least the
    /// token's own tax rate in `slippageBps`.
    function _quote(uint256 amountIn, address[] memory path, address[] memory pairs)
        private
        view
        returns (uint256 out)
    {
        out = amountIn;
        for (uint256 i; i < pairs.length; i++) {
            (uint256 rIn, uint256 rOut) = _reserves(pairs[i], path[i], path[i + 1]);
            out = _amountOut(out, rIn, rOut);
        }
    }

    /// @dev THE VENUE'S OWN PRICING, ASKED RATHER THAN COPIED.
    ///
    /// What used to be here was `amountIn * 997 / 1000` under a comment asserting that
    /// Uniswap v2 and PancakeSwap v2 both charge 0.3%. They do not. Pancake's library
    /// multiplies by 9975/10000 - 0.25% - so on BSC this adapter asked every pair for less
    /// than the pool was willing to give and left the difference behind as an unforced
    /// donation to Pancake's LPs. On a BSC fork, converting 1,000 USDT to WBNB, the constant
    /// delivered 1,693,490,288,125,016,318 wei against Pancake's own quote of
    /// 1,694,339,527,878,450,068 - 5.01 bps short on a direct route, twice that through a
    /// hop, on EVERY dividend conversion. It failed silently and in the pair's favour, which
    /// is why nothing reverted and nothing noticed.
    ///
    /// A fee written as a constant in the CALLER is a fee that is wrong on the next fork -
    /// and the whole design of this adapter is that the venue is injected, so "the next fork"
    /// is the normal case, not the exotic one. Asked of the router it is right on all of them
    /// by construction, including forks whose fee nobody here has ever heard of.
    function _amountOut(uint256 amountIn, uint256 reserveIn, uint256 reserveOut) private view returns (uint256) {
        // The router REVERTS on each of these. An empty or unpriceable pool has to come back
        // as a zero quote so the conversion fails as a swap - caught by the vault, which then
        // pays the round in quote - rather than as a revert out of a view.
        if (amountIn == 0 || reserveIn == 0 || reserveOut == 0) return 0;
        return router.getAmountOut(amountIn, reserveIn, reserveOut);
    }

    function _reserves(address pair, address input, address) private view returns (uint256 rIn, uint256 rOut) {
        (uint112 r0, uint112 r1,) = IUniswapV2Pair(pair).getReserves();
        return input == IUniswapV2Pair(pair).token0() ? (uint256(r0), uint256(r1)) : (uint256(r1), uint256(r0));
    }

    /// @dev Direct pool if one exists, otherwise one hop through `hop`. Resolved by ASKING
    /// the factory, never by the periphery's CREATE2 `pairFor` formula, whose init-code hash
    /// is different on every fork.
    function _route(address a, address b)
        private
        view
        returns (address[] memory path, address[] memory pairs)
    {
        address direct = factory.getPair(a, b);
        if (direct != address(0)) {
            path = new address[](2);
            path[0] = a;
            path[1] = b;
            pairs = new address[](1);
            pairs[0] = direct;
            return (path, pairs);
        }
        address h = hop;
        if (h == address(0) || h == a || h == b) revert NoRoute();
        address p0 = factory.getPair(a, h);
        address p1 = factory.getPair(h, b);
        if (p0 == address(0) || p1 == address(0)) revert NoRoute();
        path = new address[](3);
        path[0] = a;
        path[1] = h;
        path[2] = b;
        pairs = new address[](2);
        pairs[0] = p0;
        pairs[1] = p1;
    }
}
