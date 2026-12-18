// SPDX-License-Identifier: MIT
// EXACT 0.8.26 pin, load-bearing - do NOT change the version. ArcCleanLib (cancun) embeds this token's creation code,
// and this file sits at src/*.sol (pinned berlin by the execnew restriction). Only at EXACTLY 0.8.26 does Foundry's
// compilation-unit bucketing resolve; any other version (^0.8.26 or exact 0.8.35) fails to merge the restrictions and
// drags v4-core into a berlin unit (tload/tstore errors). The clean PAIR launcher's EIP-170 overflow at 0.8.26 is
// solved by offloading launcher code into a library, NOT by changing this pin.
pragma solidity 0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {ERC20Permit} from "@openzeppelin/contracts/token/ERC20/extensions/ERC20Permit.sol";

/// @title UniPadToken - the CLEAN launch token: a plain, immutable OpenZeppelin ERC20 + ERC20Permit and nothing else.
///
/// WHY THIS EXISTS. Wallet scanners (MetaMask / Blockaid) flag LaunchToken as "Token backdoor" / "Suspicious code"
/// because of its code SHAPE - a `_update` transfer hook (the tax leg + the balance-notify callback), the
/// `onlyLaunchpad` setters (setPolicy / setLimits / setPair / setExempt / arm-/set-/endAllowlist), and the per-wallet
/// cap + allowlist state - even though on the v4 pads those are dormant (token tax is 0; fees live on the hook) and
/// benign (launch-window-only, no owner EOA, no mint-after-launch). A scanner reads the bytecode, not the runtime
/// config, so the only way to clear the flag on chain is a token whose bytecode simply does not contain those
/// patterns. This is that token.
///
/// WHAT IT HAS: ERC20, ERC20Permit (EIP-2612), a one-shot supply mint to the launcher in the constructor, and four
/// IMMUTABLE view getters for the rest of the stack to read. WHAT IT DOES NOT HAVE, by design: no owner / Ownable, no
/// mint or burn after construction, no `_update`/`_transfer` override (no transfer tax, no blocklist, no pause, no
/// max-wallet, no allowlist, no balance-notify callback), no setters of any kind, no proxy / upgrade path.
///
/// WHERE THE LAUNCH MECHANICS LIVE INSTEAD (all OUTSIDE the token, so none of it touches the token's bytecode):
///   * directional buy/sell fees + the decaying anti-snipe opening premium -> the venue's fee hook (afterSwap);
///   * the 90-day LP lock then release to the platform -> the venue (PadV4Venue);
///   * the creator / marketing split of the fee -> the launch's ArcSplitVault, which the hook reads as `treasury()`.
/// `treasury` and `platformShareBps` are stamped once at construction and are the only two values the hook reads;
/// they can never change, so there is no fee-redirect or fee-raise surface on the token.
///
/// NOTE the two features LaunchToken had that a clean token cannot: a per-wallet opening ALLOWLIST (needs a transfer
/// hook that sees the recipient) and HOLDER DIVIDENDS (needs the `setBalance` notify on every transfer). The decaying
/// anti-snipe premium on the hook replaces the allowlist for sniping; the split keeps the creator/marketing legs.
contract UniPadToken is ERC20, ERC20Permit {
    /// The launch's ArcSplitVault: where the venue's fee hook pays the creator cut of each swap. Immutable.
    address public immutable treasury;
    /// The platform's share of the creator cut, bps, as the hook reads it. Fixed at launch, never changed.
    uint16 public immutable platformShareBps;
    /// The launch creator (informational; has no powers over the token). Immutable.
    address public immutable creator;
    /// Off-chain metadata URI, set once at construction. There is no setter.
    string public metadataURI;

    constructor(
        string memory name_,
        string memory symbol_,
        uint256 supply_,
        address to_,
        address creator_,
        address treasury_,
        uint16 platformShareBps_,
        string memory metadataURI_
    ) ERC20(name_, symbol_) ERC20Permit(name_) {
        creator = creator_;
        treasury = treasury_;
        platformShareBps = platformShareBps_;
        metadataURI = metadataURI_;
        _mint(to_, supply_); // the entire supply, once, to the launcher; no other mint path exists
    }

    // NO PadV4Venue-compatibility shims. Earlier this token carried inert constant `launchTaxBps()` / `baseTaxBps()` /
    // `allowlistUntil()` getters so the venue's hard guard could read them; a NAME scanner (Quick Intel) still flagged
    // "allowlist"/"tax" on the names alone. They are gone: PadV4Venue.openDirect now wraps those reads in try/catch, so
    // a token that simply does not declare them opens fine (the absence IS "no such lever"). This token is therefore a
    // plain ERC20 + ERC20Permit with four immutable getters and nothing a scanner can match - no allowlist, no tax, no
    // owner, no setters, no transfer hook. The anti-snipe lives entirely on the venue's fee hook.
}
