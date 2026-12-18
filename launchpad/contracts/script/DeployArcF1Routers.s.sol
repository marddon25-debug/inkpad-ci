// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ArcSwapRouter} from "../src/ArcSwapRouter.sol";
import {CappedSwapRouter} from "../src/CappedSwapRouter.sol";
import {LaunchRouter} from "../src/LaunchRouter.sol";

interface IArcProductionOwnerF1 {
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

interface IFactoryProbeF1 {
    function feeAmountTickSpacing(uint24 fee) external view returns (int24);
}

interface ILaunchpadF1 {
    function feeRecipient() external view returns (address);
    function tradeFeeBps() external view returns (uint16);
    function FEE_TIER() external view returns (uint24);
}

/// @title DeployArcF1Routers - redeploy the three LIVE Arc trade routers with the escrow-on-fail fix (Arc audit
/// F-1). The DEPLOYED routers predate both the owner-settable fee and the F-1 fix, so a Circle-blocklisted platform
/// fee recipient makes the fee leg's transfer revert and FREEZES every sell that touches it. The SOURCE here escrows
/// a fee that cannot be delivered (escrowedFee/escrowedOf + claimEscrow) and lets the trade land. This script ships
/// fresh instances of that fixed source, wired to the SAME params as the live routers.
///
///   LIVE (broken), chain 5042:
///     LaunchRouter     0x4727213D5280B57E3eAE6D1eFF981737A7d695f9  (pad-v3 trade router)
///     ArcSwapRouter    0xd3cC2Eb49a5bD3498E16458662394268bd865411  (DEX, 0.5%)
///     CappedSwapRouter 0x927AD86dAEb89738101cb955d5744Adf78FED076  (DEX, 0.5% + 5% impact cap)
///
/// THE RELEASE GATE (identical in shape to DeployArcV4Split/DeployArcV4Dyn): a keyless simulation is always allowed
/// (SIMULATE_SENDER) and prints ARC_F1_CODE_HASH, the keccak256 of every source file this release deploys or links
/// (RELEASE_FILES = ops/arc-f1-2026-10-22/gate.mjs). A BROADCAST needs an EXTERNAL-AUDIT SIGN-OFF bound to that
/// exact code: ARC_AUDIT_SIGNOFF_FILE must name an existing file and ARC_AUDIT_SIGNOFF_CODEHASH must equal the hash
/// computed here, plus the exact ARC_MAINNET_RELEASE_ACK string, plus a deployer/owner that is the house owner EOA
/// deploying for itself (ALLOW_EOA_PLATFORM_OWNER=true) or a production multisig. INTERNAL_AUDIT.md is NOT a
/// sign-off. These routers are STANDALONE: this script deploys code only and repoints nothing - see
/// ops/arc-f1-2026-10-22/REPOINT.md for what must change (web config; pad.setRouter for new launches) and for the
/// honest limit (already-launched taxed/capped tokens cannot exempt a new LaunchRouter and are not repointable).
///
/// env: SIMULATE_SENDER (rehearsal) | PRIVATE_KEY (approved broadcast only) | SIGNER_ADDRESS (unlocked/fork sender),
///      FEE_RECIPIENT (= platform owner), PLATFORM_OWNER (owner of the two Ownable2Step DEX routers),
///      V3_FACTORY, LAUNCHPAD, BASE (quote), SWAP_FEE_BPS (default 50, cap 100), MIN_BALANCE_WEI,
///      ARC_AUDIT_SIGNOFF_FILE + ARC_AUDIT_SIGNOFF_CODEHASH, ARC_MAINNET_RELEASE_ACK, ALLOW_EOA_PLATFORM_OWNER.
contract DeployArcF1Routers is Script {
    address internal constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address internal constant V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;
    address internal constant LAUNCHPAD = 0xc6f9a1B6836787710CB86d949e9e67b2558E56C1; // pad v3 (the pad new launches use)
    uint24 internal constant FEE_TIER = 3000;
    bytes32 internal constant RELEASE_ACK = keccak256("DEPLOY ARC F1 ROUTERS PRIVATE MAINNET 5042");
    /// The one wallet that deploys and owns the routers (one-wallet policy); also the platform fee recipient.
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
    error TierNotEnabled();
    error LaunchpadMismatch();

    /// Every source file whose text the audit sign-off covers: the three routers, their shared v3 interface, and
    /// this script. (OZ and forge-std are pinned by foundry.lock, as in the other Arc release scripts.)
    function releaseFiles() public pure returns (string[] memory f) {
        f = new string[](5);
        f[0] = "src/ArcSwapRouter.sol";
        f[1] = "src/CappedSwapRouter.sol";
        f[2] = "src/LaunchRouter.sol";
        f[3] = "src/interfaces/IUniswapV3.sol";
        f[4] = "script/DeployArcF1Routers.s.sol";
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

        address factory = vm.envOr("V3_FACTORY", V3_FACTORY);
        address launchpad = vm.envOr("LAUNCHPAD", LAUNCHPAD);
        address base = vm.envOr("BASE", ARC_USDC);
        _checkCanonical(factory, base);
        if (IFactoryProbeF1(factory).feeAmountTickSpacing(FEE_TIER) == 0) revert TierNotEnabled();

        bool broadcasting = vm.isContext(VmSafe.ForgeContext.ScriptBroadcast);
        _checkReleaseApproval(broadcasting);
        uint256 privateKey = broadcasting ? vm.envOr("PRIVATE_KEY", uint256(0)) : 0;
        // Keyless broadcast = `forge script --unlocked --sender` (an anvil fork impersonating the owner, or a wallet
        // bridge): SIGNER_ADDRESS names that sender. A public RPC has no unlocked accounts, so this can never sign
        // on mainnet by itself.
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
        uint256 feeRaw = vm.envOr("SWAP_FEE_BPS", uint256(50));
        if (feeRaw == 0 || feeRaw > 100) revert FeeConfigOutOfRange();
        // forge-lint: disable-next-line(unsafe-typecast)
        uint16 swapFeeBps = uint16(feeRaw);

        // The LaunchRouter inherits its platform fee and recipient FROM THE PAD at construction, so a wrong pad
        // would silently mis-wire it. The fee recipient we deploy the DEX routers with must match the pad's, or the
        // three routers would skim to two different addresses.
        if (ILaunchpadF1(launchpad).FEE_TIER() != FEE_TIER) revert LaunchpadMismatch();
        if (ILaunchpadF1(launchpad).feeRecipient() != feeRecipient) revert LaunchpadMismatch();

        console2.log("Arc chain id             ", block.chainid);
        console2.log("deployer                 ", deployer);
        console2.log("v3 factory               ", factory);
        console2.log("launchpad (pad v3)       ", launchpad);
        console2.log("base/quote               ", base);
        console2.log("fee recipient            ", feeRecipient);
        console2.log("swap fee (bps)           ", uint256(swapFeeBps));
        console2.log("final router owner       ", platformOwner);

        if (privateKey == 0) vm.startBroadcast(deployer);
        else vm.startBroadcast(privateKey);

        ArcSwapRouter arc = new ArcSwapRouter(factory, feeRecipient, swapFeeBps);
        CappedSwapRouter capped = new CappedSwapRouter(factory, feeRecipient, swapFeeBps);
        // LaunchRouter is stateless and has no owner; it reads feeRecipient + tradeFeeBps from the pad.
        LaunchRouter launchRouter = new LaunchRouter(factory, base, FEE_TIER, launchpad);
        if (platformOwner != deployer) {
            arc.transferOwnership(platformOwner); // Ownable2Step: owner must acceptOwnership()
            capped.transferOwnership(platformOwner);
        }
        vm.stopBroadcast();

        uint16 padFeeBps = ILaunchpadF1(launchpad).tradeFeeBps();
        if (
            address(arc.factory()) != factory || arc.feeRecipient() != feeRecipient || arc.feeBps() != swapFeeBps
                || arc.MAX_FEE_BPS() != 100 || address(capped.factory()) != factory
                || capped.feeRecipient() != feeRecipient || capped.feeBps() != swapFeeBps || capped.MAX_FEE_BPS() != 100
                || capped.MAX_IMPACT_BPS() != 500 || address(launchRouter.factory()) != factory
                || address(launchRouter.base()) != base || launchRouter.feeTier() != FEE_TIER
                || address(launchRouter.launchpad()) != launchpad || launchRouter.platformRecipient() != feeRecipient
                || launchRouter.platformFeeBps() != padFeeBps
        ) revert BadPostcondition();
        // THE FIX IS PRESENT: the escrow getters exist on the deployed bytecode (the live routers revert here).
        // A failing fee transfer books into these instead of reverting the trade (see each router's _payFee).
        if (
            arc.escrowedOf(feeRecipient, ARC_USDC) != 0 || capped.escrowedOf(feeRecipient, ARC_USDC) != 0
                || launchRouter.escrowedOf(feeRecipient, ARC_USDC) != 0
        ) revert BadPostcondition();
        if (platformOwner == deployer) {
            if (arc.owner() != deployer || capped.owner() != deployer) revert BadPostcondition();
        } else if (arc.pendingOwner() != platformOwner || capped.pendingOwner() != platformOwner) {
            revert BadPostcondition();
        }

        console2.log("");
        console2.log("ArcSwapRouter (F-1)      ", address(arc));
        console2.log("CappedSwapRouter (F-1)   ", address(capped));
        console2.log("LaunchRouter (F-1)       ", address(launchRouter));
        if (platformOwner != deployer) {
            console2.log("ACTION: PLATFORM_OWNER must acceptOwnership() on ArcSwapRouter and CappedSwapRouter.");
        }
        console2.log("ACTION: repoint per ops/arc-f1-2026-10-22/REPOINT.md (web swapRouter/cappedSwapRouter/router;");
        console2.log("        pad.setRouter(LaunchRouter) for NEW launches). Existing taxed/capped tokens: see doc.");
        // Machine-readable manifest lines for ops/arc-f1-2026-10-22.
        console2.log(string.concat("MANIFEST arcSwapRouter=", vm.toString(address(arc))));
        console2.log(string.concat("MANIFEST cappedSwapRouter=", vm.toString(address(capped))));
        console2.log(string.concat("MANIFEST launchRouter=", vm.toString(address(launchRouter))));
        console2.log(string.concat("MANIFEST codeHash=", vm.toString(codeHash())));
        if (broadcasting) console2.log("DEPLOYED under the external audit sign-off", vm.envOr("ARC_AUDIT_SIGNOFF_FILE", string("")));
        else console2.log("SIMULATION ONLY: a broadcast needs the external audit sign-off for ARC_F1_CODE_HASH");
    }

    function _checkReleaseApproval(bool broadcasting) internal view {
        bytes32 h = codeHash();
        console2.log("ARC_F1_CODE_HASH", vm.toString(h));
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
        try IArcProductionOwnerF1(candidate).getOwners() returns (address[] memory values) {
            owners = values;
        } catch {
            revert ProductionOwnerRequired();
        }
        try IArcProductionOwnerF1(candidate).getThreshold() returns (uint256 value) {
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

    function _checkCanonical(address factory, address base) internal view {
        if (factory.code.length == 0 || base.code.length == 0) revert CanonicalContractMissing();
        if (IERC20Metadata(base).decimals() != 6) revert BadUsdc();
        if (keccak256(bytes(IERC20Metadata(base).symbol())) != keccak256("USDC")) revert BadUsdc();
    }
}
