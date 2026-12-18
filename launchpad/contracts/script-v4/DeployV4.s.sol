// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// ─────────────────────────────────────────────────────────────────────────────────────────
// v4 (TaxHook) venue deploy — the "step 0" script V4_HOOK_FROZEN.md/MAINNET_DEPLOY.md describe.
//
// It lives under script-v4/ (NOT script/) on purpose: src/v4/** is cancun+via_ir and the
// default DeployMainnet compiles at berlin, so importing v4 into the default `script` dir
// would drag v4 into a berlin compilation unit that Foundry rejects. Run it ONLY under the
// v4 profile, which compiles everything cancun+via_ir:
//
//   FOUNDRY_PROFILE=v4 forge script script-v4/DeployV4.s.sol --rpc-url $RPC --broadcast
//
// then restore the default artifacts the other scripts read:  forge build --force
//
// MAINNET IS AUDIT-GATED. The hook is immutable per pool with open HIGH/MED findings — this
// script is for TESTNETS and, post-audit, mainnet. The web preflight independently refuses to
// light the venue on a mainnet chain until the v4-audit attestation is signed.
// ─────────────────────────────────────────────────────────────────────────────────────────

import {Script, console2} from "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {TaxHook} from "../src/v4/TaxHook.sol";
import {HookMiner} from "../src/v4/HookMiner.sol";
import {V4Locker} from "../src/v4/V4Locker.sol";
import {V4Launcher, ILaunchTokenFactory} from "../src/v4/V4Launcher.sol";
import {LaunchTokenFactory} from "../src/LaunchTokenFactory.sol";

contract DeployV4 is Script {
    // Arachnid deterministic-deployment proxy. Inside a broadcast, forge routes `new X{salt}`
    // through THIS address, so the hook must be mined against it, not the deployer EOA. Getting
    // it wrong does not revert at deploy — the pool rejects the hook on first use.
    address constant CREATE2 = 0x4e59b44847b379578588920cA78FbF26c0B4956C;

    /// Only explicitly known test/local networks are exempt from the mainnet audit gate.
    /// A mainnet allowlist previously omitted Arc (5042), treating it as a testnet. New or
    /// unknown chains must require the same release evidence as the known mainnets.
    function _isMainnet(uint256 chainId) internal pure returns (bool) {
        return chainId != 31337 && chainId != 97 && chainId != 11155111 && chainId != 84532
            && chainId != 11155420 && chainId != 1301 && chainId != 421614 && chainId != 46630
            && chainId != 5042002;
    }

    function run() external {
        _checkRelease();
        uint256 pk = vm.envUint("PRIVATE_KEY");
        address deployer = vm.addr(pk);
        address poolManager = vm.envAddress("POOL_MANAGER");
        address positionManager = vm.envAddress("POSITION_MANAGER");
        address weth = vm.envAddress("WETH");
        address platform = vm.envOr("PLATFORM", deployer);
        address platformOwner = vm.envOr("PLATFORM_OWNER", deployer);
        uint16 platformFeeBps = _checkedFee(vm.envOr("PLATFORM_FEE_BPS", uint256(100)));
        require(poolManager.code.length > 0, "POOL_MANAGER has no code");
        require(positionManager.code.length > 0, "POSITION_MANAGER has no code");
        require(weth.code.length > 0, "WETH has no code");
        require(platform != address(0) && platformOwner != address(0), "zero platform/owner");

        // Optional extra quote assets (USDC, USDT). Only allow-list ones that actually exist
        // on this chain — a code-less quote would let a creator pick a pairing that reverts.
        address usdc = vm.envOr("USDC", address(0));
        address usdt = vm.envOr("USDT", address(0));

        console2.log("chain", block.chainid);
        console2.log("deployer", deployer);
        console2.log("poolManager", poolManager);
        console2.log("positionManager", positionManager);
        console2.log("weth", weth);

        vm.startBroadcast(pk);

        // 1. the launcher first — its address is part of the hook's CREATE2 preimage.
        LaunchTokenFactory factory = new LaunchTokenFactory();
        V4Launcher launcher = new V4Launcher(
            IPoolManager(poolManager),
            positionManager,
            ILaunchTokenFactory(address(factory)),
            platform,
            platformFeeBps
        );

        // 2. mine a salt so the hook's low 14 bits ARE its permission flags (0xC4), then CREATE2.
        bytes memory creation =
            abi.encodePacked(type(TaxHook).creationCode, abi.encode(poolManager, address(launcher), weth));
        (address predicted, bytes32 salt) = HookMiner.find(CREATE2, uint160(0xC4), creation);
        TaxHook hook = new TaxHook{salt: salt}(IPoolManager(poolManager), address(launcher), weth);
        require(address(hook) == predicted, "mined address mismatch");
        require(hook.flagsOk(), "hook flags wrong"); // wrong bits do NOT revert on deploy — assert now

        // 3. the locker (hard-codes the launcher as its only caller).
        V4Locker locker = new V4Locker(address(launcher), platformOwner);

        // 4. wire — re-proves the hook flags and ownership on-chain.
        launcher.wire(hook, locker);

        // 5. allow-list the pairing assets that exist here (native WETH always; USDC/USDT if set).
        launcher.setQuote(weth, true);
        if (usdc != address(0)) {
            require(usdc.code.length > 0, "USDC has no code");
            launcher.setQuote(usdc, true);
        }
        if (usdt != address(0)) {
            require(usdt.code.length > 0, "USDT has no code");
            launcher.setQuote(usdt, true);
        }

        vm.stopBroadcast();

        // Read back every immutable/trust edge before printing a deployment as successful.
        // A half-wired or wrong-manager deployment is not recoverable after a pool is live.
        require(address(launcher.poolManager()) == poolManager, "pool manager mismatch");
        require(launcher.positionManager() == positionManager, "position manager mismatch");
        require(address(launcher.hook()) == address(hook), "hook wiring mismatch");
        require(address(launcher.locker()) == address(locker), "locker wiring mismatch");
        require(hook.launchpad() == address(launcher), "hook launchpad mismatch");
        require(locker.launchpad() == address(launcher), "locker launchpad mismatch");
        require(locker.owner() == platformOwner, "locker owner mismatch");
        require(launcher.quoteAllowed(weth), "WETH quote missing");
        require(usdc == address(0) || launcher.quoteAllowed(usdc), "USDC quote missing");
        require(usdt == address(0) || launcher.quoteAllowed(usdt), "USDT quote missing");
        require(address(factory).code.length > 0, "factory missing");
        require(address(hook).code.length > 0, "hook missing");
        require(address(locker).code.length > 0, "locker missing");

        console2.log("=== DEPLOYED ===");
        console2.log("V4Launcher", address(launcher));
        console2.log("TaxHook", address(hook));
        console2.log("V4Locker", address(locker));
        console2.log("LaunchTokenFactory", address(factory));
    }

    function _checkRelease() internal view {
        _checkReleaseInputs(
            block.chainid,
            vm.envOr("EXPECT_CHAIN_ID", uint256(0)),
            vm.envOr("ALLOW_MAINNET_V4", false),
            vm.envOr("V4_AUDIT_REPORT_SHA256", bytes32(0))
        );
    }

    function _checkReleaseInputs(uint256 chainId, uint256 expectChain, bool allowMainnet, bytes32 auditDigest)
        internal
        pure
    {
        require(expectChain != 0, "EXPECT_CHAIN_ID required");
        require(chainId == expectChain, "wrong chain");
        if (_isMainnet(chainId)) {
            require(allowMainnet, "mainnet V4 blocked: set ALLOW_MAINNET_V4");
            require(auditDigest != bytes32(0), "mainnet V4 blocked: audit digest required");
        }
        // Arc's canonical periphery WETH9 address is an UnsupportedProtocol sentinel.
        // Non-empty code there is not proof of a functioning deposit()/transfer() wrapper.
        // This frozen hook cannot service Arc native escrow; Arc needs a separate release.
        require(chainId != 5042 && chainId != 5042002, "Arc requires a dedicated V4 hook release");
    }

    function _checkedFee(uint256 fee) internal pure returns (uint16) {
        require(fee <= 200, "platform fee exceeds 200 bps");
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint16(fee);
    }
}
