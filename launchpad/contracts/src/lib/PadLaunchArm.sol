// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {LaunchToken} from "../LaunchToken.sol";
import {PlatformSupply} from "../PlatformSupply.sol";

/// @dev The pad's own public getters this library reads, AS the pad (a self-STATICCALL).
interface IArmPad {
    function feeRecipient() external view returns (address);
    function tokenFeeBps() external view returns (uint16);
    function launchCountWindow() external view returns (uint32);
    function locker() external view returns (address);
    function router() external view returns (address);
    function snapper() external view returns (address);
    function platformSupply() external view returns (address);
}

/// @title PadLaunchArm - pad v3.2's launch-time arming, run AS the launchpad (linked library, DELEGATECALL).
///
/// The successor of `LaunchTokenDeployer.arm` for `Launchpad` (pad v3.2, owner decisions 2026-10-17). A NEW
/// library rather than an edit of that one because `LaunchTokenDeployer` is also linked into the Arc launchers,
/// whose release is frozen; its bytes stay exactly as they were.
///
/// Two differences from `LaunchTokenDeployer.arm`, both for `Launchpad`'s EIP-170 budget and the 1% rule:
///   1. It takes TWO arguments (`token`, `curve`) instead of seven. Everything else it needs is the pad's own
///      public state, which it reads by calling the pad's getters on `address(this)` - the pad itself, since a
///      delegated frame runs in the pad's account. Passing three immutables and three storage fields from the
///      pad cost ~150 bytes of its runtime; reading them here costs the pad nothing.
///   2. THE PLATFORM'S SUPPLY CUT. `PlatformSupply.take` stamps the launch and names the amount and the
///      destination (itself for a CURVE launch - held until graduation - or the platform's supply recipient for
///      a direct one), and this frame sends it out of the pad's freshly minted supply, before any curve, pool or
///      opening buy can run. Nothing is exempted for it.
///
/// Same immutability argument as `LaunchTokenDeployer`: the address is resolved by the linker and baked into the
/// pad's bytecode; there is no setter. It declares no state, so the delegated frame writes none of the pad's.
library PadLaunchArm {
    /// Same NAME (so the same selector) as `Launchpad.Cfg` / `LaunchTokenDeployer.Cfg`.
    error Cfg();

    /// @notice Deploy the pad's `PlatformSupply`, AS the pad (so the pad is its `pad()`), from the pad's
    /// constructor. Its creation code lives here, not in the pad's initcode. The initial supply recipient is
    /// the pad's deployer (`msg.sender` survives the DELEGATECALL).
    function deployVault() public returns (address) {
        return address(new PlatformSupply(msg.sender));
    }

    /// @notice The token's launch-time policy plus the platform's supply cut, armed AS the pad.
    /// The cut is PAID to the platform's supply recipient in the launch tx for EVERY launch, curve or direct
    /// (owner rule 2026-10-29: "0.5% of supply to the platform in the launch tx on every pad"). On a curve the
    /// pad counts it as already sold: the curve's remaining supply is read off its virtual token reserve, so
    /// buyers still buy exactly CURVE_SUPPLY (plus whatever of the cut was sold back) and every sell is paid
    /// out of the launch's real base only (`Launchpad._curveSell` caps it).
    /// @param curve true for a CURVE launch: the part of the 1% maximum the stamp did not take (1% - cut, 0.5%
    /// at the default) is burned here too, so the pad holds exactly TOTAL - 1% and the graduation pool's token
    /// side stays GRAD_LP_SUPPLY whatever the stamp - no spare tokens at graduation for a venue to pair a
    /// donation against. (That surplus was always burned; this burns it at launch instead of at graduation.)
    /// INK Launcher's dev wallet (owner 2026-12-21: "30% airdrop only for dev", "i am the dev") and its share.
    address internal constant DEV_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;
    uint16 internal constant DEV_SUPPLY_BPS = 3000;
    event DevSupplyTaken(address indexed token, address indexed to, uint256 amount);

    function arm(address token, bool curve) public {
        IArmPad pad = IArmPad(address(this));
        LaunchToken t = LaunchToken(token);
        address fr = pad.feeRecipient();
        uint16 feeBps = pad.tokenFeeBps();
        // THE PLATFORM FEE, stamped and asserted - verbatim `LaunchTokenDeployer.arm`.
        t.setPolicy(fr, feeBps, pad.launchCountWindow());
        if (!(t.platformFeeBps() == feeBps && t.platformRecipient() == fr)) revert Cfg();
        t.setExempt(pad.locker(), true); // fee collection must not be taxed
        address router = pad.router();
        if (router != address(0)) {
            t.setExempt(router, true); // keeps v3 sells exact
            // On a Uniswap-v4 chain the router is the PadV4Venue; its PoolManager holds every pool's tokens.
            (bool ok, bytes memory r) = router.staticcall(abi.encodeWithSignature("poolManager()"));
            if (ok && r.length >= 32) t.setLimitExempt(abi.decode(r, (address)), true);
        }
        t.setLimitExempt(pad.snapper(), true); // cap-exempt only, never tax-exempt

        // ── 0.5% (owner-settable 0..1%) OF SUPPLY TO THE PLATFORM, PAID NOW (owner rules 2026-10-17, 2026-10-29) ──
        PlatformSupply ps = PlatformSupply(pad.platformSupply());
        (uint256 amount, address to) = ps.take(token, false);
        if (amount != 0 && !t.transfer(to, amount)) revert Cfg();
        if (curve) {
            uint256 spare = (ps.TOTAL_SUPPLY() * ps.MAX_PLATFORM_SUPPLY_BPS()) / 10000 - amount;
            if (spare != 0 && !t.transfer(0x000000000000000000000000000000000000dEaD, spare)) revert Cfg();
        } else if (msg.sender == DEV_WALLET) {
            // ── INK Launcher (owner 2026-12-21): THE DEV'S OWN LAUNCHES KEEP 30% OF SUPPLY, for his private sale ──
            // Only a pool launch sent straight from the dev's wallet (this runs AS the pad, so msg.sender is the
            // wallet that called it; a launch through the bundler or any other contract gets nothing). The 30%
            // goes to that wallet in this transaction, before the pool is seeded: the pool opens on the rest at
            // the same price (the opening price is set against the whole supply), and nothing is held back.
            uint256 dev = (ps.TOTAL_SUPPLY() * DEV_SUPPLY_BPS) / 10000;
            if (!t.transfer(DEV_WALLET, dev)) revert Cfg();
            emit DevSupplyTaken(token, DEV_WALLET, dev);
        }
    }
}
