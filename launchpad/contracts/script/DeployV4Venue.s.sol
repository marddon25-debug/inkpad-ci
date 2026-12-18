// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {HookMiner} from "../src/v4/HookMiner.sol";
import {PadFeeRouter} from "../src/PadFeeRouter.sol";

// IMPORTANT: this script must NOT `import` src/v4 contracts (PadV4Venue / PadFeeHook) or v4-core (IPoolManager). The
// execnew profile pins script/** to berlin, and Foundry compiles a berlin file's imports in its unit - importing a
// v4 contract here would drag v4-core into berlin and fail with "tstore/tload only available for Cancun", breaking
// the whole-repo execnew build. The repo convention (see DeployMainnet.s.sol) is to reach v4 by ARTIFACT:
// `deployCode("PadV4Venue.sol:PadV4Venue", ...)` + `vm.getCode("PadFeeHook.sol:PadFeeHook")`, which load the
// already-cancun-compiled bytecode, and to drive them through ABI-identical interfaces. HookMiner and PadFeeRouter are
// v4-core-free, so they stay as normal imports.

interface IPadV32 {
    function admin() external view returns (address);
    function feeRecipient() external view returns (address);
    function v3lpOff() external view returns (bool);
    function router() external view returns (address);
    function graduator() external view returns (address);
    function setRouter(address r) external;
    function setGraduator(address g) external;
    function setV3lpOff() external;
}

/// ABI-identical to PadV4Venue (the methods this script calls); address-typed, so no src/v4 import.
interface IV4Venue {
    function setFeeRouter(address r) external;
    function setHook(address h) external;
    function hook() external view returns (address);
    function pad() external view returns (address);
    function feeRouter() external view returns (address);
    function LOCK_DURATION() external view returns (uint64);
}

/// ABI-identical to PadFeeHook (the views this script post-checks).
interface IV4Hook {
    function flagsOk() external view returns (bool);
    function venue() external view returns (address);
    function platform() external view returns (address);
}

/// @notice PAD v3.2 on a Uniswap-v4 chain, step 2 (after DeployMainnet with PAD_V32 + PAD_V4_VENUE):
/// deploy PadV4Venue for the pad, CREATE2-mine and deploy its PadFeeHook (flags 0x2044) through the
/// deterministic deployer, bind them, and wire the venue as the pad's ROUTER (direct launches + the
/// opening buy + the bundler) and GRADUATOR (curve graduations). Compile/run with FOUNDRY_PROFILE=execnew
/// (cancun execution; every pad contract byte-identical to `out/`, the venue + hook are the bytes the fork
/// tests run). v4 contracts are reached by artifact (deployCode / getCode) - see the note above.
///
/// env: PRIVATE_KEY (or an unlocked --sender), PAD, POOL_MANAGER (the chain's Uniswap v4 PoolManager),
/// FEE_ROUTER (the pad's PadFeeRouter from DeployMainnet; unset = deploy one here at APP_FEE_BPS, default 30).
///
/// OWNER DECISION 2026-10-17 #6 / internal review F2: the venue's one-shot `setFeeRouter` (the only seller-on-
/// behalf `sellFor` accepts) is called IN THIS BROADCAST, right after the venue exists and before the venue is
/// wired to the pad - i.e. before any pool can be opened - and post-checked below.
contract DeployV4Venue is Script {
    address constant CREATE2 = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    uint160 constant FLAGS = uint160((1 << 13) | (1 << 6) | (1 << 2));

    function run() external returns (address venue, address hook) {
        IPadV32 pad = IPadV32(vm.envAddress("PAD"));
        address pm = vm.envAddress("POOL_MANAGER");
        require(pm.code.length > 0, "POOL_MANAGER holds no code on this chain");
        require(CREATE2.code.length > 0, "no deterministic CREATE2 deployer on this chain");
        require(pad.v3lpOff(), "pad is not a v3.2 pad (v3lpOff not set by DeployMainnet)");
        require(pad.router() == address(0) && pad.graduator() == address(0), "pad already wired");
        address frEnv = vm.envOr("FEE_ROUTER", address(0));
        if (frEnv != address(0)) {
            require(frEnv.code.length > 0, "FEE_ROUTER holds no code");
            require(PadFeeRouter(frEnv).feeRecipient() == pad.feeRecipient(), "FEE_ROUTER pays another recipient");
        }
        uint256 pk = vm.envOr("PRIVATE_KEY", uint256(0));
        if (pk != 0) vm.startBroadcast(pk);
        else vm.startBroadcast();
        address v = deployCode("PadV4Venue.sol:PadV4Venue", abi.encode(address(pad), pm));
        address fr = frEnv != address(0)
            ? frEnv
            : address(new PadFeeRouter(pad.feeRecipient(), uint16(vm.envOr("APP_FEE_BPS", uint256(30)))));
        IV4Venue(v).setFeeRouter(fr); // before any pool (the venue is not even wired to the pad yet)
        bytes memory creation =
            abi.encodePacked(vm.getCode("PadFeeHook.sol:PadFeeHook"), abi.encode(pm, v, pad.feeRecipient()));
        (address predicted, bytes32 salt) = HookMiner.find(CREATE2, FLAGS, creation);
        (bool ok,) = CREATE2.call(abi.encodePacked(salt, creation));
        require(ok && predicted.code.length > 0, "hook CREATE2 failed");
        IV4Venue(v).setHook(predicted);
        pad.setRouter(v);
        pad.setGraduator(v);
        vm.stopBroadcast();
        venue = v;
        hook = predicted;
        // post-conditions
        require(IV4Hook(predicted).flagsOk(), "hook flags");
        require(IV4Hook(predicted).venue() == venue && IV4Hook(predicted).platform() == pad.feeRecipient(), "hook wiring");
        require(IV4Venue(v).hook() == predicted && IV4Venue(v).pad() == address(pad), "venue wiring");
        require(pad.router() == venue && pad.graduator() == venue, "pad wiring");
        require(IV4Venue(v).feeRouter() == fr, "venue fee router");
        require(PadFeeRouter(fr).feeRecipient() == pad.feeRecipient() && PadFeeRouter(fr).appFeeBps() <= 100, "fee router");
        require(IV4Venue(v).LOCK_DURATION() == 90 days, "venue lock is not 90 days");
        console2.log("PadFeeRouter", fr);
        console2.log("PadV4Venue", venue);
        console2.log("PadFeeHook", predicted);
    }
}
