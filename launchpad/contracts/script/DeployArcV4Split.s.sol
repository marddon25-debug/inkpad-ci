// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ArcV4LauncherSplit} from "../src/arc/v2/ArcV4LauncherSplit.sol";
import {ArcSplitVault} from "../src/arc/v2/ArcSplitVault.sol";
import {TimelockLocker} from "../src/TimelockLocker.sol";
import {LaunchTokenDeployer} from "../src/lib/LaunchTokenDeployer.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

interface IArcProductionOwnerV4S {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

interface IVenueDS {
    function setHook(address h) external;
    function setFeeRouter(address r) external;
    function feeRouter() external view returns (address);
    function LOCK_DURATION() external view returns (uint64);
    function hook() external view returns (address);
    function pad() external view returns (address);
    function poolManager() external view returns (address);
}

interface IHookDS {
    function flagsOk() external view returns (bool);
    function venue() external view returns (address);
    function platform() external view returns (address);
}

/// @title DeployArcV4Split - DeployArcV4 (unchanged, the deployed release) for ArcV4LauncherSplit: the same stack
/// (fresh venue, hook, fee router instances of the SAME source) plus the ArcSplitVault implementation each launch
/// clones. Its own release-file list, code hash (ARC_SPLIT_CODE_HASH), acknowledgement string and gate
/// (ops/arc-split-2026-10-17/gate.mjs). Original notes follow.
/// @notice Fail-closed deployment of the Arc launcher on Uniswap v4: ArcV4Launcher (+ its receiver-powers
/// locker and allocation vault), pad v3.2's PadV4Venue for it (90-day platform LP lock), PadFeeRouter (the atomic app fee), and ArcFeeHook (PadFeeHook
/// plus a non-reverting fee payout, internal audit A-1/C-3) CREATE2-mined to flags 0x2044 through the
/// deterministic deployer. The venue and hook are deployed from their artifacts (run with
/// FOUNDRY_PROFILE=execnew, as script/DeployV4Venue.s.sol does).
///
/// THE RELEASE GATE: a keyless simulation is always allowed (SIMULATE_SENDER) and prints
/// ARC_V4_CODE_HASH, the keccak256 of every source file this release deploys or links (RELEASE_FILES).
/// A BROADCAST needs an EXTERNAL-AUDIT SIGN-OFF bound to that exact code: ARC_AUDIT_SIGNOFF_FILE must
/// name an existing sign-off file and ARC_AUDIT_SIGNOFF_CODEHASH must equal the hash computed here, so
/// a sign-off for other code (any later edit of these files) refuses. Plus the exact acknowledgement
/// string, and an owner that is either a production multisig or - one-wallet policy - the house owner
/// EOA 0xa627…4444 deploying for itself with ALLOW_EOA_PLATFORM_OWNER=true. The internal audit
/// (ops/arc-alloc-2026-10-16/INTERNAL_AUDIT.md) is NOT a sign-off. Driven by
/// ops/arc-alloc-2026-10-16/live-run.sh, which checks the same gate before it ever asks for a key.
///
/// env: SIMULATE_SENDER (rehearsal) | PRIVATE_KEY (approved broadcast only), FEE_RECIPIENT, PLATFORM_OWNER,
///      PLATFORM_FEE_BPS (default 100, max 600), CREATION_FEE_USDC (default 0), MIN_BALANCE_WEI,
///      APP_FEE_BPS (PadFeeRouter's atomic app fee, default 30, max 100),
///      ARC_AUDIT_SIGNOFF_FILE + ARC_AUDIT_SIGNOFF_CODEHASH, ARC_MAINNET_RELEASE_ACK, ALLOW_EOA_PLATFORM_OWNER.
contract DeployArcV4Split is Script {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant POOL_MANAGER = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address internal constant CREATE2 = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 internal constant HOOK_FLAGS = uint160((1 << 13) | (1 << 6) | (1 << 2));
    bytes32 internal constant RELEASE_ACK = keccak256("DEPLOY ARC SPLIT PRIVATE MAINNET 5042");
    /// The one wallet that deploys and owns the Arc launcher (one-wallet policy).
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

    /// Every source file whose text the audit sign-off covers: what is deployed (launcher, its locker
    /// and vault, venue, hook, the token and its deployer library) and this script.
    function releaseFiles() public pure returns (string[] memory f) {
        f = new string[](11);
        f[0] = "src/arc/v2/ArcV4LauncherSplit.sol";
        f[1] = "src/arc/v2/ArcSplitVault.sol";
        f[2] = "src/arc/ArcAllocationVault.sol";
        f[3] = "src/v4/PadV4Venue.sol";
        f[4] = "src/arc/ArcFeeHook.sol";
        f[5] = "src/LaunchToken.sol";
        f[6] = "src/lib/LaunchTokenDeployer.sol";
        f[7] = "src/TimelockLocker.sol";
        f[8] = "script/DeployArcV4Split.s.sol";
        f[9] = "src/PadFeeRouter.sol";
        f[10] = "src/v4/PadFeeHook.sol"; // the venue imports it (its `register` call is typed through it)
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
        // Keyless broadcast = `forge script --unlocked --sender` (an anvil fork that impersonates the
        // owner in the rehearsal, or a wallet bridge): SIGNER_ADDRESS names that sender. A public RPC
        // has no unlocked accounts, so this path can never sign on mainnet by itself.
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
        if (feeRaw > 600) revert FeeConfigOutOfRange();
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
        console2.log("platform fee (bps)       ", uint256(platformFeeBps));
        console2.log("app fee (bps)            ", uint256(appFeeBps));
        console2.log("final platform owner     ", platformOwner);

        if (privateKey == 0) vm.startBroadcast(deployer);
        else vm.startBroadcast(privateKey);

        ArcSplitVault splitImpl = new ArcSplitVault();
        ArcV4LauncherSplit launcher =
            new ArcV4LauncherSplit(ARC_USDC, feeRecipient, platformFeeBps, creationFeeUsdc, address(splitImpl));
        address venue = deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(launcher), POOL_MANAGER));
        bytes memory init = abi.encodePacked(vm.getCode("ArcFeeHook.sol:ArcFeeHook"), abi.encode(POOL_MANAGER, venue, feeRecipient));
        (address hook, bytes32 salt) = _mine(keccak256(init));
        (bool ok,) = CREATE2.call(abi.encodePacked(salt, init));
        if (!ok || hook.code.length == 0) revert HookNotMined();
        IVenueDS(venue).setHook(hook);
        // The app's atomic fee router: the venue's one-shot `feeRouter` (sells without custody).
        PadFeeRouter feeRouter = new PadFeeRouter(feeRecipient, appFeeBps);
        IVenueDS(venue).setFeeRouter(address(feeRouter));
        launcher.wireVenue(venue);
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
                || launcher.platformFeeBps() != platformFeeBps || launcher.creationFeeUsdc() != creationFeeUsdc
                || IVenueDS(venue).pad() != address(launcher) || IVenueDS(venue).hook() != hook
                || IVenueDS(venue).poolManager() != POOL_MANAGER || !IHookDS(hook).flagsOk() || IHookDS(hook).venue() != venue
                || IHookDS(hook).platform() != feeRecipient || address(lock.launchpad()) != address(launcher)
                || launcher.allocVault().launcher() != address(launcher)
                || launcher.allocSigner() != launcher.INITIAL_ALLOC_SIGNER()
                || launcher.allocCapBps() != launcher.DEFAULT_ALLOC_CAP_BPS()
                || IVenueDS(venue).feeRouter() != address(feeRouter) || IVenueDS(venue).LOCK_DURATION() != 90 days
                || feeRouter.feeRecipient() != feeRecipient || feeRouter.appFeeBps() != appFeeBps
                || feeRouter.MAX_APP_FEE_BPS() != 100 || lock.platformShareBps() != 0
                || lock.MAX_PLATFORM_SHARE_BPS() != 5000 || launcher.platformSupplyBps() != 100
                || launcher.MAX_PLATFORM_SUPPLY_BPS() != 100 || launcher.splitVaultImpl() != address(splitImpl)
                || splitImpl.launcher() != address(1)
        ) revert BadPostcondition();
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
        console2.log("ArcV4LauncherSplit       ", address(launcher));
        console2.log("ArcSplitVault (impl)     ", address(splitImpl));
        console2.log("PadV4Venue               ", venue);
        console2.log("ArcFeeHook               ", hook);
        console2.log("TimelockLocker (powers)  ", address(lock));
        console2.log("PadFeeRouter (app fee)   ", address(feeRouter));
        console2.log("ArcAllocationVault       ", address(launcher.allocVault()));
        console2.log("allocSigner              ", launcher.allocSigner());
        console2.log("LaunchTokenDeployer lib  ", address(LaunchTokenDeployer));
        if (platformOwner != deployer) {
            console2.log("ACTION: PLATFORM_OWNER must call acceptOwnership() on all THREE:");
            console2.log(" launcher                 ", address(launcher));
            console2.log(" locker                   ", address(lock));
            console2.log(" fee router               ", address(feeRouter));
        }
        // Machine-readable lines for ops/arc-split-2026-10-17 (the manifest).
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
        else console2.log("SIMULATION ONLY: a broadcast needs the external audit sign-off for ARC_SPLIT_CODE_HASH");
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
        console2.log("ARC_SPLIT_CODE_HASH", vm.toString(h));
        if (!broadcasting) return;
        string memory file = vm.envOr("ARC_AUDIT_SIGNOFF_FILE", string(""));
        if (bytes(file).length == 0 || !vm.exists(file)) revert ExternalAuditAndReleaseRequired();
        if (vm.envOr("ARC_AUDIT_SIGNOFF_CODEHASH", bytes32(0)) != h) revert AuditSignoffIsForOtherCode();
    }

    /// Configuration check, not proof that an arbitrary contract is a genuine Safe.
    function _checkProductionOwner(address candidate) internal view {
        if (candidate.code.length == 0) revert ProductionOwnerRequired();
        address[] memory owners;
        uint256 threshold;
        try IArcProductionOwnerV4S(candidate).getOwners() returns (address[] memory values) {
            owners = values;
        } catch {
            revert ProductionOwnerRequired();
        }
        try IArcProductionOwnerV4S(candidate).getThreshold() returns (uint256 value) {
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
