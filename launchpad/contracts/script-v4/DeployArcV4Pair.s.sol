// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ArcV4LauncherPair} from "../src/arc/v2/ArcV4LauncherPair.sol";
import {ArcSplitVaultExpiry} from "../src/arc/v2/ArcSplitVaultExpiry.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {LaunchTokenDeployer} from "../src/lib/LaunchTokenDeployer.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

interface IPairOracleD {
    function priceOf(address token) external view returns (uint256 price, uint256 updatedAt, bool fresh);
}

interface IArcProductionOwnerAS {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

interface IVenueDAS {
    function setHook(address h) external;
    function setFeeRouter(address r) external;
    function feeRouter() external view returns (address);
    function LOCK_DURATION() external view returns (uint64);
    function hook() external view returns (address);
    function pad() external view returns (address);
    function poolManager() external view returns (address);
}

interface IHookDAS {
    function flagsOk() external view returns (bool);
    function venue() external view returns (address);
    function platform() external view returns (address);
    function MAX_TOTAL_FEE_BPS_SIDE() external view returns (uint16);
    function MAX_OPENING_PREMIUM_BPS() external view returns (uint16);
    function MAX_OPENING_TOTAL_BPS() external view returns (uint16);
}

/// @title DeployArcV4Pair - DeployArcV4ASX for ArcV4LauncherPair: the same fail-closed stack (a FRESH PadV4Venue, a FRESH
/// ArcDynFeeHookAS mined to its flags, a fresh PadFeeRouter, the ArcSplitVaultExpiry implementation) wired to the
/// per-launch-quote launcher, plus the Uni stock quote allow-list (each with the MirrorOracle feed) set BEFORE ownership
/// moves to the production owner. NOT RUN by the build session; the owner signs it from /owner.
///
/// Run under the DEFAULT profile (berlin / runs 40 - the profile the launcher's EIP-170 size is measured under):
///   SIMULATE_SENDER=0xa627...4444 FEE_RECIPIENT=.. PLATFORM_OWNER=.. QUOTES=0x1992..,0x44ef.. \
///   forge script script-v4/DeployArcV4Pair.s.sol --rpc-url https://rpc.mainnet.arc.io
///
/// env: SIMULATE_SENDER (rehearsal) | PRIVATE_KEY / SIGNER_ADDRESS (approved broadcast only), FEE_RECIPIENT,
///      PLATFORM_OWNER, PLATFORM_FEE_BPS (default 100, max 1000), CREATION_FEE_USDC (default 0), MIN_BALANCE_WEI,
///      APP_FEE_BPS (default 30, max 100), QUOTES (comma list of Uni stock mirrors), MIRROR_ORACLE (default the live
///      0x210c...3d45), ORACLE_MAX_AGE (default 3600 s), ARC_AUDIT_SIGNOFF_FILE + ARC_AUDIT_SIGNOFF_CODEHASH,
///      ARC_MAINNET_RELEASE_ACK ("DEPLOY ARC PAIR PRIVATE MAINNET 5042"), ALLOW_EOA_PLATFORM_OWNER.
contract DeployArcV4Pair is Script {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant CREATE2 = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 internal constant HOOK_FLAGS = uint160((1 << 13) | (1 << 6) | (1 << 2));
    bytes32 internal constant RELEASE_ACK = keccak256("DEPLOY ARC PAIR PRIVATE MAINNET 5042");
    address internal constant MIRROR_ORACLE = 0x210c4c14a01EEa909e000AB1990473663Cac3d45;
    address internal constant HOUSE_OWNER = 0xa6274c9b22C127143B201294EDdc51C344444444;

    error WrongChain();
    error StaleRpc();
    error CanonicalContractMissing();
    error BadUsdc();
    error MissingSigner();
    error MissingPrivateKey();
    error ReleaseNotAcknowledged();
    error Underfunded();
    error FeeConfigOutOfRange();
    error BadPostcondition();
    error ExternalAuditAndReleaseRequired();
    error AuditSignoffIsForOtherCode();
    error ProductionOwnerRequired();
    error WrongDeployer();
    error HookNotMined();
    error BadQuote();

    /// Every source file whose text the sign-off covers: what is deployed (launcher, its locker and vault, venue, the
    /// NEW hook, the token and its deployer library) and this script.
    function releaseFiles() public pure returns (string[] memory f) {
        f = new string[](15);
        f[0] = "src/arc/v2/ArcV4LauncherPair.sol";
        f[1] = "src/arc/v2/ArcASLib.sol"; // linked helper (allowlist / split / disperse / opening resolve)
        f[2] = "src/arc/v2/ArcSplitVaultExpiry.sol";
        f[3] = "src/arc/ArcAllocationVault.sol";
        f[4] = "src/v4/PadV4Venue.sol";
        f[5] = "src/arc/ArcDynFeeHookAS.sol";
        f[6] = "src/LaunchToken.sol";
        f[7] = "src/lib/LaunchTokenDeployer.sol";
        f[8] = "src/TimelockLocker.sol";
        f[9] = "script-v4/DeployArcV4Pair.s.sol";
        f[10] = "src/PadFeeRouter.sol";
        f[11] = "src/v4/PadFeeHook.sol"; // the venue imports it (its `register` call is typed through it)
        f[12] = "src/arc/v2/ArcV4LauncherAS.sol"; // the Pair launcher imports its interfaces
        f[13] = "src/mirror/MirrorOracle.sol"; // the price source the launch cap is converted with
        f[14] = "src/arc/v2/ArcPairLib.sol"; // linked helper: the venue's price encoder + the oracle conversion
    }

    /// keccak256 over keccak256(path) ++ keccak256(contents) for each release file, in order.
    function codeHash() public view returns (bytes32) {
        string[] memory f = releaseFiles();
        bytes memory acc;
        for (uint256 i; i < f.length; ++i) {
            acc = abi.encodePacked(acc, keccak256(bytes(f[i])), keccak256(bytes(vm.readFile(f[i]))));
        }
        return keccak256(acc);
    }

    function run() external {
        if (block.chainid != 5042) revert WrongChain();
        _checkFreshHead();
        _checkCanonical();

        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        _checkReleaseApproval(broadcasting);
        uint256 privateKey = broadcasting ? vm.envOr("PRIVATE_KEY", uint256(0)) : 0;
        address unlockedSigner = broadcasting && privateKey == 0 ? vm.envOr("SIGNER_ADDRESS", address(0)) : address(0);
        if (broadcasting && privateKey == 0 && unlockedSigner == address(0)) revert MissingPrivateKey();
        if (broadcasting) {
            string memory ack = vm.envOr("ARC_MAINNET_RELEASE_ACK", string(""));
            if (keccak256(bytes(ack)) != RELEASE_ACK) revert ReleaseNotAcknowledged();
        }

        address deployer = privateKey != 0
            ? vm.addr(privateKey)
            : unlockedSigner != address(0) ? unlockedSigner : vm.envOr("SIMULATE_SENDER", address(0));
        if (deployer == address(0)) revert MissingSigner();
        if (broadcasting && deployer != HOUSE_OWNER) revert WrongDeployer();
        if (deployer.balance < vm.envOr("MIN_BALANCE_WEI", uint256(1 ether))) revert Underfunded();

        address feeRecipient = vm.envOr("FEE_RECIPIENT", address(0));
        address platformOwner = vm.envOr("PLATFORM_OWNER", address(0));
        if (feeRecipient == address(0) || platformOwner == address(0)) revert CanonicalContractMissing();
        if (broadcasting) {
            bool houseEoa = platformOwner == HOUSE_OWNER && deployer == HOUSE_OWNER
                && vm.envOr("ALLOW_EOA_PLATFORM_OWNER", false);
            if (!houseEoa) _checkProductionOwner(platformOwner);
        }
        uint256 feeRaw = vm.envOr("PLATFORM_FEE_BPS", uint256(100));
        if (feeRaw > 1000) revert FeeConfigOutOfRange();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 platformFeeBps = uint16(feeRaw);
        uint256 creationFeeUsdc = vm.envOr("CREATION_FEE_USDC", uint256(0));
        uint256 appRaw = vm.envOr("APP_FEE_BPS", uint256(30));
        if (appRaw > 100) revert FeeConfigOutOfRange();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 appFeeBps = uint16(appRaw);

        console2.log("Arc chain id             ", block.chainid);
        console2.log("deployer                 ", deployer);
        console2.log("Uniswap v4 PoolManager   ", POOL_MANAGER);
        console2.log("fee recipient            ", feeRecipient);
        console2.log("default platform fee bps ", uint256(platformFeeBps));
        console2.log("app fee (bps)            ", uint256(appFeeBps));
        console2.log("final platform owner     ", platformOwner);
        address oracle = vm.envOr("MIRROR_ORACLE", MIRROR_ORACLE);
        uint256 maxAgeRaw = vm.envOr("ORACLE_MAX_AGE", uint256(3600));
        if (maxAgeRaw < 60 || maxAgeRaw > 1 days) revert BadQuote();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 maxAge = uint32(maxAgeRaw);
        address[] memory quotes = vm.envOr("QUOTES", ",", new address[](0));
        for (uint256 i; i < quotes.length; ++i) {
            (uint256 px,, bool fresh) = IPairOracleD(oracle).priceOf(quotes[i]);
            if (quotes[i] == ARC_USDC || quotes[i].code.length == 0 || px == 0 || !fresh) revert BadQuote();
            console2.log("quote (Uni stock)        ", quotes[i]);
        }

        if (privateKey == 0) vm.startBroadcast(deployer);
        else vm.startBroadcast(privateKey);

        ArcSplitVaultExpiry splitImpl = new ArcSplitVaultExpiry();
        ArcV4LauncherPair launcher =
            new ArcV4LauncherPair(ARC_USDC, feeRecipient, platformFeeBps, creationFeeUsdc, address(splitImpl));
        address venue = deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), POOL_MANAGER));
        bytes memory init = abi.encodePacked(vm.getCode("ArcDynFeeHookAS.sol:ArcDynFeeHookAS"), abi.encode(POOL_MANAGER, venue, feeRecipient));
        (address hook, bytes32 salt) = _mine(keccak256(init));
        (bool ok,) = CREATE2.call(abi.encodePacked(salt, init));
        if (!ok || hook.code.length == 0) revert HookNotMined();
        IVenueDAS(venue).setHook(hook);
        PadFeeRouter feeRouter = new PadFeeRouter(feeRecipient, appFeeBps);
        IVenueDAS(venue).setFeeRouter(address(feeRouter));
        launcher.wireVenue(venue);
        for (uint256 i; i < quotes.length; ++i) {
            launcher.setQuote(quotes[i], oracle, maxAge, true);
        }
        TimelockLocker lock = launcher.locker();
        if (platformOwner != deployer) {
            launcher.transferOwnership(platformOwner);
            lock.transferOwnership(platformOwner);
            feeRouter.transferOwnership(platformOwner);
        }
        vm.stopBroadcast();

        if (
            address(launcher.usdc()) != ARC_USDC || address(launcher.venue()) != venue || launcher.hook() != hook
                || launcher.poolManager() != POOL_MANAGER || launcher.feeRecipient() != feeRecipient
                || launcher.defaultPlatformBuyBps() != platformFeeBps || launcher.defaultPlatformSellBps() != platformFeeBps
                || launcher.creationFeeUsdc() != creationFeeUsdc || IVenueDAS(venue).pad() != address(launcher)
                || IVenueDAS(venue).hook() != hook || IVenueDAS(venue).poolManager() != POOL_MANAGER
                || !IHookDAS(hook).flagsOk() || IHookDAS(hook).venue() != venue || IHookDAS(hook).platform() != feeRecipient
                || IHookDAS(hook).MAX_TOTAL_FEE_BPS_SIDE() != launcher.MAX_FEE_BPS_SIDE()
                || IHookDAS(hook).MAX_OPENING_PREMIUM_BPS() != launcher.MAX_OPENING_PREMIUM_BPS()
                || launcher.defaultOpeningPremiumBps() != launcher.DEFAULT_OPENING_PREMIUM_BPS()
                || launcher.defaultOpeningWindowSecs() != launcher.DEFAULT_OPENING_WINDOW()
                || address(lock.launchpad()) != address(launcher)
                || launcher.allocVault().launcher() != address(launcher)
                || launcher.allocSigner() != launcher.INITIAL_ALLOC_SIGNER()
                || launcher.allocCapBps() != launcher.DEFAULT_ALLOC_CAP_BPS()
                || IVenueDAS(venue).feeRouter() != address(feeRouter) || IVenueDAS(venue).LOCK_DURATION() != 90 days
                || feeRouter.feeRecipient() != feeRecipient || feeRouter.appFeeBps() != appFeeBps
                || feeRouter.MAX_APP_FEE_BPS() != 100 || lock.platformShareBps() != 0
                || lock.MAX_PLATFORM_SHARE_BPS() != 5000 || launcher.platformSupplyBps() != 100
                || launcher.MAX_PLATFORM_SUPPLY_BPS() != 100 || launcher.splitVaultImpl() != address(splitImpl)
                || splitImpl.launcher() != address(1) || splitImpl.CLAIM_WINDOW() != 90 days
                || launcher.snapper().code.length == 0
        ) revert BadPostcondition();
        for (uint256 i; i < quotes.length; ++i) {
            (address o, uint32 age,, bool on) = launcher.quoteFeedOf(quotes[i]);
            if (o != oracle || age != maxAge || !on) revert BadPostcondition();
        }
        if (platformOwner == deployer) {
            if (launcher.owner() != deployer || lock.owner() != deployer || feeRouter.owner() != deployer) {
                revert BadPostcondition();
            }
        } else if (
            launcher.pendingOwner() != platformOwner || lock.pendingOwner() != platformOwner
                || feeRouter.pendingOwner() != platformOwner
        ) {
            revert BadPostcondition();
        }

        console2.log("");
        console2.log("ArcV4LauncherPair        ", address(launcher));
        console2.log("ArcSplitVaultExpiry impl ", address(splitImpl));
        console2.log("PadV4Venue               ", venue);
        console2.log("ArcDynFeeHookAS          ", hook);
        console2.log("TimelockLocker (powers)  ", address(lock));
        console2.log("PadFeeRouter (app fee)   ", address(feeRouter));
        console2.log("ArcAllocationVault       ", address(launcher.allocVault()));
        console2.log("allocSigner              ", launcher.allocSigner());
        console2.log("default opening premium  ", uint256(launcher.defaultOpeningPremiumBps()));
        console2.log("default opening window   ", uint256(launcher.defaultOpeningWindowSecs()));
        console2.log("LaunchTokenDeployer lib  ", address(LaunchTokenDeployer));
        if (platformOwner != deployer) {
            console2.log("ACTION: PLATFORM_OWNER must call acceptOwnership() on all THREE:");
            console2.log(" launcher                 ", address(launcher));
            console2.log(" locker                   ", address(lock));
            console2.log(" fee router               ", address(feeRouter));
        }
        console2.log(string.concat("MANIFEST launcher=", vm.toString(address(launcher))));
        console2.log(string.concat("MANIFEST splitVaultImpl=", vm.toString(address(splitImpl))));
        console2.log(string.concat("MANIFEST venue=", vm.toString(venue)));
        console2.log(string.concat("MANIFEST hook=", vm.toString(hook)));
        console2.log(string.concat("MANIFEST hookSalt=", vm.toString(salt)));
        console2.log(string.concat("MANIFEST locker=", vm.toString(address(lock))));
        console2.log(string.concat("MANIFEST feeRouter=", vm.toString(address(feeRouter))));
        console2.log(string.concat("MANIFEST allocVault=", vm.toString(address(launcher.allocVault()))));
        console2.log(string.concat("MANIFEST launchTokenDeployer=", vm.toString(address(LaunchTokenDeployer))));
        console2.log(string.concat("MANIFEST codeHash=", vm.toString(codeHash())));
        if (broadcasting) console2.log("DEPLOYED under the external audit sign-off", vm.envOr("ARC_AUDIT_SIGNOFF_FILE", string("")));
        else console2.log("SIMULATION ONLY: a broadcast needs the external audit sign-off for ARC_PAIR_CODE_HASH");
    }

    function _mine(bytes32 initHash) internal pure returns (address hook, bytes32 salt) {
        for (uint256 i; i < 200_000; ++i) {
            salt = bytes32(i);
            hook = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2, salt, initHash)))));
            if (uint160(hook) & uint160((1 << 14) - 1) == HOOK_FLAGS) return (hook, salt);
        }
        revert HookNotMined();
    }

    function _checkReleaseApproval(bool broadcasting) internal view {
        bytes32 h = codeHash();
        console2.log("ARC_PAIR_CODE_HASH", vm.toString(h));
        if (!broadcasting) return;
        string memory file = vm.envOr("ARC_AUDIT_SIGNOFF_FILE", string(""));
        if (bytes(file).length == 0 || !vm.exists(file)) revert ExternalAuditAndReleaseRequired();
        if (vm.envOr("ARC_AUDIT_SIGNOFF_CODEHASH", bytes32(0)) != h) revert AuditSignoffIsForOtherCode();
    }

    function _checkProductionOwner(address candidate) internal view {
        if (candidate.code.length == 0) revert ProductionOwnerRequired();
        address[] memory owners;
        uint256 threshold;
        try IArcProductionOwnerAS(candidate).getOwners() returns (address[] memory values) {
            owners = values;
        } catch {
            revert ProductionOwnerRequired();
        }
        try IArcProductionOwnerAS(candidate).getThreshold() returns (uint256 value) {
            threshold = value;
        } catch {
            revert ProductionOwnerRequired();
        }
        if (owners.length < 2 || owners.length > 50 || threshold < 2 || threshold > owners.length) {
            revert ProductionOwnerRequired();
        }
        for (uint256 i; i < owners.length; ++i) {
            address signer = owners[i];
            if (
                signer == address(0) || signer == 0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72
                    || signer == 0xEf3F235a4651f5834E41C9293e47Eb8997eB2aE4
                    || signer == 0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266
                    || signer == 0x70997970C51812dc3A010C7d01b50e0d17dc79C8
            ) revert ProductionOwnerRequired();
            for (uint256 j; j < i; ++j) {
                if (owners[j] == signer) revert ProductionOwnerRequired();
            }
        }
    }

    function _checkFreshHead() internal view {
        uint256 nowSeconds = vm.unixTime() / 1_000;
        if (block.timestamp > nowSeconds + 30 || nowSeconds > block.timestamp + 120) revert StaleRpc();
    }

    function _checkCanonical() internal view {
        if (ARC_USDC.code.length == 0 || POOL_MANAGER.code.length == 0 || CREATE2.code.length == 0) {
            revert CanonicalContractMissing();
        }
        if (IERC20Metadata(ARC_USDC).decimals() != 6) revert BadUsdc();
        if (keccak256(bytes(IERC20Metadata(ARC_USDC).symbol())) != keccak256("USDC")) revert BadUsdc();
    }
}
