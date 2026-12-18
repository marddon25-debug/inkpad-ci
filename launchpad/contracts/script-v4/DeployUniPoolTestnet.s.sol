// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import "forge-std/Script.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IUnlockCallback} from "v4-core/src/interfaces/callback/IUnlockCallback.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {BalanceDelta} from "v4-core/src/types/BalanceDelta.sol";
import {ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {UniRouter, IPermit2Lite} from "../src/v4/router/UniRouter.sol";
import {UniPoolHook} from "../src/v4/unipool/UniPoolHook.sol";
import {UniBook, IUniPoolHookView} from "../src/v4/unipool/UniBook.sol";

/// Plain 18-dp test token (testnet only).
contract UniTestToken {
    string public constant name = "UniPad Test";
    string public constant symbol = "UNIT";
    uint8 public constant decimals = 18;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    constructor(address to, uint256 supply) {
        totalSupply = supply;
        balanceOf[to] = supply;
        emit Transfer(address(0), to, supply);
    }

    function approve(address s, uint256 v) external returns (bool) {
        allowance[msg.sender][s] = v;
        emit Approval(msg.sender, s, v);
        return true;
    }

    function transfer(address to, uint256 v) external returns (bool) {
        balanceOf[msg.sender] -= v;
        balanceOf[to] += v;
        emit Transfer(msg.sender, to, v);
        return true;
    }

    function transferFrom(address f, address to, uint256 v) external returns (bool) {
        uint256 a = allowance[f][msg.sender];
        if (a != type(uint256).max) allowance[f][msg.sender] = a - v;
        balanceOf[f] -= v;
        balanceOf[to] += v;
        emit Transfer(f, to, v);
        return true;
    }
}

/// Adds full-range liquidity to a pool, paying from the caller (who approved this contract). Testnet helper.
contract UniPoolSeeder is IUnlockCallback {
    IPoolManager public immutable pm;

    constructor(IPoolManager pm_) {
        pm = pm_;
    }

    function add(PoolKey calldata k, int24 lo, int24 hi, int256 liquidity) external {
        pm.unlock(abi.encode(msg.sender, k, lo, hi, liquidity));
    }

    function unlockCallback(bytes calldata d) external returns (bytes memory) {
        require(msg.sender == address(pm), "pm");
        (address payer, PoolKey memory k, int24 lo, int24 hi, int256 liq) = abi.decode(d, (address, PoolKey, int24, int24, int256));
        (BalanceDelta delta,) = pm.modifyLiquidity(k, ModifyLiquidityParams(lo, hi, liq, 0), "");
        _pay(payer, k.currency0, delta.amount0());
        _pay(payer, k.currency1, delta.amount1());
        return "";
    }

    function _pay(address payer, Currency c, int128 a) internal {
        if (a >= 0) return;
        pm.sync(c);
        (bool ok,) = Currency.unwrap(c).call(abi.encodeWithSelector(0x23b872dd, payer, address(pm), uint256(int256(-a))));
        require(ok, "pay");
        pm.settle();
    }
}

/// Arc TESTNET (5042002) deploy of the UniPool stack: hook (CREATE2-mined flag address), book, router, a test token
/// and a liquidity seeder, then a UNIT/USDC UniPool. Nothing here touches USDC (forge cannot simulate Arc's
/// precompile-backed USDC): liquidity, book deposits and trades are sent by script-v4/unipool-testnet-e2e.mjs.
///   FOUNDRY_PROFILE=v4 forge script script-v4/DeployUniPoolTestnet.s.sol --rpc-url https://rpc.testnet.arc.network \
///     --private-key <testnet throwaway> --broadcast
contract DeployUniPoolTestnet is Script {
    address constant PM = 0x8366a39CC670B4001A1121B8F6A443A643e40951;
    address constant PERMIT2 = 0x000000000022D473030F116dDEE9F6B43aC78BA3;
    address constant CREATE2 = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant FEE_WALLET = 0xa6274c9b22C127143B201294EDdc51C344444444;

    function run() external {
        require(block.chainid == 5042002, "Arc testnet only");
        address me = msg.sender;
        bytes memory init = abi.encodePacked(type(UniPoolHook).creationCode, abi.encode(IPoolManager(PM), me, FEE_WALLET, uint16(5)));
        bytes32 initHash = keccak256(init);
        bytes32 salt;
        address hookAt;
        for (uint256 i;; ++i) {
            salt = bytes32(i);
            hookAt = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), CREATE2, salt, initHash)))));
            if (uint160(hookAt) & 0x3FFF == 0x20C4 && hookAt.code.length == 0) break;
        }
        console2.log("hook salt", uint256(salt));

        vm.startBroadcast();
        (bool ok,) = CREATE2.call(abi.encodePacked(salt, init));
        require(ok && hookAt.code.length > 0, "hook deploy");
        UniBook book = new UniBook(IUniPoolHookView(hookAt));
        UniRouter router = new UniRouter(IPoolManager(PM), IPermit2Lite(PERMIT2), FEE_WALLET, 30, me, new address[](0));
        UniTestToken unit = new UniTestToken(me, 1_000_000e18);
        UniPoolSeeder seeder = new UniPoolSeeder(IPoolManager(PM));
        // UNIT at 0.001 USDC: raw tokens per raw USDC = 1e15 (or its inverse, by currency order)
        (Currency c0, Currency c1) = USDC < address(unit) ? (Currency.wrap(USDC), Currency.wrap(address(unit))) : (Currency.wrap(address(unit)), Currency.wrap(USDC));
        uint160 sqrtP = USDC < address(unit) ? uint160(31622776601683793319988935 * (uint256(1) << 96) / 1e18) : uint160((uint256(1) << 96) * 1e18 / 31622776601683793319988935);
        PoolKey memory key = UniPoolHook(hookAt).createPool(c0, c1, 60, sqrtP, 500, 5, me);
        vm.stopBroadcast();

        string memory o = "unipool";
        vm.serializeAddress(o, "hook", hookAt);
        vm.serializeAddress(o, "book", address(book));
        vm.serializeAddress(o, "router", address(router));
        vm.serializeAddress(o, "token", address(unit));
        vm.serializeAddress(o, "seeder", address(seeder));
        vm.serializeAddress(o, "currency0", Currency.unwrap(key.currency0));
        vm.serializeAddress(o, "currency1", Currency.unwrap(key.currency1));
        vm.serializeUint(o, "chainId", block.chainid);
        string memory out = vm.serializeBytes32(o, "poolId", keccak256(abi.encode(key)));
        vm.writeJson(out, "./deployments/unipool-5042002.json");
        console2.log("hook", hookAt);
        console2.log("book", address(book));
        console2.log("router", address(router));
        console2.log("token", address(unit));
    }
}
