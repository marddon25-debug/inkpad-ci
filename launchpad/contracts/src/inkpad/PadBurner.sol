// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

interface IBurnPad {
    function admin() external view returns (address);
    function router() external view returns (address);
    function vaultOf(address token) external view returns (address);
    function quoteOf(address token) external view returns (address);
    function buy(address token, uint256 amountIn, uint256 minOut, uint256 deadline) external returns (uint256);
}

interface IBurnVault {
    function creator() external view returns (address);
    function marketing() external view returns (address);
    function distribute() external;
}

interface IBurnVenue {
    function quoteOf(address token) external view returns (address);
    function positionOf(address token) external view returns (int24, int24, uint128 liquidity, uint64, bool);
    function buy(address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline) external returns (uint256);
}

/// @title PadBurner - buyback and burn, and the marketing wallet, for ONE launch's creator tax.
///
/// A launch's RewardsVault pays a share of the creator tax to its `marketing` address. Name THIS contract as that
/// address and the share is split once more here: `burnBps` of it buys the launch token back and burns it (tokens
/// already held are burned directly), the rest is forwarded to the creator's marketing wallet.
///
/// WHO CAN RUN IT. `run` performs a market buy, and the pool has no price oracle, so the caller's `minOut` is the
/// only slippage protection: a permissionless `run` would let anyone pick the block and sandwich the buyback. It is
/// therefore limited to the token's creator (manual, any time) and, when the creator switched `auto` on, the
/// platform's keeper or the pad admin (at most once per `AUTO_INTERVAL`).
///
/// WHAT IT CANNOT DO. No owner beyond the launch's creator (read live from the vault, so it follows a creator
/// handover). The launch token and its pair coin held here can only be burned / spent on a buyback, or forwarded to
/// the marketing wallet, in the proportions set; `sweep` (creator only) reaches other assets sent here by mistake,
/// never those two. Burned tokens go to 0x…dEaD, which the launch token treats as burned (excluded from limits and
/// dividends).
///
/// WHAT IT TRUSTS. The pool it buys on and the pair coin are fixed when the burner is created, so a later change of
/// the pad's router cannot point a buyback at another contract. The burner measures what reached the burn address
/// itself: a buy that takes pair coin and delivers less than `minOut` (or nothing) reverts the whole run.
///
/// WHAT THE CREATOR CONTROLS. The split is the creator's and applies to what is already here: setting `burnBps` to 0
/// sends everything, including a burn share carried over from an earlier run, to the marketing wallet. Nothing here
/// promises holders a fixed burn.
contract PadBurner {
    using SafeERC20 for IERC20;

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint64 public constant AUTO_INTERVAL = 1 days;

    address public immutable factory;
    IBurnPad public immutable pad;
    address public immutable token;
    IBurnVault public immutable vault;
    /// The pool the buyback runs on once the launch has liquidity there, and the launch's pair coin: both fixed at
    /// creation (the pad's router then; the pad's own record of the pair coin).
    IBurnVenue public immutable venue;
    IERC20 public immutable quote;

    /// Where the non-burned part goes.
    address public marketingWallet;
    /// Share of everything arriving here that is bought back / burned, in bps (0..10000).
    uint16 public burnBps;
    /// Creator opt-in: the platform keeper may run it once a day.
    bool public auto_;
    uint64 public lastRun;
    /// Cumulative, for the token page.
    uint256 public burnedTotal;
    uint256 public quoteSpentTotal;
    /// Pair coin that belongs to the burn share and was not spent yet (the pool took less, or the buy failed). It is
    /// spent first by the next run and is never split again, so it cannot drift to the marketing wallet.
    uint256 public burnCarry;
    uint256 private _lock = 1;

    event Configured(address marketingWallet, uint16 burnBps, bool auto_);
    event Ran(address indexed by, uint256 tokensBurned, uint256 quoteSpent, uint256 tokensToMarketing, uint256 quoteToMarketing);

    error NotCreator();
    error NotAllowed();
    error TooSoon();
    error BadConfig();
    error Locked();
    error NoFloor();
    error Slippage();
    error NotSweepable();

    /// No constructor arguments, so the creation code is the same for every launch and the address depends only on
    /// the factory and the salt: the creator can name it before the token exists. The settings are read back from
    /// the factory, which holds them for the length of this one deployment.
    constructor() {
        factory = msg.sender;
        (IBurnPad pad_, address token_, address marketingWallet_, uint16 burnBps_, bool autoOn) = IBurnerFactory(msg.sender).pending();
        pad = pad_;
        token = token_;
        vault = IBurnVault(pad_.vaultOf(token_));
        venue = IBurnVenue(pad_.router());
        quote = IERC20(pad_.quoteOf(token_));
        _configure(marketingWallet_, burnBps_, autoOn);
    }

    modifier lock() {
        if (_lock != 1) revert Locked();
        _lock = 2;
        _;
        _lock = 1;
    }

    function creator() public view returns (address) {
        return vault.creator();
    }

    function configure(address marketingWallet_, uint16 burnBps_, bool autoOn) external {
        if (msg.sender != creator()) revert NotCreator();
        _configure(marketingWallet_, burnBps_, autoOn);
    }

    function _configure(address m, uint16 b, bool a) private {
        // a part that is not burned needs somewhere to go; DEAD / this contract as the wallet would strand or loop it
        if (b > 10000 || (b < 10000 && (m == address(0) || m == address(this) || m == DEAD))) revert BadConfig();
        marketingWallet = m;
        burnBps = b;
        auto_ = a;
        emit Configured(m, b, a);
    }

    /// @notice Share out what the vault owes, then burn / buy back `burnBps` of what is here and forward the rest.
    /// @param minOut the least tokens the buyback must burn. The keeper and the pad admin must pass a floor above 0
    /// whenever there is pair coin to spend; the creator may pass 0.
    ///
    /// A buyback that fails (the curve's opening limit, a pool with nothing to sell, the floor not met) does not
    /// block the rest: the marketing wallet is still paid and the burn share waits in `burnCarry` for the next run.
    function run(uint256 minOut) external lock returns (uint256 tokensBurned, uint256 quoteSpent) {
        bool isCreator = msg.sender == creator();
        if (!isCreator) {
            if (!auto_ || !(msg.sender == pad.admin() || msg.sender == IBurnerFactory(factory).keeper())) revert NotAllowed();
            if (block.timestamp < uint256(lastRun) + AUTO_INTERVAL) revert TooSoon();
        }
        lastRun = uint64(block.timestamp);
        // pull the pending split in (permissionless on the vault). A vault that cannot distribute right now must not
        // block burning what is already here.
        try vault.distribute() {} catch {}

        IERC20 tok = IERC20(token);
        uint256 tBal = tok.balanceOf(address(this));
        uint256 qBal = quote.balanceOf(address(this));
        uint256 carry = burnCarry > qBal ? qBal : burnCarry;
        uint256 tBurn = (tBal * burnBps) / 10000;
        // the carried burn share is spent whole; only what arrived since is split
        uint256 qBurn = burnBps == 0 ? 0 : carry + ((qBal - carry) * burnBps) / 10000;
        // marketing's part of the pair coin is fixed BEFORE the buyback
        uint256 qMkt = qBal - qBurn;

        if (qBurn > 0) {
            if (!isCreator && minOut == 0) revert NoFloor();
            uint256 deadBefore = tok.balanceOf(DEAD);
            (,, uint128 liq,,) = venue.positionOf(token);
            if (liq > 0) {
                // graduated (or a direct launch): buy on the pool, delivered straight to the burn address
                quote.forceApprove(address(venue), qBurn);
                try venue.buy(token, qBurn, minOut, DEAD, block.timestamp) returns (uint256) {} catch {}
                quote.forceApprove(address(venue), 0);
            } else {
                // still on the curve: buy from the pad, then burn what arrived
                uint256 had = tok.balanceOf(address(this));
                quote.forceApprove(address(pad), qBurn);
                try pad.buy(token, qBurn, minOut, block.timestamp) returns (uint256) {} catch {}
                quote.forceApprove(address(pad), 0);
                uint256 got = tok.balanceOf(address(this)) - had;
                if (got > 0) tok.safeTransfer(DEAD, got);
            }
            // count what really left and what really reached the burn address: neither the pool's return value nor
            // its own slippage check is relied on
            uint256 qNow = quote.balanceOf(address(this));
            quoteSpent = qBal > qNow ? qBal - qNow : 0;
            if (quoteSpent > qBurn) quoteSpent = qBurn;
            tokensBurned = tok.balanceOf(DEAD) - deadBefore;
            if (quoteSpent > 0 && (tokensBurned == 0 || tokensBurned < minOut)) revert Slippage();
            burnCarry = qBurn - quoteSpent;
        } else {
            burnCarry = 0;
        }
        if (tBurn > 0) {
            tok.safeTransfer(DEAD, tBurn);
            tokensBurned += tBurn;
        }
        uint256 tMkt = tBal - tBurn;
        if (tMkt > 0) tok.safeTransfer(marketingWallet, tMkt);
        if (qMkt > 0) quote.safeTransfer(marketingWallet, qMkt);
        burnedTotal += tokensBurned;
        quoteSpentTotal += quoteSpent;
        emit Ran(msg.sender, tokensBurned, quoteSpent, tMkt, qMkt);
    }

    /// @notice Recover an asset sent here by mistake. Creator only, and never the launch token or its pair coin:
    /// those two only ever leave through `run`.
    function sweep(address asset, address to) external lock {
        if (msg.sender != creator()) revert NotCreator();
        if (asset == token || asset == address(quote) || to == address(0)) revert NotSweepable();
        IERC20(asset).safeTransfer(to, IERC20(asset).balanceOf(address(this)));
    }
}

interface IBurnerFactory {
    function keeper() external view returns (address);
    function pending() external view returns (IBurnPad pad, address token, address marketingWallet, uint16 burnBps, bool autoOn);
}

/// @title PadBurnerFactory - one PadBurner per launch, at an address the creator can name BEFORE the launch.
///
/// `predict(creator, salt)` is where `create` will put the burner, whatever the token turns out to be. The creator
/// launches with that address as the launch's marketing wallet, then calls `create` once: tax that arrived in between
/// is already sitting at the address. `create` refuses unless the caller is the launch's creator and the launch's
/// vault really pays this address, so nobody can occupy another creator's burner address or bind it to another token.
contract PadBurnerFactory {
    IBurnPad public immutable pad;
    /// The platform's keeper for creators who switched auto on. Set by the pad admin; it can only call `run`.
    address public keeper;
    mapping(address => address) public burnerOf; // token => its burner

    struct Pending {
        address token;
        address marketingWallet;
        uint16 burnBps;
        bool autoOn;
    }
    /// The settings of the burner being deployed right now (read by its constructor), empty otherwise.
    Pending private _pending;

    function pending() external view returns (IBurnPad, address, address, uint16, bool) {
        Pending memory q = _pending;
        return (pad, q.token, q.marketingWallet, q.burnBps, q.autoOn);
    }

    event Created(address indexed token, address indexed creator, address burner);
    event KeeperSet(address keeper);

    error NotCreator();
    error NotAdmin();
    error NotMarketing();
    error NoVault();

    constructor(IBurnPad pad_) {
        pad = pad_;
    }

    function setKeeper(address k) external {
        if (msg.sender != pad.admin()) revert NotAdmin();
        keeper = k;
        emit KeeperSet(k);
    }

    function _salt(address creator_, bytes32 salt) private pure returns (bytes32) {
        return keccak256(abi.encode(creator_, salt));
    }

    /// @notice Where `create`, sent by `creator_` with this `salt`, deploys the burner: the same address whatever
    /// the token and the settings turn out to be, so it can be named as the marketing wallet in the launch itself.
    function predict(address creator_, bytes32 salt) public view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), _salt(creator_, salt), keccak256(type(PadBurner).creationCode))))));
    }

    /// @notice Deploy the launch's burner. The caller must be the launch's creator, and the launch's vault must
    /// already pay the address this deploys to (set at launch, or with the vault's `setMarketing`).
    function create(address token, bytes32 salt, address marketingWallet, uint16 burnBps, bool autoOn) external returns (address burner) {
        address v = pad.vaultOf(token);
        if (v == address(0)) revert NoVault();
        if (IBurnVault(v).creator() != msg.sender) revert NotCreator();
        _pending = Pending(token, marketingWallet, burnBps, autoOn);
        burner = address(new PadBurner{salt: _salt(msg.sender, salt)}());
        delete _pending;
        if (IBurnVault(v).marketing() != burner) revert NotMarketing();
        burnerOf[token] = burner;
        emit Created(token, msg.sender, burner);
    }
}
