// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {LaunchToken} from "../../LaunchToken.sol";
import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {ArcSplitVault} from "./ArcSplitVault.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @title ArcASLib - linked helper for ArcV4LauncherAS, holding the allowlist-arming and split-wiring bytecode OUT of
/// the launcher (the launcher sits near the EIP-170 limit). Its public functions are DELEGATECALL'd from the launcher,
/// so inside them `address(this)` is the launcher and an external call to the token carries the launcher as
/// `msg.sender` - the token's `onlyLaunchpad` gate is satisfied exactly as an inline call would be.
library ArcASLib {
    using SafeERC20 for IERC20;

    error BadAllowlist();
    error BadSplit();
    error BadOpening();
    error Slippage();
    error RecipientExceedsMaxWallet();

    event AllowlistEnded(address indexed token);
    event BundleShare(address indexed token, address indexed recipient, uint256 usdcIn, uint256 tokensOut);

    /// Pro-rata disperse of the bundle's bought tokens to the recipients (the last one absorbs the rounding dust), with
    /// the per-recipient floor and max-wallet checks. Delegatecalled from the launcher, so the tokens move from it.
    function disperse(
        address token,
        address[] calldata recipients,
        uint256[] calldata usdcAmounts,
        uint256[] calldata minTokensOut,
        uint256 sumUsdc,
        uint256 totalTokensOut
    ) external {
        LaunchToken t = LaunchToken(token);
        bool capActive = t.maxWalletActive();
        uint256 cap = t.maxWalletTokens();
        uint256 n = recipients.length;
        uint256 dispersed;
        for (uint256 i; i < n; ++i) {
            uint256 share = i + 1 == n ? totalTokensOut - dispersed : (totalTokensOut * usdcAmounts[i]) / sumUsdc;
            dispersed += share;
            if (share < minTokensOut[i]) revert Slippage();
            if (capActive && !t.limitExempt(recipients[i]) && t.balanceOf(recipients[i]) + share > cap) {
                revert RecipientExceedsMaxWallet();
            }
            IERC20(token).safeTransfer(recipients[i], share);
            emit BundleShare(token, recipients[i], usdcAmounts[i], share);
        }
    }

    uint16 internal constant MAX_OPENING_PREMIUM_BPS = 5_000;
    uint32 internal constant MIN_OPENING_WINDOW = 30;
    uint32 internal constant MAX_OPENING_WINDOW = 3 days;

    /// Resolve + clamp a launch's opening schedule: the creator override (when either field is set) or the owner
    /// default, validated against the caps. Deployed in the lib to keep the launcher under EIP-170.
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

    address internal constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint64 internal constant MAX_ALLOWLIST_WINDOW = 7 days;
    uint256 internal constant MAX_ALLOWLIST_ENTRIES = 500;

    /// All the addresses the split wiring needs; `address(this)` inside the lib is the launcher (delegatecall).
    struct SplitWire {
        address token;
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
        uint16 holdersBps;
        uint16 marketingBps;
    }

    /// Clone + initialise the launch's ArcSplitVault and point the token's tax at it. Returns the vault and the
    /// resolved marketing receiver (the launcher writes `vaultOf` and emits). Identical rules to the inline version.
    function wireSplit(SplitWire memory s) external returns (address vault, address marketing) {
        marketing = s.marketing == address(0) ? s.creator : s.marketing;
        if (
            marketing == s.token || marketing == DEAD || marketing == address(this) || marketing == s.locker
                || marketing == s.allocVault || marketing == s.venue || marketing == s.hook
                || marketing == s.poolManager || marketing == s.usdc
                || (s.feeRouter != address(0) && marketing == s.feeRouter)
        ) revert BadSplit();
        address[] memory ex = new address[](8);
        ex[0] = s.venue;
        ex[1] = s.hook;
        ex[2] = s.poolManager;
        ex[3] = s.locker;
        ex[4] = s.allocVault;
        ex[5] = s.feeRecipient;
        ex[6] = s.feeRouter;
        ex[7] = s.token;
        vault = Clones.clone(s.splitVaultImpl);
        ArcSplitVault(vault).initialize(
            s.token, s.usdc, s.hook, s.creator, marketing, s.holdersBps, s.marketingBps, ex
        );
        LaunchToken(s.token).setDistributor(vault);
    }

    /// Arm `token`'s allowlist for `windowSecs` (clamped to the cap) and seed it with the seed recipient, the creator
    /// and the supplied list, so the launcher's own seed buy passes. One-way / shortening-only as the token enforces.
    /// MUST be called AFTER the venue's openDirect (which refuses a pre-armed allowlist) and BEFORE setPair (the token
    /// requires pair == 0 to arm).
    function armAllowlist(address token, uint64 windowSecs, address buyTo, address creator, address[] memory allowlist)
        external
        returns (uint64 until)
    {
        if (allowlist.length > MAX_ALLOWLIST_ENTRIES) revert BadAllowlist();
        uint64 w = windowSecs > MAX_ALLOWLIST_WINDOW ? MAX_ALLOWLIST_WINDOW : windowSecs;
        until = uint64(block.timestamp) + w;
        LaunchToken(token).armAllowlist(until);
        address[] memory list = new address[](allowlist.length + 2);
        list[0] = buyTo; // the seed recipient (creator, or the launcher for a bundle)
        list[1] = creator;
        for (uint256 i; i < allowlist.length; ++i) {
            if (allowlist[i] == address(0)) revert BadAllowlist();
            list[i + 2] = allowlist[i];
        }
        LaunchToken(token).setAllowlisted(list, true);
    }

    /// End a token's allowlist early (shortening-only; the token enforces one-way).
    function endAllowlist(address token) external {
        LaunchToken(token).endAllowlist();
        emit AllowlistEnded(token);
    }
}
