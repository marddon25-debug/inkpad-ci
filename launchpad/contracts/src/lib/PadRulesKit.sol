// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {LaunchToken} from "../LaunchToken.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// @dev The one graduator method `setGraduator`'s validation needs (see `validateGraduator`).
interface IRulesGraduator {
    function pad() external view returns (address);
    function agreesWithRatio(uint256 quoteSide, uint256 tokenSide) external view returns (bool);
}

/// @dev The pad's own getters `wireVault` reads AS the pad (self-STATICCALL under DELEGATECALL), plus the two
/// vault collaborators it drives - same shape as `PadLaunchArm`'s `IArmPad`.
interface IRulesPad {
    function vaultFactory() external view returns (address);
    function admin() external view returns (address);
    function locker() external view returns (address);
    function feeRecipient() external view returns (address);
    function router() external view returns (address);
    function v3lpOff() external view returns (bool);
}

interface IRulesVaultFactory {
    function create(
        address token,
        address quote,
        address launchpad,
        address owner,
        address creator,
        address marketing,
        uint16 holdersBps,
        uint16 marketingBps
    ) external returns (address);
}

interface IRulesVault {
    function setExcluded(address account, bool excluded) external;
}

interface IRulesRouter {
    function poolManager() external view returns (address);
}

/// @title PadRulesKit - cold, creator-only launch rules, run AS the launchpad (linked library, DELEGATECALL).
///
/// These functions are reached once or twice in a launch's life (the creator curates the anti-snipe premium
/// exemption whitelist, or the V3LP buy-gate allowlist) and never on a hot trade path, so their bytecode is the
/// cheapest to move OFF `Launchpad`, whose runtime sits against the EIP-170 limit. Each runs in the pad's own
/// account via DELEGATECALL, so a storage mapping passed in is the pad's mapping (the slot pointer survives the
/// call) and a `LaunchToken(token)` call made here is made AS the pad - exactly as the inline code was.
///
/// Same immutability argument as `PadLaunchArm`: the address is resolved by the linker and baked into the pad's
/// bytecode; there is no setter. The library declares no state of its own.
library PadRulesKit {
    /// Same NAMES (so the same selectors) as the errors `Launchpad` declares: a caller decoding a revert must
    /// not have to know which of the two contracts noticed first.
    error NotAdmin();
    error ExemptLate(); // premium-exempt adds are frozen once trading starts
    error ExemptMax(); // premium-exempt list over MAX_PREMIUM_EXEMPT
    error LimitsLate(); // armLimits after the curve has already sold
    error TaxCap();
    error LtMax();
    error LtBase();
    error LtWin();
    error LtDur();
    error Cfg();
    error Zero();
    error QDec();
    error BadMcap();
    error BadSplit();
    error MbCfg();

    event QuoteUnitSet(address indexed quote, uint256 unit);

    uint16 internal constant MAX_PREMIUM_EXEMPT = 500; // mirrors Launchpad.MAX_PREMIUM_EXEMPT
    uint256 internal constant MAX_OPEN_MCAP = 10_000_000; // mirrors Launchpad.MAX_OPEN_MCAP
    uint32 internal constant MAX_MAXBUY_WINDOW = 1 days; // mirrors Launchpad.MAX_MAXBUY_WINDOW
    uint16 internal constant MIN_MAXBUY_BPS = 10; // mirrors Launchpad.MIN_MAXBUY_BPS

    // ── Mirrors of Launchpad's tokenomics constants (used by the validation + arming helpers below) ──
    uint256 internal constant TOTAL_SUPPLY = 1_000_000_000 ether;
    uint16 internal constant MEME_TAX_CAP = 200; // 2%
    uint16 internal constant UTILITY_TAX_CAP = 600; // 6%
    uint16 internal constant MAX_LAUNCH_TAX = 3000; // 30% - V3LP token-side launch tax ceiling
    uint32 internal constant MAX_LAUNCH_TAX_DURATION = 7 days;
    uint16 internal constant MAX_CURVE_LAUNCH_TAX = 9990; // 99.9% - CURVE quote-side anti-snipe premium
    uint32 internal constant MAX_CURVE_LAUNCH_TAX_DURATION = 600; // 10 minutes

    /// @notice Add or remove curve anti-snipe premium-EXEMPT wallets. Creator-only. ADDS are allowed only before
    /// trading starts (`tokensSold == 0`); REMOVALS (shrinking the list) are allowed at any time. Capped at
    /// MAX_PREMIUM_EXEMPT. Behaviour is verbatim `Launchpad.setPremiumExempt`; the pad keeps a one-line call site.
    function setPremiumExempt(
        mapping(address => mapping(address => bool)) storage premiumExempt,
        mapping(address => uint16) storage premiumExemptCount,
        address token,
        address[] calldata who,
        bool v,
        address creator,
        uint256 tokensSold,
        address caller
    ) external {
        if (caller != creator) revert NotAdmin();
        if (v && tokensSold != 0) revert ExemptLate(); // adds frozen once trading started
        uint256 n = premiumExemptCount[token];
        for (uint256 i = 0; i < who.length; i++) {
            if (premiumExempt[token][who[i]] == v) continue;
            premiumExempt[token][who[i]] = v;
            if (v) n++;
            else n--;
        }
        if (n > MAX_PREMIUM_EXEMPT) revert ExemptMax();
        premiumExemptCount[token] = uint16(n);
    }

    /// @notice Add or remove V3LP buy-gate allowlisted wallets. Creator-only; the token itself refuses a late
    /// write. Verbatim `Launchpad.setAllowlisted`.
    function setAllowlisted(address token, address[] calldata who, bool v, address creator, address caller) external {
        if (caller != creator) revert NotAdmin();
        LaunchToken(token).setAllowlisted(who, v);
    }

    /// @notice End the V3LP buy-gate allowlist early (shortening only). Creator-only. Verbatim
    /// `Launchpad.endAllowlist`.
    function endAllowlist(address token, address creator, address caller) external {
        if (caller != creator) revert NotAdmin();
        LaunchToken(token).endAllowlist();
    }

    /// @notice The mode-split launch-tax validation out of `Launchpad._doLaunch`, verbatim: a CURVE launch's
    /// anti-snipe premium is quote-side and may run up to 99.9%/10min; a V3LP launch's launch tax is token-side
    /// and stays capped at 30%/7 days. Reverts carry the same selectors the pad declares.
    function validateLaunchTax(bool isCurve, bool isMeme, uint16 taxBps, uint16 launchTaxBps, uint32 launchTaxDuration)
        external
        pure
    {
        if (!(taxBps <= (isMeme ? MEME_TAX_CAP : UTILITY_TAX_CAP))) revert TaxCap();
        uint16 maxLt = isCurve ? MAX_CURVE_LAUNCH_TAX : MAX_LAUNCH_TAX;
        uint32 maxLtDur = isCurve ? MAX_CURVE_LAUNCH_TAX_DURATION : MAX_LAUNCH_TAX_DURATION;
        if (!(launchTaxBps <= maxLt)) revert LtMax();
        if (!(launchTaxBps == 0 || launchTaxBps >= taxBps)) revert LtBase();
        if (!(launchTaxDuration <= maxLtDur)) revert LtWin();
        // An elevated launch tax and its decay window must be set together, or the anti-snipe tax silently no-ops.
        if (!((launchTaxBps > taxBps) == (launchTaxDuration > 0))) revert LtDur();
    }

    /// @notice Arm the per-wallet and per-transaction SELL caps on a launch's token (verbatim `Launchpad
    /// .armLimits`): creator-only, refused once the curve has sold (`tokensSold != 0`). bps of supply are
    /// converted to wei here; the token enforces its own floor/window bounds.
    function armLimits(
        address token,
        address creator,
        uint256 tokensSold,
        address caller,
        uint16 walletBps,
        uint32 walletWindow,
        uint32 sellWindow,
        uint16 sellBps
    ) external {
        if (caller != creator) revert NotAdmin();
        if (tokensSold != 0) revert LimitsLate();
        LaunchToken(token).setLimits(
            uint128((TOTAL_SUPPLY * walletBps) / 10000), walletWindow, sellWindow, uint128((TOTAL_SUPPLY * sellBps) / 10000)
        );
    }

    /// @notice `armMaxBuy`'s guard + sizing, verbatim: creator-only, settable ONCE and only before any curve
    /// buy. Returns the per-tx cap in token wei; the pad writes it (and the window) into the Launch struct.
    function validateMaxBuy(
        bool isCurve,
        bool graduated,
        uint256 tokensSold,
        uint32 maxBuyWindow,
        address creator,
        address caller,
        uint32 window,
        uint16 bps
    ) external pure returns (uint128 maxBuyTokens) {
        if (caller != creator) revert NotAdmin();
        if (
            !(
                isCurve && !graduated && tokensSold == 0 && maxBuyWindow == 0 && window > 0
                    && window <= MAX_MAXBUY_WINDOW && bps >= MIN_MAXBUY_BPS && bps <= 10000
            )
        ) revert MbCfg();
        maxBuyTokens = uint128((TOTAL_SUPPLY * bps) / 10000);
    }

    /// @notice The optional per-token RewardsVault wiring out of `Launchpad._doLaunch`, verbatim. Deploys the
    /// vault, points the token's tax treasury at it, and excludes the addresses that must never earn dividends
    /// (the pool, the locker, the platform fee bucket, and - on a v4 chain - the PoolManager). Reads the pad's
    /// own config via self-calls (AS the pad under DELEGATECALL); `msg.sender` is the creator throughout.
    function wireVault(
        mapping(address => address) storage vaultOf,
        address token,
        address quote,
        address pool,
        address marketing,
        uint16 holdersBps,
        uint16 marketingBps
    ) external {
        if (!(uint256(holdersBps) + marketingBps <= 10000)) revert BadSplit();
        IRulesPad pad = IRulesPad(address(this));
        address router = pad.router();
        address v = IRulesVaultFactory(pad.vaultFactory()).create(
            token, quote, address(this), pad.admin(), msg.sender, marketing, holdersBps, marketingBps
        );
        vaultOf[token] = v;
        LaunchToken(token).setDistributor(v); // tax treasury -> vault
        IRulesVault(v).setExcluded(pool, true); // the pool never earns dividends
        IRulesVault(v).setExcluded(pad.locker(), true);
        // THE PLATFORM'S FEE BUCKET IS REVENUE, NOT A HOLDING - excluded so distributions never route the
        // holders' slice to the platform (see Launchpad's note / BscGraduation.t.sol).
        IRulesVault(v).setExcluded(pad.feeRecipient(), true);
        // v3.2 v4 venue: the PoolManager holds the pool's tokens and must not earn dividends.
        if (pad.v3lpOff() && router != address(0)) IRulesVault(v).setExcluded(IRulesRouter(router).poolManager(), true);
    }

    /// @notice `setGraduator`'s two-check validation, verbatim: the graduator must name THIS pad, and its mint
    /// lattice must reduce to this pad's (GRAD_BASE_TARGET : GRAD_LP_SUPPLY) ratio. Both reverts are `Cfg`.
    function validateGraduator(address g, address pad, uint256 gradBaseTarget, uint256 gradLpSupply) external view {
        if (IRulesGraduator(g).pad() != pad) revert Cfg();
        if (!IRulesGraduator(g).agreesWithRatio(gradBaseTarget, gradLpSupply)) revert Cfg();
    }

    // ── V3LP pairing-asset (quote) admin, moved off the pad. `caller` is the delegatecall-preserved msg.sender;
    //    `admin` is the pad's admin. The two mappings are the pad's own (quoteAllowed, mcapUnit). ──
    function setQuote(mapping(address => bool) storage quoteAllowed, address admin, address caller, address quote, bool allowed)
        external
    {
        if (caller != admin) revert NotAdmin();
        _setQuote(quoteAllowed, quote, allowed);
    }

    function setQuotes(
        mapping(address => bool) storage quoteAllowed,
        mapping(address => uint256) storage mcapUnit,
        address admin,
        address caller,
        address[] calldata quotes,
        bool allowed,
        uint256[] calldata units
    ) external {
        if (caller != admin) revert NotAdmin();
        if (quotes.length != units.length) revert BadSplit();
        for (uint256 i; i < quotes.length; i++) {
            _setQuote(quoteAllowed, quotes[i], allowed);
            _setQuoteUnit(mcapUnit, quotes[i], units[i]);
        }
    }

    function setQuoteUnit(mapping(address => uint256) storage mcapUnit, address admin, address caller, address quote, uint256 unit)
        external
    {
        if (caller != admin) revert NotAdmin();
        _setQuoteUnit(mcapUnit, quote, unit);
    }

    function _setQuote(mapping(address => bool) storage quoteAllowed, address quote, bool allowed) private {
        if (!(quote != address(0))) revert Zero();
        // Guard only when enabling, so a mistakenly-added quote can always be removed.
        if (allowed) if (!(IERC20Metadata(quote).decimals() <= 27)) revert QDec();
        quoteAllowed[quote] = allowed;
    }

    function _setQuoteUnit(mapping(address => uint256) storage mcapUnit, address quote, uint256 unit) private {
        if (!(quote != address(0))) revert Zero();
        // The largest cap can never price a token above ONE raw quote unit per raw token.
        if (!(unit <= TOTAL_SUPPLY / MAX_OPEN_MCAP)) revert BadMcap();
        mcapUnit[quote] = unit;
        emit QuoteUnitSet(quote, unit);
    }
}
