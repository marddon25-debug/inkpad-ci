// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev The pad's `getLaunch` view, mirrored field for field (enums as uint8, ABI-identical) so this
/// file does not import `Launchpad` (which imports the library that deploys this contract).
struct PSLaunchView {
    uint8 mode;
    uint8 category;
    uint8 lpMode;
    address quote;
    uint16 baseTaxBps;
    uint16 launchTaxBps;
    uint32 launchTaxDuration;
    uint64 unlockTime;
    bool graduated;
    bool gradV2;
    address pool;
    int24 tickLower;
    int24 tickUpper;
    uint256 virtualBase;
    uint256 virtualToken;
    uint256 realBase;
    address vault;
}

interface IPSPad {
    function admin() external view returns (address);
    function feeRecipient() external view returns (address);
    function getLaunch(address token) external view returns (PSLaunchView memory);
}

/// @title PlatformSupply - pad v3.2's "1% OF SUPPLY TO THE PLATFORM" (owner decision 2026-10-17), per pad.
///
/// Every launch on the pad - curve, direct (v4 `openDirect` / v3 pool), `launchAndBuy`, bundles, presales:
/// every entry point creates its token through `Launchpad._deployToken` - hands `platformSupplyBps` of TOTAL
/// supply (default 1%, owner-settable 0..1% IN EITHER DIRECTION for FUTURE launches) out of the supply in the
/// launch transaction, BEFORE the curve, the pool or any opening buy can run. The rate a launch was created
/// with is STAMPED here (`platformSupplyOf`) and no later setter call can reach it.
///
/// ── WHERE IT GOES ─────────────────────────────────────────────────────────────────
/// DIRECT launch (no curve): straight to `supplyRecipient` in the launch tx.
/// CURVE launch, owner decision (a) "hold until graduation": HELD IN THIS CONTRACT (`heldOf`). Nothing here
/// can move it until the pad reports the launch `graduated`; then `release(token)` - permissionless, and it
/// only ever pays `supplyRecipient` - frees it. The v2 `CurveGraduator` calls `release` itself at the end of
/// a successful migration; on a Uniswap-v4 chain (`PadV4Venue`, frozen) anyone calls it after graduation. A
/// curve that never graduates keeps its cut held here for good: it can neither be transferred nor sold into
/// the curve (which only pays out of its own CURVE_SUPPLY accounting).
///
/// ── NO EXEMPTION ─────────────────────────────────────────────────────────────────
/// `supplyRecipient` is deliberately NOT the pad's `feeRecipient`: the token makes its platform fee bucket
/// tax- and limit-exempt (`LaunchToken.setPolicy`), so paying the cut there would hand the platform tax-free
/// sells of it. A separate address holds no exemption on any token - creator tax, the platform fee, the
/// anti-snipe premium, max-buy and wallet/sell caps all apply to it like any holder - and neither does this
/// contract (no token is told to exempt it).
///
/// ── WHY A SEPARATE CONTRACT ──────────────────────────────────────────────────────────
/// `Launchpad` is pressed against EIP-170. It is deployed by the pad's own constructor (through the linked
/// `PadLaunchArm` library, so its creation code is in neither the pad's runtime nor its initcode), and the
/// stamp/hold logic runs in that library as the pad. The pad only carries the address (`platformSupply()`).
contract PlatformSupply {
    using SafeERC20 for IERC20;

    /// Mirrors `Launchpad.TOTAL_SUPPLY` (fixed tokenomics: every launch mints exactly this).
    uint256 public constant TOTAL_SUPPLY = 1_000_000_000 ether;
    /// Hard cap on the cut: 1% of supply.
    uint16 public constant MAX_PLATFORM_SUPPLY_BPS = 100;
    /// The rate a new pad starts at: 0.5% of supply, paid IN THE LAUNCH TX on every launch (owner rule
    /// 2026-10-29). Since then `PadLaunchArm` never asks to hold: curve launches pay at once too, and the
    /// curve counts the cut as already sold (see `Launchpad._curveBuy`). `heldOf` / `release` remain for the
    /// interface and stay 0 / no-op on this pad.
    uint16 public constant DEFAULT_PLATFORM_SUPPLY_BPS = 50;

    address public immutable pad;
    /// The rate FUTURE launches are stamped with (bps of TOTAL supply), 0..MAX_PLATFORM_SUPPLY_BPS.
    uint16 public platformSupplyBps;
    /// Where every cut is paid (direct launches at once, curve launches at release). Never the fee recipient.
    address public supplyRecipient;
    /// token => the rate it was launched with (stamped once, never rewritten).
    mapping(address => uint16) public platformSupplyOf;
    /// token => whether the launch was stamped (distinguishes a 0-bps launch from an unknown token).
    mapping(address => bool) public stamped;
    /// token => the cut still held for a curve launch that has not graduated (0 after release).
    mapping(address => uint256) public heldOf;

    event PlatformSupplyBpsSet(uint16 oldBps, uint16 newBps);
    event PlatformSupplyTaken(address indexed token, address indexed to, uint256 amount, uint16 bps);
    event PlatformSupplyReleased(address indexed token, address indexed to, uint256 amount);
    event SupplyRecipientSet(address oldRecipient, address newRecipient);

    error NotAdmin();
    error NotPad();
    error BadBps();
    error BadRecipient();
    error Stamped();
    error NotGraduated();

    /// @param recipient_ the initial `supplyRecipient` (the pad's deployer: `PadLaunchArm.deployVault` passes
    /// the pad constructor's `msg.sender`). Deployed BY the pad (msg.sender), which has no code yet, so nothing
    /// here may call it.
    constructor(address recipient_) {
        if (recipient_ == address(0)) revert BadRecipient();
        pad = msg.sender;
        supplyRecipient = recipient_;
        platformSupplyBps = DEFAULT_PLATFORM_SUPPLY_BPS; // 0.5% by default (owner rule 2026-10-29)
        emit PlatformSupplyBpsSet(0, DEFAULT_PLATFORM_SUPPLY_BPS);
        emit SupplyRecipientSet(address(0), recipient_);
    }

    modifier onlyAdmin() {
        if (msg.sender != IPSPad(pad).admin()) revert NotAdmin();
        _;
    }

    /// @notice Pad admin: set the rate FUTURE launches are stamped with, 0..1%, up or down. Existing launches
    /// keep their stamp.
    function setPlatformSupplyBps(uint16 bps) external onlyAdmin {
        if (bps > MAX_PLATFORM_SUPPLY_BPS) revert BadBps();
        emit PlatformSupplyBpsSet(platformSupplyBps, bps);
        platformSupplyBps = bps;
    }

    /// @notice Pad admin: where the platform's cut is paid. Never zero, never the pad's `feeRecipient` (see the
    /// NO EXEMPTION note). Applies to every later payment, including the release of cuts already held.
    function setSupplyRecipient(address r) external onlyAdmin {
        if (r == address(0) || r == IPSPad(pad).feeRecipient()) revert BadRecipient();
        emit SupplyRecipientSet(supplyRecipient, r);
        supplyRecipient = r;
    }

    /// @notice The pad (as `PadLaunchArm.arm`, in the launch tx, once per token): stamp the launch and say how
    /// much to send where. The pad sends `amount` to `to` immediately after this returns.
    /// @param hold true for a CURVE launch: the cut is held here until graduation.
    function take(address token, bool hold) external returns (uint256 amount, address to) {
        if (msg.sender != pad) revert NotPad();
        if (stamped[token]) revert Stamped();
        stamped[token] = true;
        uint16 bps = platformSupplyBps;
        platformSupplyOf[token] = bps;
        amount = (TOTAL_SUPPLY * bps) / 10000;
        if (hold) {
            to = address(this);
            heldOf[token] = amount;
        } else {
            to = supplyRecipient;
        }
        emit PlatformSupplyTaken(token, to, amount, bps);
    }

    /// @notice Release a GRADUATED curve launch's held cut to `supplyRecipient`. Permissionless (it can only
    /// ever pay the platform's recipient); a no-op returning 0 when nothing is held; refused before graduation.
    function release(address token) external returns (uint256 amount) {
        amount = heldOf[token];
        if (amount == 0) return 0;
        if (!IPSPad(pad).getLaunch(token).graduated) revert NotGraduated();
        heldOf[token] = 0;
        address to = supplyRecipient;
        IERC20(token).safeTransfer(to, amount);
        emit PlatformSupplyReleased(token, to, amount);
    }
}
