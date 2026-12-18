// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {StarknetStockBox, StarknetStockBoxFactory} from "../src/mirror/StarknetStockBox.sol";

/// Arc's USDC: the ERC-20 face of the native balance (6 dp view of 18 dp wei).
contract NativeUsdc {
    mapping(address => mapping(address => uint256)) public allowance;
    function balanceOf(address a) external view returns (uint256) { return a.balance / 1e12; }
    function approve(address s, uint256 v) external returns (bool) { allowance[msg.sender][s] = v; return true; }
}

/// CCTP: checks the allowance and records the call.
contract FakeMessenger {
    uint256 public amount; uint32 public domain; bytes32 public to; uint256 public maxFee; uint32 public fin;
    function depositForBurn(uint256 a, uint32 d, bytes32 r, address, bytes32, uint256 f, uint32 m) external {
        require(NativeUsdc(0x3600000000000000000000000000000000000000).allowance(msg.sender, address(this)) >= a, "allowance");
        amount = a; domain = d; to = r; maxFee = f; fin = m;
    }
}

contract FakeRelay {
    uint256 public got; bytes public data;
    fallback() external payable { got += msg.value; data = msg.data; }
}

contract Stock is ERC20 {
    constructor() ERC20("Uni TSLA", "uTSLA") {}
    function mint(address to, uint256 v) external { _mint(to, v); }
}

contract FakeWarp {
    uint256 public fee = 1e15; uint32 public dest; bytes32 public to; uint256 public amount;
    Stock public stock;
    constructor(Stock s) { stock = s; }
    function quoteGasPayment(uint32) external view returns (uint256) { return fee; }
    function transferRemote(uint32 d, bytes32 r, uint256 a) external payable returns (bytes32) {
        require(msg.value == fee, "fee");
        stock.transferFrom(msg.sender, address(this), a);
        dest = d; to = r; amount = a;
        return keccak256("msg");
    }
}

/// Hub: burns via allowance, keeps `fee` of msg.value and refunds the rest.
contract FakeHub {
    uint256 public fee = 3e15; address public dest; uint256 public amount;
    function redeem(address token, uint256 a, address to) external payable returns (bytes32) {
        Stock(token).transferFrom(msg.sender, address(this), a);
        dest = to; amount = a;
        (bool ok,) = msg.sender.call{value: msg.value - fee}("");
        require(ok);
        return bytes32(0);
    }
}

contract StarknetStockBoxTest is Test {
    StarknetStockBoxFactory f;
    Stock stock;
    FakeWarp warp;
    bytes32 constant SN = bytes32(uint256(0x05a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d));
    address constant RELAY_A = 0x0729E2a4716d9f7dD17858d5d504426D228697f7;

    function setUp() public {
        vm.etch(0x3600000000000000000000000000000000000000, address(new NativeUsdc()).code);
        vm.etch(0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d, address(new FakeMessenger()).code);
        vm.etch(0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49, address(new FakeHub()).code);
        vm.etch(RELAY_A, address(new FakeRelay()).code);
        // etched code has no storage: seed the fees the fakes read
        vm.store(0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49, bytes32(uint256(0)), bytes32(uint256(3e15)));
        f = new StarknetStockBoxFactory();
        stock = new Stock();
        warp = new FakeWarp(stock);
    }

    function order(bool buy, bytes memory data) internal view returns (StarknetStockBox.Order memory o) {
        o = StarknetStockBox.Order({
            snUser: SN, buy: buy, stock: address(stock), warp: address(warp), relayTo: RELAY_A, relayHash: keccak256(data),
            relayValue: 10e18, deadline: uint64(block.timestamp + 600), cctpFeeBps: 2, salt: keccak256("s1")
        });
    }

    function test_addressKnownBeforeDeploy() public {
        StarknetStockBox.Order memory o = order(true, hex"1234");
        address want = f.boxOf(o);
        assertEq(want.code.length, 0);
        assertEq(f.open(o), want);
        assertGt(want.code.length, 0);
        assertEq(f.open(o), want); // idempotent
        o.salt = keccak256("s2");
        assertTrue(f.boxOf(o) != want);
    }

    function test_buy_runsExactQuoteOnce_thenForwards() public {
        bytes memory data = hex"deadbeef01";
        StarknetStockBox.Order memory o = order(true, data);
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        vm.deal(address(box), 10e18); // Circle's mint: exactly the quoted deposit
        vm.expectRevert(StarknetStockBox.BadOrder.selector);
        box.run(o, hex"deadbeef02");
        box.run(o, data);
        assertEq(FakeRelay(payable(RELAY_A)).got(), 10e18);
        vm.expectRevert(StarknetStockBox.Done.selector);
        box.run(o, data);
        // the courier delivers the Uni stock; anyone forwards it, paying Hyperlane's fee itself (audit F1)
        stock.mint(address(box), 5e18);
        vm.deal(address(0xBEEF), 1e15);
        vm.prank(address(0xBEEF));
        vm.expectRevert(StarknetStockBox.Fee.selector);
        box.forward(o);
        vm.prank(address(0xBEEF));
        box.forward{value: 1e15}(o);
        assertEq(warp.to(), SN);
        assertEq(warp.amount(), 5e18);
        assertEq(warp.dest(), 358974494);
        assertEq(stock.balanceOf(address(box)), 0);
    }

    function test_buy_wrongOrderRefused() public {
        StarknetStockBox.Order memory o = order(true, hex"01");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        vm.deal(address(box), 10e18);
        StarknetStockBox.Order memory evil = o;
        evil.relayValue = 1e18;
        vm.expectRevert(StarknetStockBox.BadOrder.selector);
        box.run(evil, hex"01");
        evil = o;
        evil.snUser = bytes32(uint256(1));
        stock.mint(address(box), 1e18);
        vm.expectRevert(StarknetStockBox.BadOrder.selector);
        box.forward(evil);
    }

    function test_buy_notRunByDeadline_goesHome() public {
        StarknetStockBox.Order memory o = order(true, hex"01");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        vm.deal(address(box), 10e18);
        vm.expectRevert(StarknetStockBox.TooEarly.selector);
        box.home(o);
        vm.warp(block.timestamp + 601);
        vm.expectRevert(StarknetStockBox.TooLate.selector);
        box.run(o, hex"01");
        box.home(o);
        FakeMessenger m = FakeMessenger(0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d);
        assertEq(m.amount(), 10e6);
        assertEq(m.domain(), 25);
        assertEq(m.to(), SN);
        assertEq(m.maxFee(), 2000); // 2 bps of 10 USDC, rounded up
        assertEq(m.fin(), 1000);
    }

    function test_sell_burnsToSellRouter_repaysFronter() public {
        StarknetStockBox.Order memory o = order(false, "");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        stock.mint(address(box), 2e18); // Hyperlane released the user's Uni stock here
        address keeper = address(0xCAFE);
        vm.deal(keeper, 1e16);
        vm.prank(keeper);
        box.sell{value: 1e16}(o);
        FakeHub hub = FakeHub(0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49);
        assertEq(hub.dest(), 0xB0e2f613448c893b6D92D18A3fe260069574fD4c);
        assertEq(hub.amount(), 2e18);
        assertEq(box.fronted(), 3e15); // only what the hub kept
        assertEq(box.fronter(), keeper);
        vm.expectRevert(StarknetStockBox.Done.selector);
        box.sell(o);
        // Relay pays the proceeds here; home repays the keeper first, then burns the rest to Starknet
        vm.deal(address(box), 50e18 + 3e15);
        uint256 k0 = keeper.balance;
        box.home(o);
        assertEq(keeper.balance - k0, 3e15);
        assertEq(FakeMessenger(0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d).amount(), 50e6);
    }

    function test_sell_unsold_goesBackAfterDeadline() public {
        StarknetStockBox.Order memory o = order(false, "");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        stock.mint(address(box), 2e18);
        vm.expectRevert(StarknetStockBox.TooEarly.selector);
        box.forward{value: 1e15}(o);
        vm.warp(block.timestamp + 601);
        box.forward{value: 1e15}(o);
        assertEq(warp.amount(), 2e18);
        assertEq(warp.to(), SN);
    }

    function test_initOnlyOnce_andImplementationLocked() public {
        StarknetStockBox.Order memory o = order(true, hex"01");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        vm.expectRevert(StarknetStockBox.Done.selector);
        box.init(bytes32(uint256(7)));
        StarknetStockBox impl = StarknetStockBox(payable(f.implementation()));
        vm.expectRevert(StarknetStockBox.Done.selector);
        impl.init(bytes32(uint256(7)));
    }

    function test_openIsCheap() public {
        StarknetStockBox.Order memory o = order(true, hex"01");
        uint256 g = gasleft();
        f.open(o);
        assertLt(g - gasleft(), 120_000);
    }

    function test_runRefusesOtherTargets() public {
        StarknetStockBox.Order memory o = order(true, hex"01");
        o.relayTo = address(0xBAD);
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        vm.deal(address(box), 10e18);
        vm.expectRevert(StarknetStockBox.BadOrder.selector);
        box.run(o, hex"01");
    }

    function test_homeRefusesBigCctpFee() public {
        StarknetStockBox.Order memory o = order(false, "");
        o.cctpFeeBps = 51;
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        vm.deal(address(box), 1e18);
        vm.expectRevert(StarknetStockBox.BadOrder.selector);
        box.home(o);
    }
}

/// Fixed vector shared with web/scripts/starknet-stock-route.test.mjs (orderHash + clone address in TypeScript).
contract StarknetStockBoxVector is Test {
    function test_vector() public {
        StarknetStockBoxFactory f = new StarknetStockBoxFactory();
        StarknetStockBox.Order memory o = StarknetStockBox.Order({
            snUser: bytes32(uint256(0x0123)), buy: true, stock: address(0x1111), warp: address(0x2222),
            relayTo: 0x0729E2a4716d9f7dD17858d5d504426D228697f7, relayHash: keccak256(hex"abcd"), relayValue: 10e18,
            deadline: 1_800_000_000, cctpFeeBps: 3, salt: bytes32(uint256(42))
        });
        assertEq(f.hashOf(o), 0xd1b6a03051ff70d0ed31cd56aaa13cb96e929db14d94f8ccdb2a50d41ab0d10f);
        emit log_named_address("factory", address(f));
        emit log_named_address("impl", f.implementation());
        emit log_named_address("box", f.boxOf(o));
        assertEq(f.open(o), f.boxOf(o));
    }
}
