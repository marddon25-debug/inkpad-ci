// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {LaunchToken} from "../LaunchToken.sol";

/// @title LaunchTokenDeployer
/// @notice The `new LaunchToken(...)` statement, moved off `Launchpad` so the token's CREATION
/// CODE stops being part of the pad's 24,576-byte runtime.
///
/// ── WHY THIS EXISTS AT ALL ───────────────────────────────────────────────────────────
/// `Launchpad._deployToken` used to say `new LaunchToken(...)` inline. A `new` expression
/// embeds the callee's ENTIRE creation code in the caller's runtime, so every byte added to
/// `LaunchToken` was a byte taken out of the pad's headroom - and the pad was sitting on 316
/// of them. The token-level platform fee, the buy-COUNT decay axis and the wallet/sell caps
/// would have overflowed EIP-170 several times over.
///
/// This is the same move `src/v2/V2TokenDeployer.sol` made on the v2 side (it freed 12,458
/// bytes there), deliberately in the same SHAPE so the two paths read as one idea. Measured:
/// `Launchpad` went from 24,260 bytes to 16,135 the moment this file was introduced, with the
/// token's source untouched.
///
/// ── WHY A `library` AND NOT A CONTRACT THE PAD CALLS ─────────────────────────────────
/// Because a plain CALL would move the deployment out of the pad's account, and four separate
/// things hang off the deployment being the PAD's. A public library function is invoked with
/// DELEGATECALL, so the code below executes AS the launchpad, and every one of these survives
/// verbatim:
///
///   1. THE TOKEN ADDRESS. `new` is CREATE, whose address is `keccak(rlp(deployer, nonce))`.
///      Under DELEGATECALL `address(this)` is still the pad and the nonce consumed is still
///      the pad's, so a token lands on exactly the address it would have landed on before
///      this file existed. Nothing that pre-computed a launch address has to learn anything.
///   2. `token.launchpad()`. It is the constructor's `msg.sender`, and it is the sole gate on
///      `setPair` / `setV2Pair` / `setExempt` / `setLimitExempt` / `setPolicy` / `setLimits` /
///      `setDistributor`, several of which the pad calls LATER - at graduation, blocks or days
///      after the launch. Deploy by CALL and the pad can no longer arm its own token's tax or
///      name its venue.
///   3. `taxExempt[msg.sender]` and `limitExempt[msg.sender]`. Both are written in the token's
///      constructor from `msg.sender`, and the pad needs both: it is minted the whole supply
///      and has to seed the venue (V3LP) or hand the curve out buy by buy (CURVE) without
///      levying on itself or tripping its own wallet cap.
///   4. THE MINT. `_mint(msg.sender, supply)` sends the supply to the deployer. A helper
///      contract would have to hand it back, which is one more taxed leg to exempt and one
///      more place for a rounding surprise to land.
///
/// (`src/LaunchTokenFactory.sol` on the v3 path exploits exactly this in REVERSE: it deploys
/// by CALL specifically so its caller CANNOT reach `setPair`. Opposite intent, same mechanism,
/// and the reason that factory is not reusable here.)
///
/// ── WHO CAN SWAP IT: NOBODY ─────────────────────────────────────────────────────────
/// DELEGATECALL means this code could write the pad's storage, so it matters that the address
/// is resolved by the LINKER and baked into `Launchpad`'s deployed bytecode. There is no
/// setter, no constructor argument and no storage slot holding it, so there is no key an admin
/// could turn and nothing an attacker could substitute short of replacing the pad itself. The
/// library declares no state of its own (Solidity forbids state variables in a library), so
/// the delegated frame writes nothing.
///
/// The trade that buys is the usual one for immutability: changing the token's code means
/// deploying a new launchpad, because the creation code hashed here IS the token. That is the
/// correct side to be on - the launch address a creator was quoted, the tax they published and
/// the bytecode their traders are charged by must all be the same object.
///
/// ── THE PROOF THAT THE MOVE ITSELF CHANGED NOTHING ──────────────────────────────────
/// `type(LaunchToken).creationCode` is byte-identical before and after it, because the move
/// touches only WHERE the `new` expression is compiled, never WHAT it compiles. Measured by
/// sha256 over the default-profile artifact's `bytecode.object` (solc 0.8.35, berlin,
/// optimizer runs 40, via_ir) with `src/LaunchToken.sol` untouched:
///
///     before (inline `new` in Launchpad):  7cb2a3e0cccec9a5ccf8929d49275fbca287c93f46f013137b67ec128f5e6fa1
///     after  (through this library):       7cb2a3e0cccec9a5ccf8929d49275fbca287c93f46f013137b67ec128f5e6fa1
///
/// The hash moved only afterwards, when the TOKEN itself gained the platform-fee leg and the
/// caps - which is the point: the refactor and the feature work are separable, and only one of
/// them changes what gets deployed. `test/FeesAndCaps.t.sol` keeps the invariant live from
/// here on by asserting that a token deployed through this library carries exactly
/// `type(LaunchToken).runtimeCode` and reports the PAD as its `launchpad()`.
library LaunchTokenDeployer {
    /// @notice Deploy a `LaunchToken` AS the caller (see the DELEGATECALL note above).
    /// @dev The argument list is `LaunchToken`'s constructor, verbatim and in order. It is NOT
    /// bundled into a struct, however tempting: `test/TransferTaxVenue.t.sol` and
    /// `test/BscGraduation.t.sol` both call that constructor positionally to build fixtures the
    /// pad could not, and a struct would break their compilation - which would take the whole
    /// suite down rather than one assertion. Everything the token gained beyond these nine
    /// arguments is armed by `setPolicy` / `setLimits` instead, one-shot and in the launch
    /// transaction.
    function deploy(
        string memory name_,
        string memory symbol_,
        uint256 supply_,
        address creator_,
        string memory metadataURI_,
        uint16 baseTaxBps_,
        uint16 launchTaxBps_,
        uint32 launchTaxDuration_,
        address treasury_
    ) public returns (address) {
        return address(
            new LaunchToken(
                name_,
                symbol_,
                supply_,
                creator_,
                metadataURI_,
                baseTaxBps_,
                launchTaxBps_,
                launchTaxDuration_,
                treasury_
            )
        );
    }

    /// @dev `arm`'s refusal. Same NAME, and so the same 4-byte selector, as `Launchpad.Cfg`: this
    /// is the pad's own check executing in the pad's own frame, and a caller decoding the revert
    /// must not have to know which file the bytes were compiled in.
    error Cfg();

    /// @notice The token's launch-time policy, armed AS the pad (DELEGATECALL - see the header),
    /// moved here verbatim from `Launchpad._deployToken` and for the same reason `deploy` was:
    /// five external calls' worth of ABI encoding were bytes the pad no longer had once custom
    /// curves (`launchCurve`) landed. Same calls, same order, same `msg.sender` at the token -
    /// the pad's address, because a delegated frame calls out as the account it runs in - so
    /// `onlyLaunchpad` on every one of them is satisfied exactly as it was inline.
    ///
    /// Every argument is the pad's own state at the call (its immutables and three storage
    /// fields), passed rather than read because a library cannot name the pad's storage layout.
    function arm(
        address token,
        address feeRecipient,
        uint16 tokenFeeBps,
        uint32 launchCountWindow,
        address locker,
        address router,
        address snapper
    ) public {
        LaunchToken t = LaunchToken(token);
        // THE PLATFORM FEE, STAMPED INTO THE TOKEN AND FROZEN THERE. This is the leg that
        // survives graduation: it rides the token's own transfer hook, so a PancakeSwap trade
        // pays it and `LaunchRouter` is no longer the only place the platform earns.
        t.setPolicy(feeRecipient, tokenFeeBps, launchCountWindow);
        // …AND THE ASSERTION THAT IT LANDED. `setPolicy` is one-shot and bounded, so it can
        // refuse; a fee that silently failed to arm is the exact failure this whole change
        // exists to fix, and it must not be discoverable only by noticing no revenue months
        // later. Same guard, same reasoning, as V2Launcher's PlatformSliceMismatch check.
        if (!(t.platformFeeBps() == tokenFeeBps && t.platformRecipient() == feeRecipient)) revert Cfg();
        t.setExempt(locker, true); // fee collection must not be taxed
        if (router != address(0)) {
            t.setExempt(router, true); // keeps v3 sells exact
            // pad v3.2 on a Uniswap-v4 chain the router is the PadV4Venue: its PoolManager holds
            // every v4 pool's tokens, so a wallet cap must never apply to it (a sell would revert).
            // A STATICCALL: a v3 LaunchRouter has no poolManager() and is left as it was.
            (bool ok, bytes memory r) = router.staticcall(abi.encodeWithSignature("poolManager()"));
            if (ok && r.length >= 32) t.setLimitExempt(abi.decode(r, (address)), true);
        }
        // CAP-EXEMPT ONLY, never tax-exempt: the snapper is handed up to SNAP_CAP_TOKENS
        // (0.6% of supply) to walk a graduation venue onto its deterministic price, which is
        // more than any sane wallet cap, but it trades against the pool and must pay the levy
        // like anything else that does.
        t.setLimitExempt(snapper, true);
    }
}
