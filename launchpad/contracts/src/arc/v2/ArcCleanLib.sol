// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ArcSplitVault} from "./ArcSplitVault.sol";
import {UniPadToken} from "../../UniPadToken.sol";

/// @title ArcCleanLib - linked helper for ArcV4LauncherClean, holding the CLEAN-TOKEN + split-vault wiring, the bundle
/// disperse and the opening-schedule resolve OUT of the launcher so the launcher stays well under the EIP-170 limit.
///
/// It is the clean-token analogue of ArcASLib, with two deliberate differences driven by UniPadToken having NO setters
/// and NO transfer hook:
///   1. `deployTokenAndVault` replaces ArcASLib.wireSplit. Because UniPadToken is immutable - its `treasury()` (the
///      split vault) and `platformShareBps()` are stamped once in the constructor - the vault must exist BEFORE the
///      token. So this clones the ArcSplitVault FIRST, deploys UniPadToken with `treasury_ = that vault`, THEN
///      initializes the vault with the token. There is no `setDistributor` / `setPolicy` / `setExempt` call: the clean
///      token has none, and the hook reads `treasury()` / `platformShareBps()` straight off the token.
///   2. `disperse` carries NO max-wallet / allowlist / limit-exempt checks (UniPadToken has none of that state); it is
///      a plain pro-rata transfer with a per-recipient min-out floor, the last recipient absorbing the rounding dust.
///
/// Its public functions are DELEGATECALL'd from the launcher, so inside them `address(this)` is the launcher: the token
/// is minted to the launcher, the vault's `initialize` sees the launcher as `msg.sender` (= its `launcher`), and the
/// disperse transfers move the launcher's own tokens - exactly as an inline implementation would.
library ArcCleanLib {
    using SafeERC20 for IERC20;

    error BadSplit();
    error BadOpening();
    error Slippage();

    event BundleShare(address indexed token, address indexed recipient, uint256 usdcIn, uint256 tokensOut);

    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint16 internal constant MAX_OPENING_PREMIUM_BPS = 5_000;
    uint32 internal constant MIN_OPENING_WINDOW = 30;
    uint32 internal constant MAX_OPENING_WINDOW = 3 days;

    /// Everything `deployTokenAndVault` needs. `address(this)` inside the lib is the launcher (delegatecall), so the
    /// token is minted to the launcher and the vault's `launcher` becomes the launcher.
    struct TokenWire {
        string name;
        string symbol;
        string metadataURI;
        address usdc;
        address hook;
        address poolManager;
        address venue;
        address feeRouter;
        address locker;
        address allocVault;
        address feeRecipient;
        address splitVaultImpl;
        address creator;
        address marketing;
        uint16 marketingBps;
        uint16 platformShareBps; // read once from the pad locker; stamped immutable into the token for the hook
        uint256 totalSupply;
    }

    /// Clone the launch's ArcSplitVault, deploy the immutable UniPadToken pointed at that vault, then initialize the
    /// vault with the token. holdersBps is forced to 0 (the clean token has no setBalance callback, so holder dividends
    /// are unsupported - the launcher enforces p.holdersBps == 0). The exclusion set matches ArcASLib.wireSplit.
    /// Returns the token (whole supply now held by the launcher), the vault, and the resolved marketing receiver.
    function deployTokenAndVault(TokenWire memory s)
        external
        returns (address token, address vault, address marketing)
    {
        // (i) the vault FIRST, so its address is known for the token's immutable treasury().
        vault = Clones.clone(s.splitVaultImpl);
        // (ii) the token, minted whole to the launcher (address(this) under delegatecall), treasury = the vault.
        token = address(
            new UniPadToken(
                s.name, s.symbol, s.totalSupply, address(this), s.creator, vault, s.platformShareBps, s.metadataURI
            )
        );
        // resolve + validate the marketing receiver (same rules as ArcASLib.wireSplit).
        marketing = s.marketing == address(0) ? s.creator : s.marketing;
        if (
            marketing == token || marketing == DEAD || marketing == address(this) || marketing == s.locker
                || marketing == s.allocVault || marketing == s.venue || marketing == s.hook
                || marketing == s.poolManager || marketing == s.usdc
                || (s.feeRouter != address(0) && marketing == s.feeRouter)
        ) revert BadSplit();
        // (iii) initialize the vault with the token. holdersBps = 0 (creator/marketing split only).
        address[] memory ex = new address[](8);
        ex[0] = s.venue;
        ex[1] = s.hook;
        ex[2] = s.poolManager;
        ex[3] = s.locker;
        ex[4] = s.allocVault;
        ex[5] = s.feeRecipient;
        ex[6] = s.feeRouter;
        ex[7] = token;
        ArcSplitVault(vault).initialize(token, s.usdc, s.hook, s.creator, marketing, 0, s.marketingBps, ex);
    }

    /// Pro-rata disperse of the bundle's bought tokens to the recipients (the last absorbs the rounding dust), with a
    /// per-recipient min-out floor. Delegatecalled from the launcher, so the tokens move from it. No cap checks: the
    /// clean token has no max-wallet / allowlist state.
    function disperse(
        address token,
        address[] calldata recipients,
        uint256[] calldata usdcAmounts,
        uint256[] calldata minTokensOut,
        uint256 sumUsdc,
        uint256 totalTokensOut
    ) external {
        uint256 n = recipients.length;
        uint256 dispersed;
        for (uint256 i; i < n; ++i) {
            uint256 share = i + 1 == n ? totalTokensOut - dispersed : (totalTokensOut * usdcAmounts[i]) / sumUsdc;
            dispersed += share;
            if (share < minTokensOut[i]) revert Slippage();
            IERC20(token).safeTransfer(recipients[i], share);
            emit BundleShare(token, recipients[i], usdcAmounts[i], share);
        }
    }

    /// Resolve + clamp a launch's opening schedule: the creator override (when either field is set) or the owner
    /// default, validated against the caps. Copied verbatim from ArcASLib.resolveOpening.
    function resolveOpening(uint16 pPrem, uint32 pWin, uint16 defPrem, uint32 defWin)
        external
        pure
        returns (uint16 premBps, uint32 window)
    {
        bool useDefault = pPrem == 0 && pWin == 0;
        premBps = useDefault ? defPrem : pPrem;
        window = useDefault ? defWin : pWin;
        if (premBps == 0 || window == 0) return (0, 0);
        if (premBps > MAX_OPENING_PREMIUM_BPS) revert BadOpening();
        if (window < MIN_OPENING_WINDOW || window > MAX_OPENING_WINDOW) revert BadOpening();
    }
}
