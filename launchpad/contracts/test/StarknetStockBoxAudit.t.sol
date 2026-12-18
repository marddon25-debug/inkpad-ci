// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {StarknetStockBox, StarknetStockBoxFactory} from "../src/mirror/StarknetStockBox.sol";
import {NativeUsdc, FakeRelay, Stock, FakeWarp, FakeHub} from "./StarknetStockBox.t.sol";

/// CCTP that really takes the USDC: checks the allowance, then removes amount * 1e12 of the caller's native balance
/// (Arc's USDC is the native coin) and records what it burned. Five storage writes, like the real depositForBurn's cost
/// class (~100k gas), so a 50k-gas reentrant call can't complete one.
contract BurningMessenger {
    Vm constant VM = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    uint256 public burned; uint256 public calls; bytes32 public to; uint256 public maxFee; uint32 public fin;
    function depositForBurn(uint256 a, uint32, bytes32 r, address, bytes32, uint256 f, uint32 m) external {
        require(NativeUsdc(0x3600000000000000000000000000000000000000).allowance(msg.sender, address(this)) >= a, "allowance");
        VM.deal(msg.sender, msg.sender.balance - a * 1e12);
        burned += a; calls += 1; to = r; maxFee = f; fin = m;
    }
}

/// Fronts the CCIP fee to `sell` from a contract that refuses the repayment.
contract RevertingFronter {
    function front(StarknetStockBox box, StarknetStockBox.Order calldata o) external payable { box.sell{value: msg.value}(o); }
    receive() external payable { revert("no"); }
}

/// ...or burns every bit of gas it is given.
contract GasBurnerFronter {
    function front(StarknetStockBox box, StarknetStockBox.Order calldata o) external payable { box.sell{value: msg.value}(o); }
    receive() external payable { while (true) {} }
}

/// ...or re-enters `home` from the repayment.
contract ReentrantFronter {
    StarknetStockBox box;
    StarknetStockBox.Order o;
    uint256 public got;
    function front(StarknetStockBox b, StarknetStockBox.Order calldata ord) external payable {
        box = b; o = ord;
        b.sell{value: msg.value}(ord);
    }
    receive() external payable {
        got += msg.value;
        try box.home(o) {} catch {}
    }
}

/// Audit findings (2026-12-09). Each test asserts the SAFE behaviour: every one failed on the box as first written
/// and passes on the fixed one (StarknetStockBox.sol, same date).
contract StarknetStockBoxAuditTest is Test {
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant MESSENGER = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
    address constant HUB = 0x30FF8E3cDc75c9dAB1faF3CD562bcC8916618A49;
    address constant RELAY_A = 0x0729E2a4716d9f7dD17858d5d504426D228697f7;
    bytes32 constant SN = bytes32(uint256(0x05a1b2c3d4e5f60718293a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d));
    uint256 constant HYP_FEE = 1e15; // FakeWarp.fee
    uint256 constant CCIP_FEE = 3e15; // FakeHub.fee
    StarknetStockBoxFactory f;
    Stock stock;
    FakeWarp warp;
    address attacker = address(0xA77AC);
    address keeper = address(0xCAFE);

    function setUp() public {
        vm.etch(USDC, address(new NativeUsdc()).code);
        vm.etch(MESSENGER, address(new BurningMessenger()).code);
        vm.etch(HUB, address(new FakeHub()).code);
        vm.etch(RELAY_A, address(new FakeRelay()).code);
        vm.store(HUB, bytes32(uint256(0)), bytes32(CCIP_FEE));
        f = new StarknetStockBoxFactory();
        stock = new Stock();
        warp = new FakeWarp(stock);
        vm.store(address(warp), bytes32(uint256(0)), bytes32(HYP_FEE));
        vm.deal(attacker, 1e18);
        vm.deal(keeper, 1e18);
    }

    function order(bool buy, bytes memory data) internal view returns (StarknetStockBox.Order memory) {
        return StarknetStockBox.Order({
            snUser: SN, buy: buy, stock: address(stock), warp: address(warp), relayTo: RELAY_A, relayHash: keccak256(data),
            relayValue: 10e18, deadline: uint64(block.timestamp + 600), cctpFeeBps: 2, salt: keccak256(abi.encode(buy, data))
        });
    }

    function messenger() internal pure returns (BurningMessenger) {
        return BurningMessenger(MESSENGER);
    }

    // ---- F1: `forward` paid Hyperlane out of the box's own USDC when the caller sent less than the fee.
    // A stranger donates 1 wei of the Uni stock and calls `forward` with no value, again and again: each call moves
    // `quoteGasPayment` of the user's USDC (a pay box before `run`, a deliver box holding Relay's refund, a sale's
    // proceeds after its deadline) into Hyperlane's gas paymaster.

    function test_F1_strangerCannotSpendPayBoxUsdcOnHyperlane() public {
        StarknetStockBox.Order memory o = order(true, hex"01");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        vm.deal(address(box), 10e18); // Circle minted the user's 10 USDC: the quoted deposit
        for (uint256 i; i < 5; i++) {
            stock.mint(attacker, 1);
            vm.startPrank(attacker);
            stock.transfer(address(box), 1);
            try box.forward(o) {} catch {}
            vm.stopPrank();
        }
        assertEq(address(box).balance, 10e18, "the user's USDC paid a stranger's Hyperlane messages");
        box.run(o, hex"01"); // and the quoted deposit still runs
        assertEq(FakeRelay(payable(RELAY_A)).got(), 10e18);
    }

    function test_F1_strangerCannotSpendSaleProceedsOnHyperlane() public {
        StarknetStockBox.Order memory o = order(false, "");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        stock.mint(address(box), 2e18);
        vm.prank(keeper);
        box.sell{value: CCIP_FEE}(o);
        vm.deal(address(box), 50e18); // Relay paid the proceeds
        vm.warp(block.timestamp + 601);
        stock.mint(attacker, 1);
        vm.startPrank(attacker);
        stock.transfer(address(box), 1);
        try box.forward(o) {} catch {}
        vm.stopPrank();
        assertEq(address(box).balance, 50e18, "the proceeds paid a stranger's Hyperlane message");
    }

    function test_F1_forwardTakesTheFeeFromTheCallerAndRefundsTheRest() public {
        StarknetStockBox.Order memory o = order(true, "");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        vm.deal(address(box), 3e18); // say Relay refunded part of it here
        stock.mint(address(box), 5e18);
        uint256 k0 = keeper.balance;
        vm.prank(keeper);
        box.forward{value: HYP_FEE * 3}(o);
        assertEq(warp.amount(), 5e18);
        assertEq(k0 - keeper.balance, HYP_FEE, "the keeper pays exactly the fee");
        assertEq(address(box).balance, 3e18, "the box's own USDC is untouched");
    }

    // ---- F2: `home` reverted when the fronter's repayment failed. Anyone may call `sell` first; a fronter whose
    // receive reverts (or burns all gas, or re-enters `home`) made every later `home` revert, so the sale's proceeds
    // were locked in the box forever, for the price of one CCIP fee.

    function _soldBy(address payable who, uint256 proceeds) internal returns (StarknetStockBox box, StarknetStockBox.Order memory o) {
        o = order(false, "");
        box = StarknetStockBox(payable(f.open(o)));
        stock.mint(address(box), 2e18);
        vm.prank(attacker);
        RevertingFronter(who).front{value: CCIP_FEE}(box, o);
        assertEq(box.fronter(), who);
        vm.deal(address(box), address(box).balance + proceeds); // Relay paid the proceeds
    }

    function test_F2_revertingFronterCannotLockProceeds() public {
        (StarknetStockBox box, StarknetStockBox.Order memory o) = _soldBy(payable(address(new RevertingFronter())), 50e18);
        vm.prank(keeper);
        try box.home(o) {} catch {}
        assertEq(messenger().burned(), 50e6, "proceeds stuck: home reverts on the fronter's repayment");
    }

    function test_F2_gasBurningFronterCannotLockProceeds() public {
        (StarknetStockBox box, StarknetStockBox.Order memory o) = _soldBy(payable(address(new GasBurnerFronter())), 50e18);
        vm.prank(keeper);
        try box.home{gas: 2_000_000}(o) {} catch {}
        assertEq(messenger().burned(), 50e6, "proceeds stuck: the fronter eats home's gas");
    }

    function test_F2_reentrantFronterIsRepaidOnceAndCannotBlock() public {
        ReentrantFronter r = new ReentrantFronter();
        (StarknetStockBox box, StarknetStockBox.Order memory o) = _soldBy(payable(address(r)), 50e18);
        vm.prank(keeper);
        try box.home(o) {} catch {}
        assertEq(messenger().calls(), 1, "home must still burn the proceeds, once");
        // the fronter is repaid what the hub kept, once, or (if its own re-entry runs it out of gas) forfeits it to the user
        assertTrue(r.got() == CCIP_FEE || r.got() == 0, "repaid at most once");
        assertEq(messenger().burned() * 1e12 + r.got(), 50e18, "every wei is either repaid or sent home");
    }

    // ---- F4: the hub refunds what `sell` sent over the CCIP fee to the box, and the box kept it (it went home with the
    // proceeds): the keeper's 10% pad (stockRoute.ts sends quote * 1.1) was lost on every sale.

    function test_F4_sellRefundsTheCallersOverpay() public {
        StarknetStockBox.Order memory o = order(false, "");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        stock.mint(address(box), 2e18);
        uint256 k0 = keeper.balance;
        vm.prank(keeper);
        box.sell{value: (CCIP_FEE * 11) / 10}(o);
        assertEq(k0 - keeper.balance, CCIP_FEE, "the keeper is out exactly what the hub kept");
        assertEq(address(box).balance, 0, "no keeper money left in the box");
        assertEq(box.fronted(), CCIP_FEE);
        // and home repays exactly that
        vm.deal(address(box), 50e18);
        box.home(o);
        assertEq(keeper.balance, k0);
        assertEq(messenger().burned(), (50e18 - CCIP_FEE) / 1e12);
    }

    // ---- F5: `sell` had no deadline, so after the hour both exits were open: anyone could still burn a copy the
    // keeper was about to send back (at a price an hour stale), and the keeper never runs the sale it didn't send.

    function test_F5_sellClosesAtTheDeadline() public {
        StarknetStockBox.Order memory o = order(false, "");
        StarknetStockBox box = StarknetStockBox(payable(f.open(o)));
        stock.mint(address(box), 2e18);
        vm.warp(uint256(o.deadline) + 1);
        vm.prank(attacker);
        try box.sell{value: CCIP_FEE}(o) {} catch {}
        assertEq(stock.balanceOf(address(box)), 2e18, "sold after the deadline");
        assertEq(box.fronter(), address(0));
        // the copy goes back instead
        vm.prank(keeper);
        box.forward{value: HYP_FEE}(o);
        assertEq(warp.to(), SN);
        assertEq(warp.amount(), 2e18);
    }
}
