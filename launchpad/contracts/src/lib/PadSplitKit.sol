// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {PoolSnapper} from "../PoolSnapper.sol";
import {TimelockLocker} from "../TimelockLocker.sol";
import {PadLaunchArm} from "./PadLaunchArm.sol";

/// @dev The pad's own public getters this library reads, AS the pad (a self-STATICCALL).
interface IKitPad {
    function admin() external view returns (address);
    function feeRecipient() external view returns (address);
    function snapper() external view returns (address);
    function locker() external view returns (address);
    function platformSupply() external view returns (address);
}

/// @title PadSplitKit - the second half of a `LaunchpadSplit` deployment, run AS the pad (linked library,
/// DELEGATECALL).
///
/// `Launchpad`'s constructor creates three children (PoolSnapper, TimelockLocker, PlatformSupply) and the whole
/// CREATE costs ~10.7M gas. A chain whose block holds less than that (DogeOS: 10M) can never mine it. The
/// children cannot simply be deployed first by the deployer: the snapper and the vault take their pad from
/// `msg.sender`, so the pad itself has to be the one that creates them.
///
/// So `LaunchpadSplit`'s constructor creates nothing and records the three addresses its first three CREATEs
/// WILL land on (a contract's nonce starts at 1, EIP-161), and this library performs those three CREATEs in a
/// second transaction, as the pad, in the standard constructor's order. Their creation code lives here, in
/// neither the pad's runtime (EIP-170) nor its initcode.
///
/// What makes it safe rather than merely convenient:
///   - ONE-SHOT WITHOUT A FLAG. The addresses are derived from the pad's nonces 1, 2, 3. A second call, or a
///     call after anything else made the pad CREATE, lands on other addresses and reverts `Cfg`.
///   - NOTHING WORKS IN BETWEEN. Until this runs the children hold no code, and every launch path calls the
///     vault (`PadLaunchArm.arm` -> `PlatformSupply.take`), so every launch reverts - and a reverted launch
///     gives back the nonce its token CREATE took, so it cannot shift the three addresses either.
///   - SAME ARGUMENTS AS THE STANDARD CONSTRUCTOR. The caller must be the pad's admin (its deployer), who
///     becomes the locker's platform owner and the vault's first supply recipient, exactly as `msg.sender`
///     does in `Launchpad`'s constructor; the creator LP fee is the pad's own immutable, not an argument a
///     later caller could change.
library PadSplitKit {
    /// Same NAMES (so the same selectors) as `Launchpad.NotAdmin` / `Launchpad.Cfg`.
    error NotAdmin();
    error Cfg();

    function build(uint16 creatorLpFeeBps) public {
        IKitPad pad = IKitPad(address(this));
        if (msg.sender != pad.admin()) revert NotAdmin();
        // CREATE nonces 1, 2, 3: the order `Launchpad._children` uses.
        address s = address(new PoolSnapper());
        address l = address(new TimelockLocker(address(this), pad.feeRecipient(), creatorLpFeeBps, msg.sender));
        address v = PadLaunchArm.deployVault();
        if (s != pad.snapper() || l != pad.locker() || v != pad.platformSupply()) revert Cfg();
    }
}
