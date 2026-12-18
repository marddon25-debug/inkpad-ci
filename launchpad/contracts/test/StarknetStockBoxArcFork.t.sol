// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {StarknetStockBox, StarknetStockBoxFactory} from "../src/mirror/StarknetStockBox.sol";
import {StarknetStockBoxAddress} from "../script/StarknetStockBoxDeploy.s.sol";

/// Arc's USDC predeploy (0x3600…) calls two node precompiles whose code is the single byte 0xef, which revm can't run
/// (OpcodeNotFound): 0x1800…00 moves native balance, 0x1800…01 answers `isBlocklisted` (the only two precompiles in its
/// implementation's bytecode, read 2026-12-09). These stand in for them: the same calls (selectors read from that
/// bytecode) on the real native balances, and "not blocklisted". Everything else in these tests is the real Arc mainnet
/// code and state: the USDC predeploy itself, Circle's CCTP V2, Relay's depository and router, the Uni stock hub, CCIP,
/// UniWarpHub, Hyperlane's mailbox and gas paymaster. script/starknet-stock-box-simulate.mjs runs the USDC legs on the
/// live node itself (eth_simulateV1), real precompiles included.
contract ArcNativePrecompileMock {
    Vm constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 public supply; // slot 0, seeded from the live totalSupply

    function transfer(address from, address to, uint256 value) external returns (bool) {
        require(msg.sender == 0x3600000000000000000000000000000000000000, "only the USDC predeploy");
        require(from.balance >= value, "native balance");
        VM.deal(from, from.balance - value);
        VM.deal(to, to.balance + value);
        return true;
    }

    function mint(address to, uint256 value) external returns (bool) {
        require(msg.sender == 0x3600000000000000000000000000000000000000, "only the USDC predeploy");
        VM.deal(to, to.balance + value);
        supply += value;
        return true;
    }

    function burn(address from, uint256 value) external returns (bool) {
        require(msg.sender == 0x3600000000000000000000000000000000000000, "only the USDC predeploy");
        require(from.balance >= value, "native balance");
        VM.deal(from, from.balance - value);
        supply -= value;
        return true;
    }

    function totalSupply() external view returns (uint256) {
        return supply;
    }
}

contract ArcBlocklistPrecompileMock {
    function isBlocklisted(address) external pure returns (bool) {
        return false;
    }
}

interface IUniWarpHub {
    struct Remote { uint32 domain; bytes32 router; uint256 gas; }
    struct RouteSpec { uint32 home; bytes32 homeToken; address deployer; string name; string symbol; uint8 decimals; uint32[] evm; Remote[] ext; }
    function deployRoute(bytes calldata collateralCode, bytes calldata syntheticCode, RouteSpec calldata spec) external returns (address);
}

interface IHypRouter {
    function quoteGasPayment(uint32) external view returns (uint256);
    function handle(uint32 origin, bytes32 sender, bytes calldata message) external payable;
    function mailbox() external view returns (address);
    function routers(uint32) external view returns (bytes32);
}

interface IRelayDepository {
    struct Call { address to; bytes data; uint256 value; bool allowFailure; }
    struct CallRequest { Call[] calls; uint256 nonce; uint256 expiration; }
    function execute(CallRequest calldata request, bytes calldata signature) external;
    function depositNative(address depositor, bytes32 id) external payable;
}

interface IMirrorHubView {
    function quoteRedeemTo(address token, uint256 amount, address to) external view returns (uint256);
    function sellRouter() external view returns (address);
}

interface ITokenMessengerView {
    function remoteTokenMessengers(uint32) external view returns (bytes32);
    function getMinFeeAmount(uint256) external view returns (uint256);
}

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function totalSupply() external view returns (uint256);
}

/// Fronts the CCIP fee to `sell` from a contract that refuses its repayment (audit F2).
contract RefusingFronter {
    function front(StarknetStockBox box, StarknetStockBox.Order calldata o) external payable { box.sell{value: msg.value}(o); }
    receive() external payable { revert("no"); }
}

/// The whole Starknet stock route on an Arc MAINNET fork (nothing is broadcast). Run:
///   ARC_RPC_URL=https://arc.drpc.org forge test --match-path test/StarknetStockBoxArcFork.t.sol -vv
/// Optional, a live Relay deposit (RelayRouter.multicall from api.relay.link/quote, origin Arc native USDC):
///   RELAY_QUOTE_TO=0x0729… RELAY_QUOTE_DATA=0x… RELAY_QUOTE_VALUE=… (wei) — see STARKNET_STOCK_ROUTE_DEPLOY.md.
/// What the fork can't hold, and stands in for: Circle's forwarded mint onto the pay box and Relay's payout of a sale
/// (both are native credits: vm.deal), the courier's fast mint to the deliver box (deal of the real Uni stock), Relay's
/// allocator key (its storage slot is pointed at a test key, then the REAL depository.execute pays the refund), and the
/// Hyperlane delivery out of Starknet (the real Arc router's `handle`, called as its real mailbox).
contract StarknetStockBoxArcForkTest is Test {
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant PRECOMPILE = 0x1800000000000000000000000000000000000000;
    address constant TOKEN_MESSENGER = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
    address constant HUB = 0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49;
    address constant SELL_ROUTER = 0xB0e2f613448c893b6D92D18A3fe260069574fD4c;
    address constant RELAY_ROUTER = 0x0729E2a4716d9f7dD17858d5d504426D228697f7;
    address constant DEPOSITORY = 0x4cD00E387622C35bDDB9b4c962C136462338BC31;
    address constant WARP_HUB = 0x5944E9c52e1278FFa66D42b8DEc7D643cE6b585B; // UniWarpHub on Arc
    address constant TSLA = 0x5d5226bf7b0FA7A878ff6eCd9D61B07a55C48115; // "Uni Tesla" (UniTSLA, 18 dp)
    uint32 constant STARKNET = 358974494;
    bytes32 constant SN = bytes32(uint256(0x05a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d)); // the buyer
    bytes32 constant COPY = bytes32(uint256(0x04c0ffee0000000000000000000000000000000000000000000000000000c0de)); // its S-TSLA copy
    bytes32 constant DISPATCH = keccak256("Dispatch(address,uint32,bytes32,bytes)");
    bytes32 constant DEPOSIT_FOR_BURN = keccak256("DepositForBurn(address,uint256,address,bytes32,uint32,bytes32,bytes32,uint256,uint32,bytes)");
    uint256 constant ALLOCATOR_KEY = 0xA110C;

    StarknetStockBoxFactory f;
    address warp; // UniTSLA's Arc <-> Starknet route on Arc (the home, collateral router)
    address keeper = makeAddr("keeper");
    address routeDeployer = makeAddr("routeDeployer");
    uint256 routeGas;

    function setUp() public {
        // ARC_FORK_BLOCK pins the fork (0 = latest)
        uint256 blk = vm.envOr("ARC_FORK_BLOCK", uint256(0));
        string memory url = vm.envOr("ARC_RPC_URL", string("https://arc.drpc.org"));
        if (blk == 0) vm.createSelectFork(url);
        else vm.createSelectFork(url, blk);
        vm.setEvmVersion("cancun");
        assertEq(block.chainid, 5042, "Arc mainnet");
        // the USDC predeploy's native-balance precompile, seeded with the live supply
        // (the predeploy's own totalSupply goes through the precompile too: read it from the node)
        uint256 supply = abi.decode(vm.rpc("eth_call", '[{"to":"0x3600000000000000000000000000000000000000","data":"0x18160ddd"},"latest"]'), (uint256));
        assertGt(supply, 0, "live USDC supply");
        vm.etch(PRECOMPILE, address(new ArcNativePrecompileMock()).code);
        vm.allowCheatcodes(PRECOMPILE);
        vm.store(PRECOMPILE, bytes32(0), bytes32(supply * 1e12));
        vm.etch(address(uint160(PRECOMPILE) + 1), address(new ArcBlocklistPrecompileMock()).code);
        // the factory exactly as the deploy script puts it: the deterministic CREATE2 deployer, the script's salt
        f = _deployFactory();
        warp = _route();
        vm.deal(keeper, 100e18);
    }

    function _deployFactory() internal returns (StarknetStockBoxFactory) {
        address want = StarknetStockBoxAddress.factory();
        if (want.code.length == 0) {
            (bool ok, bytes memory ret) = StarknetStockBoxAddress.CREATE2_DEPLOYER.call(
                abi.encodePacked(StarknetStockBoxAddress.SALT, type(StarknetStockBoxFactory).creationCode)
            );
            require(ok && address(bytes20(ret)) == want, "deterministic deploy");
        }
        return StarknetStockBoxFactory(want);
    }

    /// One Uni stock's Starknet copy route on Arc, deployed the way the Mirror tab does it (UniWarpHub.deployRoute,
    /// ownerless once deployed). The copy's address on Starknet is a stand-in.
    function _route() internal returns (address router) {
        bytes memory coll = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        bytes memory syn = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20.hex"));
        uint32[] memory evm = new uint32[](1);
        evm[0] = 5042;
        IUniWarpHub.Remote[] memory ext = new IUniWarpHub.Remote[](1);
        ext[0] = IUniWarpHub.Remote(STARKNET, COPY, 64_000);
        IUniWarpHub.RouteSpec memory s = IUniWarpHub.RouteSpec(5042, bytes32(uint256(uint160(TSLA))), routeDeployer, "Uni Tesla", "UniTSLA", 18, evm, ext);
        vm.prank(routeDeployer);
        uint256 g = gasleft();
        router = IUniWarpHub(WARP_HUB).deployRoute(coll, syn, s);
        routeGas = g - gasleft();
        assertEq(IHypRouter(router).routers(STARKNET), COPY);
    }

    // ------------------------------------------------------------------ orders

    function _deliver(bytes32 salt) internal view returns (StarknetStockBox.Order memory) {
        return StarknetStockBox.Order({
            snUser: SN, buy: true, stock: TSLA, warp: warp, relayTo: address(0), relayHash: bytes32(0), relayValue: 0,
            deadline: uint64(block.timestamp + 3600), cctpFeeBps: 2, salt: salt
        });
    }

    /// The pay box's order: the deliver order's user, stock and route, plus the Relay deposit (a new struct: `p = d`
    /// would alias the deliver order in memory).
    function _pay(StarknetStockBox.Order memory d, address to, bytes memory data, uint256 value) internal view returns (StarknetStockBox.Order memory p) {
        p = StarknetStockBox.Order({
            snUser: d.snUser, buy: true, stock: d.stock, warp: d.warp, relayTo: to, relayHash: keccak256(data), relayValue: value,
            deadline: uint64(block.timestamp + 300), cctpFeeBps: d.cctpFeeBps, salt: keccak256(abi.encode(d.salt, "pay"))
        });
    }

    function _sale(bytes32 salt) internal view returns (StarknetStockBox.Order memory o) {
        o = _deliver(salt);
        o.buy = false;
    }

    /// Relay protocol v2's native deposit on Arc: `depositNative(depositor, requestId)` into its depository.
    function _depositData(address depositor, bytes32 id) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(IRelayDepository.depositNative.selector, depositor, id);
    }

    function _box(StarknetStockBox.Order memory o) internal view returns (StarknetStockBox) {
        return StarknetStockBox(payable(f.boxOf(o)));
    }

    // ------------------------------------------------------------------ log readers

    function _dispatch(Vm.Log[] memory logs) internal pure returns (bool found, uint32 dest, bytes32 recipient, bytes32 to, uint256 amount) {
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].topics.length == 4 && logs[i].topics[0] == DISPATCH) {
                bytes memory m = abi.decode(logs[i].data, (bytes));
                // Hyperlane message: version 1, nonce 4, origin 4, sender 32, destination 4, recipient 32, body
                // (TokenMessage: recipient 32, amount 32)
                bytes32 a; bytes32 b;
                assembly { a := mload(add(m, add(32, 77))) b := mload(add(m, add(32, 109))) }
                return (true, uint32(uint256(logs[i].topics[2])), logs[i].topics[3], a, uint256(b));
            }
        }
    }

    struct Burn { bool found; uint256 amount; address depositor; bytes32 mintRecipient; uint32 domain; bytes32 destMessenger; bytes32 destCaller; uint256 maxFee; uint32 threshold; }

    function _burn(Vm.Log[] memory logs) internal pure returns (Burn memory b) {
        for (uint256 i; i < logs.length; i++) {
            if (logs[i].emitter == TOKEN_MESSENGER && logs[i].topics[0] == DEPOSIT_FOR_BURN) {
                b.found = true;
                b.depositor = address(uint160(uint256(logs[i].topics[2])));
                b.threshold = uint32(uint256(logs[i].topics[3]));
                (b.amount, b.mintRecipient, b.domain, b.destMessenger, b.destCaller, b.maxFee,) =
                    abi.decode(logs[i].data, (uint256, bytes32, uint32, bytes32, bytes32, uint256, bytes));
            }
        }
    }

    function _checkHome(Vm.Log[] memory logs, address box, uint256 amount, uint16 bps) internal view {
        Burn memory b = _burn(logs);
        assertTrue(b.found, "CCTP DepositForBurn");
        assertEq(b.amount, amount, "burned amount");
        assertEq(b.depositor, box);
        assertEq(b.mintRecipient, SN, "minted to the Starknet user");
        assertEq(b.domain, 25, "Starknet's CCTP domain");
        assertEq(b.destMessenger, ITokenMessengerView(TOKEN_MESSENGER).remoteTokenMessengers(25));
        assertEq(b.destCaller, bytes32(0), "anyone may mint it on Starknet");
        assertEq(b.maxFee, (amount * bps + 9_999) / 10_000, "fee cap");
        assertEq(b.threshold, 1000, "fast");
        assertLt(box.balance, 1e12, "nothing but sub-micro dust left");
    }

    /// The real Relay depository's refund: an allocator-signed call request paying `to` (the allocator slot is pointed
    /// at a test key; the execution is the depository's own code).
    function _relayRefund(address to, uint256 value) internal {
        vm.store(DEPOSITORY, bytes32(uint256(1)), bytes32(uint256(uint160(vm.addr(ALLOCATOR_KEY)))));
        IRelayDepository.Call[] memory calls = new IRelayDepository.Call[](1);
        calls[0] = IRelayDepository.Call(to, "", value, false);
        IRelayDepository.CallRequest memory r = IRelayDepository.CallRequest(calls, uint256(keccak256(abi.encode(to, value))), block.timestamp + 600);
        bytes32 callHash = keccak256(abi.encode(keccak256("Call(address to,bytes data,uint256 value,bool allowFailure)"), to, keccak256(""), value, false));
        bytes32 structHash = keccak256(abi.encode(
            keccak256("CallRequest(Call[] calls,uint256 nonce,uint256 expiration)Call(address to,bytes data,uint256 value,bool allowFailure)"),
            keccak256(abi.encodePacked(callHash)), r.nonce, r.expiration
        ));
        bytes32 domain = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("RelayDepository"), keccak256("1"), block.chainid, DEPOSITORY
        ));
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(ALLOCATOR_KEY, keccak256(abi.encodePacked("\x19\x01", domain, structHash)));
        IRelayDepository(DEPOSITORY).execute(r, abi.encodePacked(rr, s, v));
    }

    /// A sale's copy landing on Arc: the real router's `handle`, called as its mailbox, releases locked UniTSLA.
    function _landFromStarknet(address box, uint256 amount) internal {
        deal(TSLA, warp, IERC20Min(TSLA).balanceOf(warp) + amount, true); // collateral the copies stand for
        vm.prank(IHypRouter(warp).mailbox());
        IHypRouter(warp).handle(STARKNET, COPY, abi.encodePacked(bytes32(uint256(uint160(box))), amount));
        assertEq(IERC20Min(TSLA).balanceOf(box), amount, "the copy landed in the sell box");
    }

    // ------------------------------------------------------------------ the live constants

    function test_fork_constantsAreLiveOnArc() public view {
        StarknetStockBox impl = StarknetStockBox(payable(f.implementation()));
        assertEq(impl.orderHash(), bytes32(uint256(1)), "implementation locked");
        assertEq(IMirrorHubView(HUB).sellRouter(), SELL_ROUTER, "the hub's instant sell router");
        assertEq(ITokenMessengerView(TOKEN_MESSENGER).remoteTokenMessengers(25), bytes32(0x07d421b9ca8aa32df259965cda8acb93f7599f69209a41872ae84638b2a20f2a), "CCTP to Starknet");
        assertEq(ITokenMessengerView(TOKEN_MESSENGER).getMinFeeAmount(1e6), 0, "no on-chain CCTP minimum fee today");
        assertGt(RELAY_ROUTER.code.length, 0);
        assertGt(DEPOSITORY.code.length, 0);
        assertEq(impl.USDC(), USDC);
        assertEq(impl.HUB(), HUB);
        assertEq(impl.TOKEN_MESSENGER(), TOKEN_MESSENGER);
        assertEq(impl.RELAY_A(), RELAY_ROUTER);
        assertEq(impl.RELAY_B(), DEPOSITORY);
    }

    function test_fork_deployIsDeterministic_andItsGas() public {
        // a second copy elsewhere, measured (the script deploys through the same deployer with the same salt)
        bytes32 salt = keccak256("measure");
        uint256 g = gasleft();
        (bool ok, bytes memory ret) = StarknetStockBoxAddress.CREATE2_DEPLOYER.call(abi.encodePacked(salt, type(StarknetStockBoxFactory).creationCode));
        uint256 used = g - gasleft();
        assertTrue(ok);
        emit log_named_uint("factory + implementation deploy gas", used);
        emit log_named_address("factory (script salt)", address(f));
        emit log_named_address("implementation", f.implementation());
        assertEq(address(f), vm.computeCreate2Address(StarknetStockBoxAddress.SALT, keccak256(type(StarknetStockBoxFactory).creationCode), StarknetStockBoxAddress.CREATE2_DEPLOYER));
        assertEq(f.implementation(), vm.computeCreateAddress(address(f), 1));
        assertTrue(address(bytes20(ret)) != address(f), "another salt, another factory");
    }

    function test_fork_routeSetupGas() public {
        emit log_named_uint("UniWarpHub.deployRoute gas (Arc home router, Starknet copy enrolled)", routeGas);
        assertGt(routeGas, 0);
    }

    // ------------------------------------------------------------------ buy

    function test_fork_buy_runForwardDeliver() public {
        uint256 usdcIn = 25e6;
        StarknetStockBox.Order memory d = _deliver(keccak256("buy-1"));
        bytes memory data = _depositData(f.boxOf(d), keccak256("relay request 1"));
        StarknetStockBox.Order memory p = _pay(d, DEPOSITORY, data, usdcIn * 1e12);
        StarknetStockBox pay = _box(p);
        StarknetStockBox del = _box(d);

        // 1. Circle's forwarded mint lands on the (not yet opened) pay box
        vm.deal(address(pay), usdcIn * 1e12);
        assertEq(IERC20Min(USDC).balanceOf(address(pay)), usdcIn, "the 6 dp face of the same balance");

        // 2. the keeper opens it and runs exactly the quoted Relay deposit
        uint256 dep0 = DEPOSITORY.balance;
        vm.startPrank(keeper);
        uint256 g = gasleft();
        f.open(p);
        emit log_named_uint("open gas", g - gasleft());
        vm.expectRevert(StarknetStockBox.BadOrder.selector);
        pay.run(p, _depositData(keeper, keccak256("relay request 1"))); // any other calldata: refused
        g = gasleft();
        pay.run(p, data);
        emit log_named_uint("run gas (Relay depositNative)", g - gasleft());
        vm.expectRevert(StarknetStockBox.Done.selector);
        pay.run(p, data);
        vm.stopPrank();
        assertEq(DEPOSITORY.balance - dep0, usdcIn * 1e12, "Relay's depository holds the deposit");
        assertEq(address(pay).balance, 0);

        // 3. Relay filled on Robinhood; the courier fast-mints the Uni stock to the deliver box
        deal(TSLA, address(del), 0.0625e18, true);

        // 4. the keeper forwards it over Hyperlane to the buyer's Starknet address, paying the fee itself
        uint256 fee = IHypRouter(warp).quoteGasPayment(STARKNET);
        emit log_named_uint("Hyperlane fee Arc -> Starknet (wei of USDC)", fee);
        assertGt(fee, 0);
        uint256 k0 = keeper.balance;
        uint256 locked0 = IERC20Min(TSLA).balanceOf(warp);
        vm.startPrank(keeper);
        f.open(d);
        vm.recordLogs();
        g = gasleft();
        del.forward{value: fee}(d);
        emit log_named_uint("forward gas", g - gasleft());
        vm.stopPrank();
        (bool found, uint32 dest, bytes32 recipient, bytes32 to, uint256 amount) = _dispatch(vm.getRecordedLogs());
        assertTrue(found, "Hyperlane Dispatch");
        assertEq(dest, STARKNET);
        assertEq(recipient, COPY, "to the route's Starknet copy");
        assertEq(to, SN, "for the buyer");
        assertEq(amount, 0.0625e18);
        assertEq(IERC20Min(TSLA).balanceOf(warp) - locked0, 0.0625e18, "locked on Arc behind the copy");
        assertEq(IERC20Min(TSLA).balanceOf(address(del)), 0);
        assertEq(k0 - keeper.balance, fee, "the keeper paid exactly Hyperlane's fee");
    }

    function test_fork_buy_liveRelayQuote() public {
        bytes memory data = vm.envOr("RELAY_QUOTE_DATA", bytes(""));
        vm.skip(data.length == 0);
        address to = vm.envAddress("RELAY_QUOTE_TO");
        uint256 value = vm.envUint("RELAY_QUOTE_VALUE");
        StarknetStockBox.Order memory p = _pay(_deliver(keccak256("live")), to, data, value);
        StarknetStockBox pay = _box(p);
        vm.deal(address(pay), value);
        vm.startPrank(keeper);
        f.open(p);
        uint256 g = gasleft();
        pay.run(p, data);
        emit log_named_uint("run gas (live Relay quote)", g - gasleft());
        vm.stopPrank();
        assertEq(address(pay).balance, 0, "the live Relay deposit took exactly the quoted value");
        assertTrue(pay.ran());
    }

    function test_fork_buy_notRunByDeadline_goesHome() public {
        uint256 usdcIn = 25e6;
        StarknetStockBox.Order memory d = _deliver(keccak256("buy-late"));
        bytes memory data = _depositData(f.boxOf(d), keccak256("late"));
        StarknetStockBox.Order memory p = _pay(d, DEPOSITORY, data, usdcIn * 1e12);
        StarknetStockBox pay = _box(p);
        vm.deal(address(pay), usdcIn * 1e12);
        f.open(p);
        vm.expectRevert(StarknetStockBox.TooEarly.selector);
        pay.home(p);
        vm.warp(uint256(p.deadline) + 1);
        vm.expectRevert(StarknetStockBox.TooLate.selector);
        pay.run(p, data);
        vm.recordLogs();
        uint256 g = gasleft();
        pay.home(p);
        emit log_named_uint("home gas (CCTP fast to Starknet)", g - gasleft());
        _checkHome(vm.getRecordedLogs(), address(pay), usdcIn, p.cctpFeeBps);
    }

    function test_fork_buy_relayRefund_landsInDeliverBox_thenGoesHome() public {
        uint256 usdcIn = 25e6;
        StarknetStockBox.Order memory d = _deliver(keccak256("buy-refund"));
        StarknetStockBox del = _box(d);
        bytes memory data = _depositData(address(del), keccak256("refunded"));
        StarknetStockBox.Order memory p = _pay(d, DEPOSITORY, data, usdcIn * 1e12);
        StarknetStockBox pay = _box(p);
        vm.deal(address(pay), usdcIn * 1e12);
        f.open(p);
        pay.run(p, data);
        // Relay can't fill: its depository refunds the deposit to refundTo = the deliver box (opened or not)
        f.open(d);
        _relayRefund(address(del), usdcIn * 1e12);
        assertEq(address(del).balance, usdcIn * 1e12, "Relay's refund landed in the deliver box");
        vm.expectRevert(StarknetStockBox.TooEarly.selector);
        del.home(d);
        vm.warp(uint256(d.deadline) + 1);
        vm.recordLogs();
        del.home(d);
        _checkHome(vm.getRecordedLogs(), address(del), usdcIn, d.cctpFeeBps);
    }

    function test_fork_buy_relayRefund_toUnopenedDeliverBox() public {
        StarknetStockBox.Order memory d = _deliver(keccak256("buy-refund-2"));
        address del = f.boxOf(d);
        vm.deal(DEPOSITORY, DEPOSITORY.balance + 5e18);
        _relayRefund(del, 5e18);
        assertEq(del.balance, 5e18);
        vm.warp(uint256(d.deadline) + 1);
        f.open(d);
        vm.recordLogs();
        StarknetStockBox(payable(del)).home(d);
        _checkHome(vm.getRecordedLogs(), del, 5e6, d.cctpFeeBps);
    }

    // ------------------------------------------------------------------ sell

    function test_fork_sell_redeemThenHome() public {
        StarknetStockBox.Order memory o = _sale(keccak256("sell-1"));
        StarknetStockBox box = _box(o);
        _landFromStarknet(address(box), 0.0625e18);
        uint256 fee = IMirrorHubView(HUB).quoteRedeemTo(TSLA, 0.0625e18, SELL_ROUTER);
        emit log_named_uint("CCIP fee of the sale (wei of USDC)", fee);
        uint256 k0 = keeper.balance;
        uint256 supply0 = IERC20Min(TSLA).totalSupply();
        vm.startPrank(keeper);
        f.open(o);
        uint256 g = gasleft();
        box.sell{value: (fee * 11) / 10}(o); // stockRoute.ts pads it 10%
        emit log_named_uint("sell gas (hub.redeem + CCIP)", g - gasleft());
        vm.expectRevert(StarknetStockBox.Done.selector);
        box.sell{value: fee}(o);
        vm.stopPrank();
        assertEq(supply0 - IERC20Min(TSLA).totalSupply(), 0.0625e18, "burned by the hub");
        assertEq(IERC20Min(TSLA).balanceOf(address(box)), 0);
        assertEq(box.fronted(), fee, "only what CCIP kept");
        assertEq(k0 - keeper.balance, fee, "the 10% pad came back");
        // Relay's solver pays the proceeds to the box (the sell router's payee is the Redeemed event's `from`)
        address solver = makeAddr("relaySolver");
        vm.deal(solver, 17e18);
        vm.prank(solver);
        (bool ok,) = address(box).call{value: 17e18}("");
        assertTrue(ok, "a plain native payment into the box");
        vm.recordLogs();
        g = gasleft();
        box.home(o);
        emit log_named_uint("home gas (repay + CCTP)", g - gasleft());
        assertEq(keeper.balance, k0, "the keeper is repaid the CCIP fee");
        _checkHome(vm.getRecordedLogs(), address(box), (17e18 - fee) / 1e12, o.cctpFeeBps);
    }

    function test_fork_sell_unsold_goesBackAfterTheHour() public {
        StarknetStockBox.Order memory o = _sale(keccak256("sell-unsold"));
        StarknetStockBox box = _box(o);
        _landFromStarknet(address(box), 0.0625e18);
        f.open(o);
        uint256 fee = IHypRouter(warp).quoteGasPayment(STARKNET);
        vm.prank(keeper);
        vm.expectRevert(StarknetStockBox.TooEarly.selector);
        box.forward{value: fee}(o);
        vm.warp(uint256(o.deadline) + 1);
        uint256 cfee = IMirrorHubView(HUB).quoteRedeemTo(TSLA, 0.0625e18, SELL_ROUTER);
        vm.prank(keeper);
        vm.expectRevert(StarknetStockBox.TooLate.selector);
        box.sell{value: cfee}(o);
        vm.recordLogs();
        vm.prank(keeper);
        box.forward{value: fee}(o);
        (bool found, uint32 dest, bytes32 recipient, bytes32 to, uint256 amount) = _dispatch(vm.getRecordedLogs());
        assertTrue(found);
        assertEq(dest, STARKNET);
        assertEq(recipient, COPY);
        assertEq(to, SN, "back to the seller");
        assertEq(amount, 0.0625e18);
    }

    // ------------------------------------------------------------------ the audit findings, on real state

    function test_fork_F1_strangerCannotSpendBoxUsdcOnHyperlane() public {
        StarknetStockBox.Order memory d = _deliver(keccak256("f1"));
        StarknetStockBox del = _box(d);
        f.open(d);
        vm.deal(address(del), 25e18); // Relay's refund, waiting for its hour
        address stranger = makeAddr("stranger");
        deal(TSLA, stranger, 1, true);
        vm.startPrank(stranger);
        (bool ok,) = TSLA.call(abi.encodeWithSignature("transfer(address,uint256)", address(del), 1));
        assertTrue(ok);
        vm.expectRevert(StarknetStockBox.Fee.selector);
        del.forward(d);
        vm.stopPrank();
        assertEq(address(del).balance, 25e18);
    }

    function test_fork_F2_refusingFronterCannotLockProceeds() public {
        StarknetStockBox.Order memory o = _sale(keccak256("f2"));
        StarknetStockBox box = _box(o);
        _landFromStarknet(address(box), 0.0625e18);
        f.open(o);
        uint256 fee = IMirrorHubView(HUB).quoteRedeemTo(TSLA, 0.0625e18, SELL_ROUTER);
        RefusingFronter r = new RefusingFronter();
        address attacker = makeAddr("attacker");
        vm.deal(attacker, fee);
        vm.prank(attacker);
        r.front{value: fee}(box, o); // front-runs the keeper's sell
        assertEq(box.fronter(), address(r));
        vm.deal(address(box), 17e18); // Relay pays the proceeds
        vm.recordLogs();
        vm.prank(keeper);
        box.home(o);
        _checkHome(vm.getRecordedLogs(), address(box), 17e6, o.cctpFeeBps); // the refused repayment went home too
    }

    /// Documented, not a box bug: a 2300-gas `transfer`/`send` into an OPENED box fails (the clone's DELEGATECALL to a
    /// cold implementation costs 2600 gas). Circle's mint, the USDC predeploy's transfer, Relay's depository refund and the
    /// hub's fee refund all credit or CALL with gas; a payer limited to the stipend would revert, not lose funds.
    /// A plain value call into an opened box works with a little gas. (`transfer`/`send` with the 2,300 stipend is
    /// checked on the live node by script/starknet-stock-box-simulate.mjs: forge keeps the implementation warm here.)
    function test_fork_note_plainCallIntoAnOpenedBoxWorks() public {
        StarknetStockBox.Order memory o = _sale(keccak256("stipend"));
        address box = f.open(o);
        vm.deal(address(this), 1e18);
        (bool viaCall,) = box.call{value: 1, gas: 10_000}("");
        assertTrue(viaCall);
        assertEq(box.balance, 1);
    }
}
