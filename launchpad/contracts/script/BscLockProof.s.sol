// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import "forge-std/console2.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {CurveGraduator} from "../src/CurveGraduator.sol";
import {PlatformLocker} from "../src/PlatformLocker.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {V2LpLocker} from "../src/v2/V2LpLocker.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface IWBNB {
    function deposit() external payable;
    function approve(address, uint256) external returns (bool);
    function transfer(address, uint256) external returns (bool);
}

interface IV2Pair {
    function mint(address to) external returns (uint256 liquidity);
    function totalSupply() external view returns (uint256);
    function balanceOf(address) external view returns (uint256);
    function transfer(address, uint256) external returns (bool);
    function token0() external view returns (address);
    function getReserves() external view returns (uint112, uint112, uint32);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

/// @notice A stand-in LP token, used by EXACTLY ONE fixture: the under-collateralised lock.
///
/// WHAT IS REAL AND WHAT IS STAGED, because a test double on a proof harness is worth
/// nothing unless the line is drawn. The locker under test is the REAL `V2LpLocker`, holding
/// a real registration made through its real `register`, and `secured` is its own arithmetic
/// over its own books. The only thing standing in is the held token, and it stands in for one
/// property a PancakeSwap pair does not have: a balance that can go DOWN without the holder
/// moving it. That is not a contrivance - it is the exact hazard `V2LpLocker`'s header calls
/// out ("what makes `isSecured` mean something"), and a locker that custodies whatever LP
/// token a launch hands it can be pointed at an upgradeable or admin-controlled one.
///
/// It cannot be staged any other way. `_register` refuses a promise the balance does not
/// already cover, and the only path that reduces a real pair balance is `unlock`, which sets
/// `withdrawn` - and the page's alarm is `!withdrawn && !secured`, so the one reachable route
/// to an unbacked lock is the one route that suppresses the thing being proven. Cheatcodes
/// are not an option either: `forge script --broadcast` replays recorded TRANSACTIONS, and a
/// `vm.store` never reaches the node the app then reads from.
contract SeizableLp {
    string public constant name = "Seizable LP";
    string public constant symbol = "SLP";
    uint8 public constant decimals = 18;
    address public immutable token0;
    address public immutable token1;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);

    constructor(address t0, address t1) {
        token0 = t0;
        token1 = t1;
    }

    function mint(address to, uint256 v) external {
        totalSupply += v;
        balanceOf[to] += v;
        emit Transfer(address(0), to, v);
    }

    /// The staged event: LP leaves the locker without the locker having moved it.
    function seize(address from, uint256 v) external {
        balanceOf[from] -= v;
        totalSupply -= v;
        emit Transfer(from, address(0), v);
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        return true;
    }

    function transferFrom(address f, address t, uint256 v) external returns (bool) {
        if (allowance[f][msg.sender] != type(uint256).max) allowance[f][msg.sender] -= v;
        balanceOf[f] -= v;
        balanceOf[t] += v;
        emit Transfer(f, t, v);
        return true;
    }
}

/// @notice A single-position ERC-721, so the `PlatformLocker` fixture can lock the OTHER kind.
/// `PlatformLocker.lockERC721` pulls with `transferFrom` and then re-reads `ownerOf`, and its
/// `_secured` for an NFT is `ownerOf(tokenId) == address(this)` - all of which this answers
/// honestly. Nothing here stands in for behaviour under test; it exists because a v3 position
/// NFT cannot be conjured on a fork without a mint through the real position manager, and the
/// branch being proven is the app's ("an amount is meaningless for a position"), not the
/// locker's.
contract MockPosition {
    mapping(uint256 => address) public ownerOf;
    mapping(uint256 => address) public getApproved;

    event Transfer(address indexed from, address indexed to, uint256 indexed tokenId);

    function mint(address to, uint256 id) external {
        ownerOf[id] = to;
        emit Transfer(address(0), to, id);
    }

    function approve(address to, uint256 id) external {
        require(ownerOf[id] == msg.sender, "not owner");
        getApproved[id] = to;
    }

    function transferFrom(address from, address to, uint256 id) external {
        require(ownerOf[id] == from, "wrong from");
        require(msg.sender == from || getApproved[id] == msg.sender, "not approved");
        getApproved[id] = address(0);
        ownerOf[id] = to;
        emit Transfer(from, to, id);
    }

    /// `PlatformLocker.lockERC20` probes this to refuse an NFT through the fungible door, and
    /// `lockERC721` does not care. Answering it truthfully is what makes the ERC-721 fixture a
    /// test of the right path.
    function supportsInterface(bytes4 id) external pure returns (bool) {
        return id == 0x80ac58cd || id == 0x01ffc9a7;
    }
}

/// @notice THE FORGERY, ROUND 5: a contract that is not ours, answering the interface `/lock`
/// speaks, with values its author chose.
///
/// It is forty lines because that is all it takes, which is the finding. `?locker=` names the
/// contract the proof card quotes, so every field below is an attacker's copywriting: a real
/// pair address (so the card prints "WBNB / GBURN" off a genuine pool), a large round amount,
/// an unlock date in 2030, `custodial: false` and `secured: true` so the card reaches for its
/// green banner, and an `owner()` that is nobody in particular.
///
/// Nothing about it is detectable by reading it harder. It IS a locker in the sense of
/// answering every question a locker answers; it simply does not hold anything and its
/// `withdraw` is whatever its author wants it to be. That is why the fix is an allow-list
/// against this platform's own deployment record and not a cleverer read.
contract ForgedLocker {
    address public immutable asset;
    address public immutable beneficiary;
    uint256 public immutable amount;
    uint64 public immutable unlockTime;

    struct LockView {
        bool locked;
        bool custodial;
        bool secured;
        bool withdrawable;
        uint8 kind;
        address asset;
        address owner;
        uint256 amount;
        uint256 tokenId;
        uint64 unlockTime;
        address pendingRecipient;
        uint64 pendingReadyAt;
        uint64 pendingExpiresAt;
    }

    constructor(address asset_, address beneficiary_, uint256 amount_, uint64 unlockTime_) {
        asset = asset_;
        beneficiary = beneficiary_;
        amount = amount_;
        unlockTime = unlockTime_;
    }

    /// Answers for EVERY id, which a real locker does not. A forged link does not have to name
    /// an id that exists anywhere.
    function lockInfo(uint256) external view returns (LockView memory v) {
        v = LockView({
            locked: true,
            custodial: false, // the claim the old card printed as "only the beneficiary"
            secured: true, // and the claim that suppressed the not-backed alarm
            withdrawable: false,
            kind: 0,
            asset: asset,
            owner: beneficiary,
            amount: amount,
            tokenId: 0,
            unlockTime: unlockTime,
            pendingRecipient: address(0),
            pendingReadyAt: 0,
            pendingExpiresAt: 0
        });
    }

    function isCustodial(uint256) external pure returns (bool) {
        return false;
    }

    function owner() external pure returns (address) {
        return 0x000000000000000000000000000000000000bEEF;
    }

    function lockFee() external pure returns (uint256) {
        return 0;
    }

    function locksPaused() external pure returns (bool) {
        return false;
    }

    function lockCountOfOwner(address) external pure returns (uint256) {
        return 1;
    }

    function locksOfOwner(address, uint256, uint256) external pure returns (uint256[] memory ids) {
        ids = new uint256[](1);
        ids[0] = 1;
    }
}

/// @notice THE SHAPE THREE SHIPPED CHAINS STILL HAVE: a launch token from before `v2Venue`.
///
/// Measured against the public RPCs, on deployments this app serves today, not imagined:
///   ethereum-sepolia 0xF3A3668b...010B   baseTaxBps() -> 100   v2Venue() -> execution reverted
///   base-sepolia     0x271A99bD...C26f   baseTaxBps() -> 0     v2Venue() -> execution reverted
///
/// `readAuthorities` catches that revert into `v2Venue: null`, and the Sell tax row is meant to
/// answer "unknown" for it. Nothing had ever put a token that reverts in front of the scanner,
/// so on Ethereum Sepolia, Base Sepolia and Robinhood testnet EVERY token took the untested
/// branch: flipping the fallback from "unknown" to "v3" hands all of them a free "0% / ok" and
/// a whole point of the safety score, and all 126 assertions stayed green.
///
/// WHAT IS REAL AND WHAT IS STAGED. Every read the app makes off a token is answered here for
/// real, with the values a launch of that vintage really carries - EXCEPT `v2Venue`, which is
/// absent, because a function that is not there is the entire fixture. It cannot be produced by
/// the real `Launchpad`: `_deploy` does `new LaunchToken(...)` against the current source, so
/// this pad can only ever mint tokens that answer the call.
contract PreV2VenueToken {
    string public constant name = "PreVenue";
    string public constant symbol = "PREV";
    uint8 public constant decimals = 18;
    string public constant metadataURI = "ipfs://lockproof";
    uint256 public constant totalSupply = 1_000_000_000 ether;
    /// 100 bps, the rate the live Ethereum Sepolia launch above actually answers with.
    uint16 public constant baseTaxBps = 100;
    uint16 public constant launchTaxBps = 0;
    uint32 public constant launchTaxDuration = 0;

    address public immutable creator;
    address public immutable launchpad;
    address public immutable pair;
    address public immutable treasury;
    uint64 public immutable launchTime;
    mapping(address => uint256) public balanceOf;
    mapping(address => bool) public taxExempt;

    constructor(address creator_, address pair_) {
        creator = creator_;
        launchpad = msg.sender;
        pair = pair_;
        treasury = creator_;
        launchTime = uint64(block.timestamp);
        // An ordinary 1% dev bag, so the Dev holds row lands on `ok` and the fixture differs
        // from a healthy modern launch in exactly one read.
        balanceOf[creator_] = totalSupply / 100;
        balanceOf[pair_] = totalSupply - totalSupply / 100;
    }

    function currentTaxBps() external pure returns (uint16) {
        return baseTaxBps;
    }

    /// This vintage HAS the anti-snipe view - `v2Venue` landed later - so the window reads as
    /// closed rather than unreadable, and the Buy tax row is priced from the token as usual.
    function antiSnipe() external pure returns (uint16, uint16, uint16, uint256, uint256) {
        return (baseTaxBps, baseTaxBps, 0, 0, 0);
    }
}

/// @notice A pad holding one launch record, so the token above can be SCANNED.
///
/// The struct is `Launchpad.LaunchView` itself, imported from the source of truth rather than
/// re-declared, so this stub cannot drift into a shape no real pad answers with - which is the
/// whole failure `lib/padShape.ts` exists for. Everything the scan reads off a pad is answered:
/// `getLaunch`, `allTokens`, `tradeFeeBps`.
///
/// It stands in for one property and one only: a launch record that points at a token this
/// repo's `Launchpad` cannot mint. The pool it names is a REAL Uniswap v3 pool on the fork, so
/// the price read the summary makes is a real read against a real venue.
contract PreV2VenuePad {
    mapping(address => Launchpad.LaunchView) private _launch;
    address[] private _all;
    uint16 public constant tradeFeeBps = 100;
    address public immutable locker;

    constructor(address locker_) {
        locker = locker_;
    }

    function record(address token, address quote_, address pool_) external {
        Launchpad.LaunchView storage v = _launch[token];
        v.mode = Launchpad.Mode.V3LP;
        v.category = Launchpad.Category.MEME;
        v.lpMode = Launchpad.LpMode.BURN;
        v.quote = quote_;
        v.baseTaxBps = 100;
        v.pool = pool_;
        _all.push(token);
    }

    function getLaunch(address token) external view returns (Launchpad.LaunchView memory) {
        return _launch[token];
    }

    function allTokens(uint256 i) external view returns (address) {
        return _all[i];
    }
}

/// @notice STAGE ONLY, for the /lock proof page. Puts TEN real launches onto a local anvil
/// fork of BNB Chain and writes their addresses to `deployments/bsc-fork-lockproof.json`, so
/// that `script/prove-lock-page.mjs` can drive the app's OWN `readLaunchLock` against them.
///
/// ── THE GRADUATED PAIR (the original three) ──────────────────────────────────────────
///   • a curve that GRADUATED onto a real PancakeSwap pair with LpMode.LOCK - its LP is in
///     the `V2LpLocker` the graduator deployed, which is the case `/lock` was blind to;
///   • the same, with LpMode.BURN - LP at 0x…dEaD, no locker anywhere;
///   • a v2 curve still ON its curve with LpMode.LOCK - LP does not exist yet.
///
/// ── THE SHAPE THE FIRST FOUR FIXTURES DID NOT HAVE ──────────────────────────────────
/// Round 4 found `/lock` rendering the BURNED PROOF CARD over a curve that was still bonding,
/// and the reason it shipped is written above: the un-graduated fixture was a LOCK. `lpMode`
/// is what selects the burn branch, so a LOCK curve could never reach it and 26/26 assertions
/// passed on code that told a buyer "Burned, not locked. Sent to 0x…dEaD. Can withdraw it:
/// nobody" about a launch with no LP. Every branch of that predicate now has a fixture:
///   • a v2 curve still bonding with LpMode.BURN - the exact shape;
///   • THE FORGERY. A second bonding BURN curve whose claimed pair a STRANGER mints LP into
///     out of their own WBNB and their own curve-bought tokens, then sends to 0x…dEaD. The
///     page used to read that balance and print it as this launch's burned position: a number
///     a third party chooses, on the page a creator sends buyers to as evidence;
///   • a v3 curve still bonding with LpMode.BURN - same shape, other venue;
///   • a V3LP launch with LpMode.BURN - the CONTROL for the fix. `Launchpad` gives it a real
///     pool and `graduated` is false for it FOREVER, so it is indistinguishable from a
///     bonding curve on every field except `mode`. It has genuinely burned its position and
///     must keep saying so.
///
/// ── CONTROLS ───────────────────────────────────────────────────────────────────────
///   • a V3LP launch with LpMode.LOCK, in the pad's own `TimelockLocker`;
///   • an UNDER-COLLATERALISED lock in a real `V2LpLocker` - the `!secured` alarm had never
///     been observed firing, and a mutant that deleted it survived the shipped proof.
///
///   pkill -f "anvil --fork-url" ; ~/.foundry/bin/anvil --fork-url https://bsc-rpc.publicnode.com --port 8558 --silent &
///   sleep 20
///   ~/.foundry/bin/forge script script/BscLockProof.s.sol --tc BscLockProof --rpc-url http://127.0.0.1:8558 \
///       --broadcast --private-key 0xac09…ff80 --skip-simulation
///   node script/prove-lock-page.mjs
///
/// A LOCAL ANVIL FORK ONLY. `block.chainid == 56` is not a sufficient guard on a fork, so it
/// also demands the RPC be serving anvil's own default funded accounts. Nothing here may ever
/// touch real BNB.
contract BscLockProof is Script {
    address constant PANCAKE_V2_FACTORY = 0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73;
    address constant WBNB = 0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c;
    address constant UNISWAP_V3_FACTORY_BSC = 0xdB1d10011AD0Ff90774D0C6Bb92e5C5c8b4461F7;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 constant GRAD_LP_SUPPLY = 200_000_000 ether;
    address constant ANVIL_0 = 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266;
    address constant ANVIL_1 = 0x70997970C51812dc3A010C7d01b50e0d17dc79C8;
    /// anvil #0, a publicly known throwaway key that exists in every anvil and nowhere else.
    uint256 constant CREATOR_PK = 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80;
    /// anvil #1, likewise. THE STRANGER: the forgery is only a forgery if the LP at 0x…dEaD
    /// was put there by an account with no relationship to the launch.
    uint256 constant STRANGER_PK = 0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d;
    /// anvil #2. The `PlatformLocker`'s owner, and it has to be a key rather than the
    /// unspendable PLATFORM_OWNER above because one fixture needs the platform to actually USE
    /// its custody power (`announcePlatformWithdrawal` is onlyOwner). Still a different account
    /// from the depositor, which is the whole point of the custody question.
    uint256 constant PLATFORM_PK = 0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a;
    /// The platform owner: the account the lockers answer `owner()` with. A DIFFERENT address
    /// from the creator on purpose - the whole custody question is "can somebody other than
    /// the beneficiary move this", and it cannot be asked when the two are one account.
    address constant PLATFORM_OWNER = 0x0000000000000000000000000000000000009111;

    /// The forgery's ingredients, chosen so the LP figure is a round, obviously-not-ours
    /// number: sqrt(0.4e18 * 1e7e18) = 2000e18, less the pair's 1000-wei MINIMUM_LIQUIDITY.
    /// The page used to print it as "Amount locked  1,999.999999 LP".
    uint256 constant FORGE_WBNB = 0.4 ether;
    uint256 constant FORGE_TOKENS = 10_000_000 ether;

    /// The under-collateralised lock: promise 1,000, then have 400 walk out from under it.
    uint256 constant UNDER_LOCKED = 1_000 ether;
    uint256 constant UNDER_SEIZED = 400 ether;

    /// The standalone `PlatformLocker`'s fixtures. A non-zero fee because the form has to send
    /// one and a zero would let a broken `value:` pass unnoticed.
    uint256 constant PL_FEE = 0.01 ether;
    uint256 constant PL_LOCKED = 250 ether;
    uint256 constant PL_SEIZED = 90 ether;
    uint256 constant PL_TOKEN_ID = 4242;

    /// The forged locker's copywriting. Round numbers, a date far out, and a real pair, so the
    /// card it produces looks exactly like a good one.
    uint256 constant FORGED_LOCK_AMOUNT = 250_000 ether;
    uint64 constant FORGED_LOCK_UNLOCK = 1_899_000_000; // 2030-03-17

    Launchpad pad;
    CurveGraduator grad;

    // Grouped because `run()` otherwise carries thirty-odd addresses to the JSON writer, and
    // a positional argument list that long is how a fixture ends up pointing at the wrong
    // launch without anything failing.
    struct Staged {
        address lockV2;
        address burnV2;
        address youngV2;
        address burnYoungV2;
        address forgedV2;
        address burnYoungV3;
        address lockYoungV3;
        address lockV3;
        address burnV3Lp;
        address underLocker;
        address underLp;
        uint256 forgedLp;
        // round 5
        address platformLocker;
        address forgedLocker;
        address plLp;
        address plUnderLp;
        address plPosition;
        uint256 burnV2OwnLp; // what the LAUNCH burned
        uint256 burnV2StrangerLp; // what a stranger burned into the same pair afterwards
        // round 6: the vintage still live on ethereum-sepolia / base-sepolia / robinhood
        address legacyPad;
        address legacyToken;
        // round 7: a launch INSIDE its anti-snipe window, i.e. one whose live tax and whose
        // posted base tax are different numbers. Every other launch here settles at 200/200,
        // so a surface that published the base rate in place of the live one looked correct
        // on all of them - which is how BLOCKER 7-1 stayed invisible to a green harness.
        address hotTax;
    }

    function run() external {
        require(block.chainid == 56, "not a BNB Chain fork");
        require(ANVIL_0.balance > 1000 ether, "this is not a local anvil fork - refusing to broadcast");
        require(ANVIL_1.balance > 1000 ether, "anvil #1 (the stranger) is not funded - refusing to broadcast");

        Staged memory s;
        vm.startBroadcast(CREATOR_PK);
        address me = vm.addr(CREATOR_PK);

        pad = new Launchpad(
            UNISWAP_V3_FACTORY_BSC, WBNB, address(0xFEE), 100, 0, 5000, address(new VaultFactory()),
            vm.envUint("MIN_CURVE_VIRTUAL_BASE") // required, no default - see DeployMainnet
        );
        grad = new CurveGraduator(address(pad), PANCAKE_V2_FACTORY, GRAD_LP_SUPPLY, PLATFORM_OWNER);
        pad.setGraduator(address(grad));

        IWBNB(WBNB).deposit{value: 60 ether}();
        IWBNB(WBNB).approve(address(pad), type(uint256).max);

        // ── 1. a v2 curve, LOCKED, graduated ──────────────────────────────────────────
        s.lockV2 = _launch("LockedV2", "LOCKV2", Launchpad.Mode.CURVE, Launchpad.LpMode.LOCK);
        pad.buy(s.lockV2, 10 ether, 0, type(uint256).max);
        require(pad.getLaunch(s.lockV2).graduated, "lockV2 did not graduate");
        require(pad.getLaunch(s.lockV2).gradV2, "lockV2 is not on the v2 venue");

        // ── 2. a v2 curve, BURNED, graduated ──────────────────────────────────────────
        s.burnV2 = _launch("BurnedV2", "BURNV2", Launchpad.Mode.CURVE, Launchpad.LpMode.BURN);
        pad.buy(s.burnV2, 10 ether, 0, type(uint256).max);
        require(pad.getLaunch(s.burnV2).graduated, "burnV2 did not graduate");
        // What THIS LAUNCH burned, recorded before anybody else can touch the pair. The card's
        // headline figure is `balanceOf(0x…dEaD)`, and this is the only moment at which that
        // balance and the launch's own burn are the same number.
        s.burnV2OwnLp = IV2Pair(pad.getLaunch(s.burnV2).pool).balanceOf(DEAD);
        require(s.burnV2OwnLp > 0, "the burned launch put no LP at 0x...dEaD");

        // ── 3. a v2 curve still ON its curve, LOCKED ──────────────────────────────────
        s.youngV2 = _launch("YoungV2", "YOUNG", Launchpad.Mode.CURVE, Launchpad.LpMode.LOCK);
        pad.buy(s.youngV2, 1 ether, 0, type(uint256).max);
        require(!pad.getLaunch(s.youngV2).graduated, "youngV2 graduated - raise the target or lower the buy");
        // THE CLAIM THE TOKEN PAGE'S VENUE COPY RESTS ON, checked on a real chain rather than
        // read off `Launchpad.sol`: `gradVenue` is claimed at LAUNCH, so `gradV2` is already
        // true through the whole bonding phase - which is exactly when a buyer reads the
        // "liquidity migrates to a PancakeSwap pair" line. If this ever stops holding, that
        // copy silently starts telling every pre-graduation buyer the wrong venue.
        require(pad.getLaunch(s.youngV2).gradV2, "gradV2 is NOT set during the bonding phase - the venue copy is wrong");

        // ── 4. THE MISSING SHAPE: a v2 curve still on its curve, BURNED ────────────────
        // Nothing has been burned. No LP has ever existed. `lpMode` says what will happen at
        // graduation and nothing more, and this is the fixture that says so on a real chain.
        s.burnYoungV2 = _launch("BurnYoungV2", "BYOUNG", Launchpad.Mode.CURVE, Launchpad.LpMode.BURN);
        pad.buy(s.burnYoungV2, 1 ether, 0, type(uint256).max);
        require(!pad.getLaunch(s.burnYoungV2).graduated, "burnYoungV2 graduated - lower the buy");
        require(pad.getLaunch(s.burnYoungV2).lpMode == Launchpad.LpMode.BURN, "burnYoungV2 is not a BURN launch");

        // ── 5. THE FORGERY ────────────────────────────────────────────────────────────
        s.forgedV2 = _launch("ForgedV2", "FORGED", Launchpad.Mode.CURVE, Launchpad.LpMode.BURN);
        vm.stopBroadcast();
        s.forgedLp = _forge(s.forgedV2);
        vm.startBroadcast(CREATOR_PK);
        require(!pad.getLaunch(s.forgedV2).graduated, "forgedV2 graduated - lower the stranger's buy");

        // ── 6-8. the v3 venue. `gradVenue` is claimed at LAUNCH, so a launch made while the
        // graduator is wired is a v2 launch whatever its mode: unwire, stage all three, rewire
        // so the fixture's chain state is the one a v2 deployment really has.
        pad.setGraduator(address(0));

        // THE CONTROL FOR THE FIX. A V3LP BURN is `graduated: false` with a real pool for
        // ever, exactly like a bonding curve, and it HAS burned its position - `_setupV3LP`
        // mints it straight to 0x…dEaD. Any pre-LP test that does not look at `mode` will
        // take this one down with it.
        s.burnV3Lp = _launch("BurnedV3Lp", "BV3LP", Launchpad.Mode.V3LP, Launchpad.LpMode.BURN);
        require(!pad.getLaunch(s.burnV3Lp).graduated, "a V3LP launch should never read as graduated");
        require(pad.getLaunch(s.burnV3Lp).pool != address(0), "the V3LP burn control has no pool");

        s.lockV3 = _launch("LockedV3", "LOCKV3", Launchpad.Mode.V3LP, Launchpad.LpMode.LOCK);
        require(!pad.getLaunch(s.lockV3).gradV2, "lockV3 is on the v2 venue");

        // A v3 CURVE, BURNED, still bonding. Same shape as fixture 4 on the other venue, and
        // `Launchpad` opens its v3 pool at LAUNCH too, so its `poolHint` is a real address.
        s.burnYoungV3 = _launch("BurnYoungV3", "BYV3", Launchpad.Mode.CURVE, Launchpad.LpMode.BURN);
        pad.buy(s.burnYoungV3, 1 ether, 0, type(uint256).max);
        require(!pad.getLaunch(s.burnYoungV3).graduated, "burnYoungV3 graduated - lower the buy");
        require(!pad.getLaunch(s.burnYoungV3).gradV2, "burnYoungV3 is on the v2 venue");
        require(pad.getLaunch(s.burnYoungV3).pool != address(0), "burnYoungV3 has no pool at launch");

        // ── 10. A v3 CURVE, LOCKED, still bonding - THE FOURTH CORNER ────────────────
        // `lpMode` x venue is a 2x2 and only three corners had a bonding fixture, so the one
        // sentence that names the v3 `TimelockLocker` ("handed to the platform's v3 locker,
        // which the platform can withdraw from to any address at unlock") was the only copy
        // on this page with no launch behind it. That is the shape of every defect these
        // harnesses have found: a branch whose fixture cannot reach it. `/scan` prints this
        // sentence BEFORE graduation, which is when a buyer is deciding.
        s.lockYoungV3 = _launch("LockYoungV3", "LYV3", Launchpad.Mode.CURVE, Launchpad.LpMode.LOCK);
        pad.buy(s.lockYoungV3, 1 ether, 0, type(uint256).max);
        require(!pad.getLaunch(s.lockYoungV3).graduated, "lockYoungV3 graduated - lower the buy");
        require(!pad.getLaunch(s.lockYoungV3).gradV2, "lockYoungV3 is on the v2 venue");
        require(pad.getLaunch(s.lockYoungV3).lpMode == Launchpad.LpMode.LOCK, "lockYoungV3 is not a LOCK launch");

        pad.setGraduator(address(grad));

        // ── 15. A LAUNCH INSIDE ITS ANTI-SNIPE WINDOW - the fixture round 7 did not have ──
        // At `MAX_LAUNCH_TAX` over the full `MAX_LAUNCH_TAX_DURATION`, so `currentTaxBps()`
        // is 3000 while the launch record posts 200. Every other launch on this fork settles
        // at 200/200, which made "publish the base rate when the live read fails" look correct
        // in every fixture that existed: 28 points of a trade, invisible.
        //
        // A CURVE, and deliberately left ON it: a bonding launch is where a buyer meets the
        // window in practice, and it keeps this fixture out of the graduated-venue assertions
        // every other harness makes.
        s.hotTax = _launchHot("HotTax", "HOT");
        require(pad.getLaunch(s.hotTax).launchTaxBps == pad.MAX_LAUNCH_TAX(), "hotTax did not record the ceiling");
        require(pad.getLaunch(s.hotTax).baseTaxBps == 200, "hotTax's base is not the meme cap");
        // The whole point of the fixture, asserted at the chain rather than assumed: the two
        // numbers differ RIGHT NOW. If the decay ever made them equal at t=0 this fixture
        // would silently stop proving anything.
        (bool hotOk, bytes memory hotRet) = s.hotTax.staticcall(abi.encodeWithSignature("currentTaxBps()"));
        require(hotOk && abi.decode(hotRet, (uint16)) == pad.MAX_LAUNCH_TAX(), "hotTax is not charging the ceiling");
        require(!pad.getLaunch(s.hotTax).graduated, "hotTax graduated - it must stay on the curve");

        // ── 14. A PRE-`v2Venue` LAUNCH, which is what three shipped chains still serve ──
        // Staged from the v3 side on purpose: those chains have no graduator, so every launch
        // on them is exactly this - a pool launch whose token answers `baseTaxBps()` and
        // reverts `v2Venue()`. The pool it is recorded against is the CONTROL's real one, so
        // the summary's price read is a real read of a real Uniswap v3 pool.
        s.legacyPad = address(new PreV2VenuePad(address(pad.locker())));
        s.legacyToken = address(new PreV2VenueToken(me, pad.getLaunch(s.lockV3).pool));
        PreV2VenuePad(s.legacyPad).record(s.legacyToken, WBNB, pad.getLaunch(s.lockV3).pool);
        require(
            PreV2VenuePad(s.legacyPad).getLaunch(s.legacyToken).pool == pad.getLaunch(s.lockV3).pool,
            "the legacy pad does not answer for its own token"
        );
        // The fixture IS the missing selector: assert it is missing, here, rather than trusting
        // that nobody adds `v2Venue()` to the stand-in later and quietly re-hides the branch.
        (bool answered,) = s.legacyToken.staticcall(abi.encodeWithSignature("v2Venue()"));
        require(!answered, "the legacy token answers v2Venue() - the whole fixture is void");
        (bool taxed, bytes memory taxRet) = s.legacyToken.staticcall(abi.encodeWithSignature("baseTaxBps()"));
        require(taxed && abi.decode(taxRet, (uint16)) == 100, "the legacy token does not answer baseTaxBps() = 100");

        // ── 9. an UNDER-COLLATERALISED lock, in a real V2LpLocker ─────────────────────
        (s.underLocker, s.underLp) = _stageUnbacked(s.lockV2, me);

        // ── 11. THE ROUND-5 FORGERY: a locker that is not ours, at a link's choosing ───
        // Pointed at a REAL pair so the card labels itself off a genuine pool, which is what
        // makes the forgery convincing rather than obviously synthetic.
        s.forgedLocker =
            address(new ForgedLocker(pad.getLaunch(s.burnV2).pool, me, FORGED_LOCK_AMOUNT, FORGED_LOCK_UNLOCK));

        V2LpLocker v2Locker = grad.locker();
        vm.stopBroadcast();

        // ── 12. THE REAL STANDALONE LOCKER, which the app had never once read correctly ──
        (s.platformLocker, s.plLp, s.plUnderLp, s.plPosition) = _stagePlatformLocker(s.lockV2);

        // ── 13. R5-4: a stranger inflates a GRADUATED burn launch's headline figure ────
        s.burnV2StrangerLp = _inflateBurn(s.burnV2);

        _write(s, address(v2Locker), me);
        console2.log("staged. v2 locker:", address(v2Locker));
        console2.log("forged LP sitting at 0x...dEaD:", s.forgedLp);
    }

    /// THE FORGERY, as a stranger really performs it. Buys off the curve like anyone else,
    /// mints LP into the pair the launch claimed at launch (`mint` is permissionless), and
    /// sends it to the burn address. Every step is a transaction anybody can send today.
    function _forge(address token) private returns (uint256 lp) {
        address pair = pad.getLaunch(token).pool;
        require(pair != address(0), "the forged launch has no claimed pair");
        require(IV2Pair(pair).totalSupply() == 0, "the pair already has LP - the forgery would not be first");

        vm.startBroadcast(STRANGER_PK);
        address stranger = vm.addr(STRANGER_PK);
        IWBNB(WBNB).deposit{value: 2 ether}();
        IWBNB(WBNB).approve(address(pad), type(uint256).max);
        // Small enough that the curve stays bonding: the whole point is a launch with no LP.
        pad.buy(token, 0.5 ether, 0, type(uint256).max);
        require(IERC20(token).balanceOf(stranger) >= FORGE_TOKENS, "the stranger's buy is short of FORGE_TOKENS");

        IERC20(token).transfer(pair, FORGE_TOKENS);
        IWBNB(WBNB).transfer(pair, FORGE_WBNB);
        lp = IV2Pair(pair).mint(stranger);
        require(lp > 0, "the forged mint produced no LP");
        IV2Pair(pair).transfer(DEAD, lp);
        vm.stopBroadcast();

        require(IV2Pair(pair).balanceOf(DEAD) == lp, "the forged LP did not land at 0x...dEaD");
    }

    /// A REAL `V2LpLocker` whose books stop balancing. `launchpad` is the creator EOA so
    /// `register` can be called directly; every other rule of the contract is untouched, and
    /// `lockInfo(...).secured` is its own comparison of its own balance against its own
    /// `heldOf`. See `SeizableLp` for why the held token is the one staged part.
    function _stageUnbacked(address token, address me) private returns (address locker, address lp) {
        V2LpLocker l = new V2LpLocker(me, PLATFORM_OWNER);
        // token0/token1 are read only for the card's "PEPE / WBNB" label, so they name the
        // real launch token and the real quote: the label path is proven along with the alarm.
        SeizableLp p = new SeizableLp(token, WBNB);
        p.mint(address(l), UNDER_LOCKED);
        l.register(token, address(p), UNDER_LOCKED, me, uint64(block.timestamp + 120 days));
        (,,,,,,, bool securedBefore) = l.lockInfo(token);
        require(securedBefore, "the lock was not backed even before the seizure - fixture is wrong");

        p.seize(address(l), UNDER_SEIZED);
        (,,,, bool exists, bool withdrawn,, bool securedAfter) = l.lockInfo(token);
        require(exists && !withdrawn, "the unbacked lock must still be live, or the alarm is unreachable");
        require(!securedAfter, "the lock is still secured - the seizure did not take");
        return (address(l), address(p));
    }

    /// THE REAL `PlatformLocker`, with one lock of each shape the card has to tell apart.
    ///
    /// Nothing is staged here at all: this is the shipped contract, deployed with an owner that
    /// is not the depositor, and every lock below is made through its real `lockERC20` /
    /// `lockERC721` and paid for with its real fee. The app had never read a single one of
    /// these correctly, because the ABI it spoke was a five-field `lockInfo` that this contract
    /// does not have and has never had.
    ///
    ///   1. NON-CUSTODIAL. The honest case, and the one the old shape rendered as an amount of
    ///      one wei unlocking "never".
    ///   2. CUSTODIAL, with a platform retrieval ANNOUNCED against it. The state the old shape
    ///      could not represent at all: recipient and window both already fixed, in public,
    ///      before the money moves.
    ///   3. ERC-721. A locked v3 position, where an amount is not a number that exists.
    ///   4. NOT BACKED. A live lock over an asset that walked out from under the locker, so
    ///      `secured` is the contract's own answer and it is false.
    function _stagePlatformLocker(address labelToken)
        private
        returns (address locker, address lp, address underLp, address position)
    {
        address platform = vm.addr(PLATFORM_PK);
        address me = vm.addr(CREATOR_PK);
        require(platform != me, "the platform key is the depositor - the custody question cannot be asked");

        vm.startBroadcast(PLATFORM_PK);
        PlatformLocker pl = new PlatformLocker(platform, platform, PL_FEE);
        vm.stopBroadcast();

        vm.startBroadcast(CREATOR_PK);
        // token0/token1 name the real launch token and the real quote, so the card's pair label
        // is exercised on the public path too.
        SeizableLp good = new SeizableLp(labelToken, WBNB);
        SeizableLp bad = new SeizableLp(labelToken, WBNB);
        MockPosition nft = new MockPosition();
        good.mint(me, PL_LOCKED * 2);
        bad.mint(me, PL_LOCKED);
        nft.mint(me, PL_TOKEN_ID);
        good.approve(address(pl), type(uint256).max);
        bad.approve(address(pl), type(uint256).max);
        nft.approve(address(pl), PL_TOKEN_ID);

        // 1. non-custodial, 2. custodial, 3. the position, 4. the one about to be undermined.
        uint256 id1 = pl.lockERC20{value: PL_FEE}(address(good), PL_LOCKED, uint64(block.timestamp + 200 days), false);
        uint256 id2 = pl.lockERC20{value: PL_FEE}(address(good), PL_LOCKED, uint64(block.timestamp + 200 days), true);
        uint256 id3 = pl.lockERC721{value: PL_FEE}(address(nft), PL_TOKEN_ID, uint64(block.timestamp + 200 days), false);
        uint256 id4 = pl.lockERC20{value: PL_FEE}(address(bad), PL_LOCKED, uint64(block.timestamp + 200 days), false);
        require(id1 == 1 && id2 == 2 && id3 == 3 && id4 == 4, "PlatformLocker ids are not 1..4 - the proof addresses them by number");
        vm.stopBroadcast();

        // The platform uses its custody power on the lock whose depositor consented to it, and
        // on no other. `announcePlatformWithdrawal` reverts with NotCustodial against id1.
        vm.startBroadcast(PLATFORM_PK);
        pl.announcePlatformWithdrawal(id2, platform);
        vm.stopBroadcast();

        vm.startBroadcast(CREATOR_PK);
        bad.seize(address(pl), PL_SEIZED);
        vm.stopBroadcast();

        require(pl.lockInfo(id1).custodial == false && pl.lockInfo(id1).secured, "id1 is not a healthy non-custodial lock");
        require(pl.lockInfo(id2).pendingRecipient == platform, "id2 has no announced retrieval");
        require(pl.lockInfo(id3).kind == PlatformLocker.Kind.ERC721, "id3 is not the ERC-721 lock");
        require(pl.lockInfo(id4).locked && !pl.lockInfo(id4).secured, "id4 is not a live unbacked lock");
        return (address(pl), address(good), address(bad), address(nft));
    }

    /// R5-4, ON A LAUNCH THAT REALLY HAS BURNED ITS LP. The pre-graduation forgery two guards
    /// up is refused outright because nothing of the launch's was burned; this is the same
    /// mechanism one block on the other side of that guard, where the launch's own burn is real
    /// and a stranger's burn is added ON TOP of it. `mint` on a v2 pair stays permissionless
    /// after graduation for ever, so the headline figure never stops being open to this.
    function _inflateBurn(address token) private returns (uint256 lp) {
        address pair = pad.getLaunch(token).pool;
        uint256 before = IV2Pair(pair).balanceOf(DEAD);
        require(before > 0, "the launch has not burned anything - wrong fixture");

        vm.startBroadcast(STRANGER_PK);
        // Bought through the PAIR, not the curve: this launch has already graduated, which is
        // the point. A buy plus an on-ratio mint is what any holder can do at any time.
        IWBNB(WBNB).deposit{value: 3 ether}();
        (uint112 r0, uint112 r1,) = IV2Pair(pair).getReserves();
        bool tokenIsToken0 = IV2Pair(pair).token0() == token;
        uint112 rQuote = tokenIsToken0 ? r1 : r0;
        uint112 rToken = tokenIsToken0 ? r0 : r1;

        uint256 inQuote = 1 ether;
        // The plain v2 formula, so the swap needs no router.
        uint256 outToken = (inQuote * 997 * rToken) / (uint256(rQuote) * 1000 + inQuote * 997);
        IWBNB(WBNB).transfer(pair, inQuote);
        IV2Pair(pair).swap(tokenIsToken0 ? outToken : 0, tokenIsToken0 ? 0 : outToken, vm.addr(STRANGER_PK), "");

        // Mint ON RATIO against the post-swap reserves, so nothing is donated and the LP is
        // exactly what a well-behaved liquidity provider would receive.
        //
        // MEASURED ON ARRIVAL, because a graduated launch token is FEE ON TRANSFER: the swap
        // paid the stranger less than `outToken` and sending it on pays the tax a second time,
        // so a ratio computed from either intended figure over-quotes the token leg and the
        // pair mints against the short side. What the pair's balance actually grew by is the
        // only number the ratio can be built from - the same rule `CurveGraduator._seed` and
        // `PlatformLocker.lockERC20` both follow, for the same reason.
        (r0, r1,) = IV2Pair(pair).getReserves();
        rQuote = tokenIsToken0 ? r1 : r0;
        rToken = tokenIsToken0 ? r0 : r1;
        uint256 sendToken = IERC20(token).balanceOf(vm.addr(STRANGER_PK)) / 2;
        uint256 pairBefore = IERC20(token).balanceOf(pair);
        IERC20(token).transfer(pair, sendToken);
        uint256 arrived = IERC20(token).balanceOf(pair) - pairBefore;
        require(arrived > 0, "the stranger's token leg arrived empty");
        uint256 addQuote = (arrived * rQuote) / rToken;
        IWBNB(WBNB).transfer(pair, addQuote);
        lp = IV2Pair(pair).mint(vm.addr(STRANGER_PK));
        require(lp > 0, "the stranger's mint produced no LP");
        IV2Pair(pair).transfer(DEAD, lp);
        vm.stopBroadcast();

        require(IV2Pair(pair).balanceOf(DEAD) == before + lp, "the stranger's LP did not land at 0x...dEaD");
    }

    function _launch(string memory name, string memory sym, Launchpad.Mode mode, Launchpad.LpMode lp)
        private
        returns (address)
    {
        return pad.launch(
            Launchpad.LaunchParams(
                name, sym, "ipfs://lockproof", mode, Launchpad.Category.MEME,
                200, lp, 0, 0, address(0), 0, 0, 0, address(0)
            )
        );
    }

    /// The same launch with the anti-snipe window OPEN: the pad's ceiling, over the pad's
    /// longest permitted window, so `currentTaxBps()` and the posted `baseTaxBps` are
    /// different numbers for seven days. Read off the pad's own constants rather than
    /// hard-coded, so a change to either moves the fixture with it.
    function _launchHot(string memory name, string memory sym) private returns (address) {
        return pad.launch(
            Launchpad.LaunchParams(
                name, sym, "ipfs://lockproof", Launchpad.Mode.CURVE, Launchpad.Category.MEME,
                200, Launchpad.LpMode.BURN, pad.MAX_LAUNCH_TAX(), pad.MAX_LAUNCH_TAX_DURATION(),
                address(0), 0, 0, 0, address(0)
            )
        );
    }

    /// Git-ignored on purpose: it names contracts that exist only inside one throwaway anvil,
    /// and a file in `deployments/` that looks like a deploy record is exactly the thing
    /// somebody copies into `web/lib/generated/` at 2am.
    function _write(Staged memory s, address v2Locker, address me) private {
        string memory j = "{\n";
        j = string.concat(j, '  "note": "LOCAL ANVIL FORK ONLY - staged by script/BscLockProof.s.sol",\n');
        j = string.concat(j, '  "chainId": ', vm.toString(block.chainid), ",\n");
        j = string.concat(j, '  "launchpad": "', vm.toString(address(pad)), '",\n');
        j = string.concat(j, '  "graduator": "', vm.toString(address(grad)), '",\n');
        j = string.concat(j, '  "v3Locker": "', vm.toString(address(pad.locker())), '",\n');
        j = string.concat(j, '  "v2Locker": "', vm.toString(v2Locker), '",\n');
        j = string.concat(j, '  "platformOwner": "', vm.toString(PLATFORM_OWNER), '",\n');
        j = string.concat(j, '  "creator": "', vm.toString(me), '",\n');
        j = string.concat(j, '  "stranger": "', vm.toString(vm.addr(STRANGER_PK)), '",\n');
        j = string.concat(j, '  "lockV2": "', vm.toString(s.lockV2), '",\n');
        j = string.concat(j, '  "lockV2Pair": "', vm.toString(pad.getLaunch(s.lockV2).pool), '",\n');
        j = string.concat(j, '  "burnV2": "', vm.toString(s.burnV2), '",\n');
        j = string.concat(j, '  "burnV2Pair": "', vm.toString(pad.getLaunch(s.burnV2).pool), '",\n');
        j = string.concat(j, '  "youngV2": "', vm.toString(s.youngV2), '",\n');
        j = string.concat(j, '  "youngV2Pair": "', vm.toString(pad.getLaunch(s.youngV2).pool), '",\n');
        j = string.concat(j, '  "burnYoungV2": "', vm.toString(s.burnYoungV2), '",\n');
        j = string.concat(j, '  "burnYoungV2Pair": "', vm.toString(pad.getLaunch(s.burnYoungV2).pool), '",\n');
        j = string.concat(j, '  "forgedV2": "', vm.toString(s.forgedV2), '",\n');
        j = string.concat(j, '  "forgedV2Pair": "', vm.toString(pad.getLaunch(s.forgedV2).pool), '",\n');
        j = string.concat(j, '  "forgedLpAtDead": "', vm.toString(s.forgedLp), '",\n');
        j = string.concat(j, '  "burnYoungV3": "', vm.toString(s.burnYoungV3), '",\n');
        j = string.concat(j, '  "burnYoungV3Pool": "', vm.toString(pad.getLaunch(s.burnYoungV3).pool), '",\n');
        j = string.concat(j, '  "lockYoungV3": "', vm.toString(s.lockYoungV3), '",\n');
        j = string.concat(j, '  "lockYoungV3Pool": "', vm.toString(pad.getLaunch(s.lockYoungV3).pool), '",\n');
        j = string.concat(j, '  "lockV3": "', vm.toString(s.lockV3), '",\n');
        j = string.concat(j, '  "lockV3Pool": "', vm.toString(pad.getLaunch(s.lockV3).pool), '",\n');
        j = string.concat(j, '  "burnV3Lp": "', vm.toString(s.burnV3Lp), '",\n');
        j = string.concat(j, '  "burnV3LpPool": "', vm.toString(pad.getLaunch(s.burnV3Lp).pool), '",\n');
        j = string.concat(j, '  "underLocker": "', vm.toString(s.underLocker), '",\n');
        j = string.concat(j, '  "underLp": "', vm.toString(s.underLp), '",\n');
        j = string.concat(j, '  "underLocked": "', vm.toString(UNDER_LOCKED), '",\n');
        // round 5
        j = string.concat(j, '  "platformLocker": "', vm.toString(s.platformLocker), '",\n');
        j = string.concat(j, '  "platformOwner2": "', vm.toString(vm.addr(PLATFORM_PK)), '",\n');
        j = string.concat(j, '  "forgedLocker": "', vm.toString(s.forgedLocker), '",\n');
        j = string.concat(j, '  "forgedLockAmount": "', vm.toString(FORGED_LOCK_AMOUNT), '",\n');
        j = string.concat(j, '  "forgedLockUnlock": "', vm.toString(uint256(FORGED_LOCK_UNLOCK)), '",\n');
        j = string.concat(j, '  "plLp": "', vm.toString(s.plLp), '",\n');
        j = string.concat(j, '  "plUnderLp": "', vm.toString(s.plUnderLp), '",\n');
        j = string.concat(j, '  "plPosition": "', vm.toString(s.plPosition), '",\n');
        j = string.concat(j, '  "plTokenId": "', vm.toString(PL_TOKEN_ID), '",\n');
        j = string.concat(j, '  "plLocked": "', vm.toString(PL_LOCKED), '",\n');
        j = string.concat(j, '  "plFee": "', vm.toString(PL_FEE), '",\n');
        j = string.concat(j, '  "burnV2OwnLp": "', vm.toString(s.burnV2OwnLp), '",\n');
        j = string.concat(j, '  "burnV2StrangerLp": "', vm.toString(s.burnV2StrangerLp), '",\n');
        // round 6
        j = string.concat(j, '  "legacyPad": "', vm.toString(s.legacyPad), '",\n');
        j = string.concat(j, '  "legacyToken": "', vm.toString(s.legacyToken), '",\n');
        j = string.concat(j, '  "legacyPool": "', vm.toString(pad.getLaunch(s.lockV3).pool), '",\n');
        // round 7: the launch whose live tax is not its posted tax
        j = string.concat(j, '  "hotTax": "', vm.toString(s.hotTax), '",\n');
        j = string.concat(j, '  "hotTaxPool": "', vm.toString(pad.getLaunch(s.hotTax).pool), '",\n');
        j = string.concat(j, '  "hotTaxBps": "', vm.toString(pad.MAX_LAUNCH_TAX()), '",\n');
        j = string.concat(j, '  "hotTaxBaseBps": "200",\n');
        j = string.concat(j, '  "quote": "', vm.toString(WBNB), '"\n}\n');
        vm.writeFile("deployments/bsc-fork-lockproof.json", j);
    }
}
