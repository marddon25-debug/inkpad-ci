// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {StockRouteBase} from "./StockRouteBase.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {KyberCheck} from "../../src/stockroute/lib/KyberCheck.sol";
import {
    BuyOrder,
    SellOrder,
    KIND_BUY,
    KIND_SELL,
    ACTION_PAY_TO_EVM,
    ACTION_LAYERSWAP,
    SN_DOMAIN,
    IHypCollateral
} from "../../src/stockroute/lib/Types.sol";
import {MockToken, MockHypMailbox, MockVenue, MockKyberRouter, IFlowObserver, kyberWrap} from "./StockRouteMocks.sol";

/// Drives the route with random orders, arrivals, donations, honest and hostile venues, refunds, sweeps, returns,
/// rescues (right and wrong sender) and time warps, and keeps ghost books of every token that leaves a box.
contract RouteHandler is Test, IFlowObserver {
    uint256 constant FEE = 0.0001 ether;
    uint256 constant PAR = 1e10 * 1e18;
    uint32 constant SN = SN_DOMAIN;

    RhStockRoute public route;
    MockToken public usdg;
    MockToken public nvda;
    MockHypMailbox public mailbox;
    MockKyberRouter public kyber;
    MockVenue public generic;
    address public usdgRouter;
    address public nvdaRouter;
    address public keeper;
    address public feeTo;
    address public lsReceiver;
    bytes32 public snUsdg;
    bytes32 public snNvda;

    bytes32[3] users = [bytes32(uint256(0x0111)), bytes32(uint256(0x0222)), bytes32(uint256(0x0333))];
    address[3] callers;
    address public stranger;
    address public userLs;

    BuyOrder[] internal buys;
    SellOrder[] internal sells;
    address[] public boxes;
    mapping(address => bool) public isBox;
    mapping(address => uint256) public keeperFeeCap;
    mapping(address => uint256) public paidToCallers;
    mapping(address => uint256) public callerPayments;
    mapping(address => uint256) public usdgSweeps; // each one may pay its caller one more capped keeper fee (audit M-2)
    mapping(address => uint256) public feeCap;
    mapping(address => uint256) public feePaid;
    mapping(address => uint256) public venueTaken;
    mapping(address => uint256) public venueCap;
    mapping(address => address) public rescuePayTo;
    mapping(address => uint256) public successes;
    mapping(address => uint8) public lastState;

    /// success counters, so a run that only ever reverted is visible (an untested path is not a clean one)
    uint256 public buysOk;
    uint256 public sellsOk;
    uint256 public refundsOk;
    uint256 public returnsOk;
    uint256 public sweepsOk;
    uint256 public rescuesOk;
    uint64 internal rescueSeqCtr;
    uint256 public violations;
    string public lastViolation;
    /// Starknet-side ghost supply of S-NVDA / S-USDG: + every dispatch to Starknet, - every delivered release.
    uint256 public sSupplyNvda;
    uint256 public sSupplyUsdg;
    uint256 public forgedReleases;

    constructor(
        RhStockRoute r,
        MockToken u,
        MockToken n,
        MockHypMailbox m,
        MockKyberRouter k,
        MockVenue g,
        address keeper_,
        address feeTo_,
        address lsReceiver_,
        bytes32 snUsdg_,
        bytes32 snNvda_
    ) {
        route = r;
        usdg = u;
        nvda = n;
        mailbox = m;
        kyber = k;
        generic = g;
        usdgRouter = r.routeOf(address(u));
        nvdaRouter = r.routeOf(address(n));
        keeper = keeper_;
        feeTo = feeTo_;
        lsReceiver = lsReceiver_;
        snUsdg = snUsdg_;
        snNvda = snNvda_;
        callers = [makeAddr("c0"), makeAddr("c1"), makeAddr("c2")];
        stranger = makeAddr("strangerSink");
        userLs = makeAddr("usersOwnLs");
        for (uint256 i; i < 3; ++i) vm.deal(callers[i], 1_000 ether);
    }

    // ───────────────────────────── ghost flow book ─────────────────────────────

    function _violate(string memory why) internal {
        violations++;
        lastViolation = why;
    }

    function onFlow(address token, address from, address to, uint256 amount) external {
        if (!isBox[from] || amount == 0) return;
        if (to == route.routeOf(token)) return; // over the collateral route: the dispatch check below pins the user
        if (to == feeTo) {
            feePaid[from] += amount;
            return;
        }
        if (to == keeper || to == callers[0] || to == callers[1] || to == callers[2]) {
            paidToCallers[from] += amount;
            callerPayments[from]++;
            return;
        }
        if (to == address(generic) || to == address(kyber)) {
            venueTaken[from] += amount;
            return;
        }
        if (to == lsReceiver || to == userLs) return; // Depository: amounts pinned by the order / the user's rescue
        if (to != address(0) && to == rescuePayTo[from]) return;
        _violate("value left a box to an unexpected address");
    }

    function _checkDispatches(uint256 n0, bytes32 user) internal {
        uint256 n = mailbox.sentCount();
        for (uint256 k = n0; k < n; ++k) {
            MockHypMailbox.Sent memory s = mailbox.sentAt(k);
            bytes memory b = s.body;
            bytes32 to;
            uint256 amt;
            assembly {
                to := mload(add(b, 32))
                amt := mload(add(b, 64))
            }
            if (to != user) _violate("dispatch to someone other than the order's user");
            if (s.destination != SN) _violate("dispatch to another chain");
            if (s.sender == nvdaRouter) {
                if (s.recipient != snNvda) _violate("nvda dispatch to a foreign S- token");
                sSupplyNvda += amt;
            } else if (s.sender == usdgRouter) {
                if (s.recipient != snUsdg) _violate("usdg dispatch to a foreign S- token");
                sSupplyUsdg += amt;
            } else {
                _violate("dispatch from an unknown sender");
            }
        }
    }

    function _touch(address box) internal {
        uint8 s = box.code.length == 0 ? 0 : RhBoxBase(payable(box)).state();
        uint8 p = lastState[box];
        if (s < p || (p != 0 && s != p)) _violate("box state moved backwards or sideways");
        lastState[box] = s;
        if (successes[box] > 1) _violate("a box bought/sold twice");
        uint256 paidExits = 1 + usdgSweeps[box]; // the fill or the refund, plus every USDG sweep
        if (paidToCallers[box] > keeperFeeCap[box] * paidExits || callerPayments[box] > paidExits) {
            _violate("keeper fee over cap or twice");
        }
        if (feePaid[box] > feeCap[box]) _violate("platform fee over cap");
        if (venueTaken[box] > venueCap[box]) _violate("venue took more than amountIn");
    }

    /// Who sends an exit: one of the three strangers, or (one time in four) the keeper. Since audit H1 a stranger's
    /// exit only succeeds EXIT_GRACE after the order died; `_graceCheck` records a violation if one got through.
    function _caller(uint256 c) internal view returns (address) {
        return c % 4 == 3 ? keeper : callers[c % 3];
    }

    function _graceCheck(uint256 c, uint256 end) internal {
        if (c % 4 != 3 && vm.getBlockTimestamp() <= end + route.EXIT_GRACE()) _violate("a stranger's exit inside the grace");
    }

    function _register(address box, uint256 kf) internal {
        if (!isBox[box]) {
            isBox[box] = true;
            boxes.push(box);
            keeperFeeCap[box] = kf;
        }
    }

    function boxCount() external view returns (uint256) {
        return boxes.length;
    }

    function buyCount() external view returns (uint256) {
        return buys.length;
    }

    function sellCount() external view returns (uint256) {
        return sells.length;
    }

    function buyAt(uint256 i) external view returns (BuyOrder memory) {
        return buys[i];
    }

    function sellAt(uint256 i) external view returns (SellOrder memory) {
        return sells[i];
    }

    // ───────────────────────────── actions ─────────────────────────────

    function newBuy(uint256 seed, uint256 amount, bool fundNow) external {
        amount = bound(amount, 1e6, 2_000e6);
        BuyOrder memory o = BuyOrder({
            snUser: users[seed % 3],
            stock: address(nvda),
            minIn: amount * (9_900 + seed % 100) / 10_000,
            minRate: PAR * (9_900 + (seed >> 8) % 100) / 10_000,
            keeperFee: (seed >> 16) % 1_000_001,
            feeBps: uint16((seed >> 40) % 101),
            deadline: uint64(vm.getBlockTimestamp() + 10 minutes + (seed >> 48) % 2 hours),
            salt: keccak256(abi.encode(seed, buys.length)),
            lane: 0
        });
        buys.push(o);
        address box = route.buyBoxOf(o);
        _register(box, o.keeperFee);
        // Layerswap's payout; one order in four stays unfunded (a payout that never came, or a late one via donate)
        if (fundNow || seed % 4 != 0) usdg.mint(box, amount);
    }

    function donate(uint256 i, uint256 amount, bool stock) external {
        if (boxes.length == 0) return;
        address box = boxes[i % boxes.length];
        if (stock) nvda.mint(box, bound(amount, 1, 5e18));
        else usdg.mint(box, bound(amount, 1, 500e6));
    }

    function keeperBuy(uint256 i, uint256 mode, uint256 priceBps) external {
        if (buys.length == 0) return;
        BuyOrder memory o = buys[i % buys.length];
        address box = route.buyBoxOf(o);
        uint256 bal = usdg.balanceOf(box);
        if (bal <= o.keeperFee) return;
        uint256 amountIn = (bal - o.keeperFee) * 10_000 / (10_000 + o.feeBps);
        // one call in four: the keeper swaps less than the box holds (must still cover minIn, or revert)
        if ((mode >> 8) % 4 == 1 && amountIn > 2) amountIn -= amountIn / 3;
        uint256 fee = amountIn * o.feeBps / 10_000;
        uint256 floor = amountIn * o.minRate / 1e18;
        priceBps = bound(priceBps, 9_850, 10_150); // around the users' 99-100% floors: both sides of them
        uint256 pay = amountIn * PAR / 1e18 * priceBps / 10_000;
        uint256 m = mode % 8; // 0-2 honest generic, 3-4 Kyber, 5-7 hostile
        bool hostileMode = m >= 5;
        bytes memory r;
        uint8 vid = 3; // the balance-delta venue, enrolled as Kyber kind (round 2 L-3): checked calldata, then `inner`
        if (m <= 2) r = abi.encodeCall(MockVenue.swap, (address(usdg), address(nvda), amountIn, pay, box));
        else if (m == 5) r = abi.encodeCall(MockVenue.swap, (address(usdg), address(nvda), amountIn, pay, stranger));
        else if (m == 6) r = abi.encodeCall(MockVenue.swap, (address(usdg), address(nvda), amountIn + 1, pay, box));
        else if (m == 7) r = abi.encodeCall(MockVenue.steal, (address(usdg), box, bal));
        if (m <= 2 || m >= 5) r = kyberWrap(address(usdg), address(nvda), amountIn, box, r);
        else {
            vid = 1;
            kyber.setPayBps(priceBps);
            r = _kyber(amountIn, box);
        }
        uint256 n0 = mailbox.sentCount();
        feeCap[box] += fee;
        venueCap[box] += amountIn;
        uint256 stock0 = nvda.balanceOf(box);
        vm.prank(keeper);
        try route.openAndBuy{value: FEE}(o, vid, amountIn, r) {
            buysOk++;
            if (amountIn + fee + o.keeperFee < o.minIn) _violate("bought with less than the order's guaranteed arrival");
            successes[box]++;
            MockHypMailbox.Sent memory s = mailbox.lastSent();
            bytes memory b = s.body;
            uint256 amt;
            assembly {
                amt := mload(add(b, 64))
            }
            if (amt < floor + stock0) _violate("I4: delivered below the user's floor");
            if (hostileMode) _violate("a hostile venue filled");
            _checkDispatches(n0, o.snUser);
        } catch {
            feeCap[box] -= fee;
            venueCap[box] -= amountIn;
        }
        _touch(box);
    }

    function _kyber(uint256 amountIn, address box) internal view returns (bytes memory) {
        KyberCheck.SwapExecutionParams memory p;
        p.desc.srcToken = address(usdg);
        p.desc.dstToken = address(nvda);
        p.desc.dstReceiver = box;
        p.desc.amount = amountIn;
        return abi.encodeWithSelector(KyberCheck.SWAP, p);
    }

    function refund(uint256 i, uint256 c) external {
        if (buys.length == 0) return;
        BuyOrder memory o = buys[i % buys.length];
        address box = route.buyBoxOf(o);
        uint256 n0 = mailbox.sentCount();
        vm.prank(_caller(c));
        try route.refundBuy{value: FEE}(o) {
            refundsOk++;
            _graceCheck(c, o.deadline);
            if (vm.getBlockTimestamp() <= o.deadline) _violate("refund before the deadline");
            _checkDispatches(n0, o.snUser);
        } catch {}
        _touch(box);
    }

    function sweep(uint256 i, uint256 c, bool stock, bool sell) external {
        uint256 n0 = mailbox.sentCount();
        address token = stock ? address(nvda) : address(usdg);
        if (sell) {
            if (sells.length == 0) return;
            SellOrder memory o = sells[i % sells.length];
            vm.prank(_caller(c));
            try route.sweepSell{value: FEE}(o, token) {
                sweepsOk++;
                if (!stock) usdgSweeps[route.sellBoxOf(o)]++;
                _graceCheck(c, o.deadline < o.lsExpiry ? o.deadline : o.lsExpiry);
                _checkDispatches(n0, o.snUser);
            } catch {}
            _touch(route.sellBoxOf(o));
        } else {
            if (buys.length == 0) return;
            BuyOrder memory o = buys[i % buys.length];
            vm.prank(_caller(c));
            try route.sweepBuy{value: FEE}(o, token) {
                sweepsOk++;
                if (!stock) usdgSweeps[route.buyBoxOf(o)]++;
                _graceCheck(c, o.deadline);
                _checkDispatches(n0, o.snUser);
            } catch {}
            _touch(route.buyBoxOf(o));
        }
    }

    /// A user burns S-NVDA on Starknet to sell: the release is delivered only for supply that exists.
    function newSell(uint256 seed, uint256 amount) external {
        if (sSupplyNvda == 0) return;
        amount = bound(amount, 1, sSupplyNvda);
        SellOrder memory o = SellOrder({
            snUser: users[seed % 3],
            token: address(nvda),
            amount: amount,
            minOut: amount * 1e6 / 1e10 / 1e6 * 99 / 100, // USDG units for $100/NVDA, 1% slippage
            keeperFee: (seed >> 8) % 100_001,
            feeBps: uint16((seed >> 32) % 101),
            deadline: uint64(vm.getBlockTimestamp() + 10 minutes + (seed >> 40) % 2 hours),
            lsId: keccak256(abi.encode("ls", seed)),
            lsReceiver: lsReceiver,
            lsAmount: 0,
            lsExpiry: uint64(vm.getBlockTimestamp() + 5 hours),
            lsAll: (seed >> 60) % 2 == 0,
            salt: keccak256(abi.encode(seed, sells.length)),
            lane: 0
        });
        uint256 net = o.minOut - o.minOut * o.feeBps / 10_000;
        if (net <= o.keeperFee) return;
        o.lsAmount = net - o.keeperFee;
        address box = route.sellBoxOf(o);
        try mailbox.inbound(SN, snNvda, nvdaRouter, abi.encodePacked(bytes32(uint256(uint160(box))), amount)) {
            sSupplyNvda -= amount;
            sells.push(o);
            _register(box, o.keeperFee);
        } catch {} // over the hourly limit: the message waits (not modelled further)
    }

    /// Attempts to release collateral without a burn: a foreign Starknet sender, or a direct `handle` call.
    function forgeRelease(uint256 amount, bool direct) external {
        amount = bound(amount, 1, 1e18);
        bytes memory body = abi.encodePacked(bytes32(uint256(uint160(stranger))), amount);
        if (direct) {
            try IRouterHandle(nvdaRouter).handle(SN, snNvda, body) {
                forgedReleases++;
            } catch {}
        } else {
            try mailbox.inbound(SN, bytes32(uint256(0xbad)), nvdaRouter, body) {
                forgedReleases++;
            } catch {}
        }
    }

    function keeperSell(uint256 i, uint256 priceBps, uint256 mode) external {
        if (sells.length == 0) return;
        SellOrder memory o = sells[i % sells.length];
        address box = route.sellBoxOf(o);
        uint256 bal = o.amount; // the box sells exactly the released amount
        bool hostile = mode % 4 == 0;
        priceBps = bound(priceBps, 9_850, 10_150);
        uint256 pay = bal * 1e6 / 1e10 / 1e6 * priceBps / 10_000;
        bytes memory r = kyberWrap(
            address(nvda),
            address(usdg),
            bal,
            box,
            hostile
                ? abi.encodeCall(MockVenue.swap, (address(nvda), address(usdg), bal, pay, stranger))
                : abi.encodeCall(MockVenue.swap, (address(nvda), address(usdg), bal, pay, box))
        );
        uint256 n0 = mailbox.sentCount();
        feeCap[box] += pay * o.feeBps / 10_000;
        venueCap[box] += bal;
        uint256 ls0 = usdg.balanceOf(lsReceiver);
        vm.prank(keeper);
        try route.openAndSell{value: FEE}(o, 3, r) {
            successes[box]++;
            sellsOk++;
            if (hostile) _violate("a hostile venue filled a sale");
            if (pay < o.minOut) _violate("I4: sold below minOut");
            if (usdg.balanceOf(lsReceiver) - ls0 < o.lsAmount) _violate("I4: deposited less than lsAmount");
            _checkDispatches(n0, o.snUser);
        } catch {
            feeCap[box] -= pay * o.feeBps / 10_000;
            venueCap[box] -= bal;
        }
        _touch(box);
    }

    function returnSell(uint256 i, uint256 c) external {
        if (sells.length == 0) return;
        SellOrder memory o = sells[i % sells.length];
        uint256 n0 = mailbox.sentCount();
        vm.prank(_caller(c));
        try route.returnSell{value: FEE}(o) {
            returnsOk++;
            _graceCheck(c, o.deadline < o.lsExpiry ? o.deadline : o.lsExpiry);
            if (vm.getBlockTimestamp() <= o.deadline && vm.getBlockTimestamp() <= o.lsExpiry) _violate("returned before the deadline");
            _checkDispatches(n0, o.snUser);
        } catch {}
        _touch(route.sellBoxOf(o));
    }

    function rescue(uint256 i, bool sell, bool wrongSender, bool layerswap) external {
        bytes memory order;
        bytes32 user;
        uint8 kind;
        address box;
        uint64 deadline;
        if (sell) {
            if (sells.length == 0) return;
            SellOrder memory o = sells[i % sells.length];
            (order, user, kind, box, deadline) = (abi.encode(o), o.snUser, KIND_SELL, route.sellBoxOf(o), o.deadline);
        } else {
            if (buys.length == 0) return;
            BuyOrder memory o = buys[i % buys.length];
            (order, user, kind, box, deadline) = (abi.encode(o), o.snUser, KIND_BUY, route.buyBoxOf(o), o.deadline);
        }
        if (vm.getBlockTimestamp() <= deadline) vm.warp(uint256(deadline) + 1);
        address payTo = address(uint160(uint256(keccak256(abi.encode("payTo", i)))));
        uint256 usdgBal = usdg.balanceOf(box);
        bool ls = layerswap && usdgBal > 0;
        bytes memory body = abi.encode(
            kind,
            order,
            ls ? ACTION_LAYERSWAP : ACTION_PAY_TO_EVM,
            payTo,
            bytes32("own"),
            userLs,
            usdgBal,
            uint64(vm.getBlockTimestamp() + 5 hours),
            ++rescueSeqCtr
        );
        bytes32 sender = wrongSender ? bytes32(uint256(0xbad)) : user;
        try mailbox.inbound(SN, sender, address(route), body) {
            if (wrongSender) _violate("rescue accepted from another Starknet account");
        } catch {
            return;
        }
        if (!ls) rescuePayTo[box] = payTo;
        vm.warp(vm.getBlockTimestamp() + 2 hours);
        try route.executeRescue(kind, order, new address[](0)) {
            rescuesOk++;
        } catch {}
        _touch(box);
    }

    function warp(uint256 dt) external {
        vm.warp(vm.getBlockTimestamp() + bound(dt, 0, 90 minutes));
    }
}

interface IRouterHandle {
    function handle(uint32 origin, bytes32 sender, bytes calldata body) external payable;
}

/// T-I: invariants I1-I4, I7 (local), "refunds always possible after the deadline", no unbacked release.
contract RhStockRouteInvariantTest is StockRouteBase {
    RouteHandler handler;

    function setUp() public override {
        super.setUp();
        handler = new RouteHandler(
            route, usdg, nvda, mailbox, kyber, generic, keeperA, feeTo, lsReceiver, SN_USDG, SN_NVDA
        );
        vm.deal(address(handler), 1_000 ether);
        vm.deal(address(this), 1_000 ether);
        vm.deal(keeperA, 1_000 ether);
        usdg.setObserver(address(handler));
        nvda.setObserver(address(handler));
        // big hourly limits so the handler mostly exercises the boxes (the bucket has its own invariant suite)
        vm.prank(owner);
        guard.queueLoosen(nvdaRouter, 1_000_000e18, 1 hours);
        vm.warp(vm.getBlockTimestamp() + 2 days);
        guard.applyLoosen(nvdaRouter);
        kyber.setRate(PAR);
        targetContract(address(handler));
    }

    receive() external payable {} // this contract is the caller of the post-deadline refunds below

    /// Every success path of the handler lands at least once with these inputs, so the invariants above are not
    /// vacuously true over paths that only ever revert.
    function test_handler_reaches_every_success_path() public {
        // buy: funded order 0 (seed 1: feeBps 0, small keeper fee), honest generic venue at par
        handler.newBuy(1, 100e6, true);
        handler.keeperBuy(0, 0, 10_000);
        assertEq(handler.buysOk(), 1, "buy");
        assertGt(handler.sSupplyNvda(), 0);
        // sell: S-NVDA from that buy is burned to a sell box and sold at par
        handler.newSell(2, 5e17); // half of it
        assertEq(handler.sellCount(), 1);
        handler.keeperSell(0, 10_000, 1);
        assertEq(handler.sellsOk(), 1, "sell");
        // donation to the finished buy box, swept to the user
        handler.donate(0, 5e6, false);
        handler.sweep(0, 3, false, false); // 3 = the keeper (a stranger waits out the grace)
        assertEq(handler.sweepsOk(), 1, "sweep");
        // refund: a second funded order left unbought past its deadline
        handler.newBuy(5, 50e6, true);
        handler.warp(3 hours);
        handler.refund(1, 3);
        assertEq(handler.refundsOk(), 1, "refund");
        // return: a released sell that is never sold
        handler.newSell(6, 1e17);
        handler.warp(3 hours);
        handler.returnSell(1, 3);
        assertEq(handler.returnsOk(), 1, "return");
        // rescue: an unfunded-then-donated order, rescued to an EVM address by its own user
        handler.newBuy(8, 10e6, false);
        handler.donate(handler.boxCount() - 1, 7e6, false);
        handler.rescue(2, false, false, false);
        assertEq(handler.rescuesOk(), 1, "rescue");
        // and a rescue from the wrong Starknet account is refused
        handler.rescue(2, false, true, false);
        assertEq(handler.rescuesOk(), 1);
        assertEq(handler.violations(), 0, handler.lastViolation());
    }

    /// Success counts summed over every run of every invariant (runs reset state, so the sum rides in env vars, a
    /// diagnostic only). `forge test -vv` prints the totals after each run; the last block is the whole campaign.
    function afterInvariant() public {
        string[7] memory k = ["SR_RUNS", "SR_BUYS", "SR_SELLS", "SR_REFUNDS", "SR_RETURNS", "SR_SWEEPS", "SR_RESCUES"];
        uint256[7] memory add = [
            uint256(1),
            handler.buysOk(),
            handler.sellsOk(),
            handler.refundsOk(),
            handler.returnsOk(),
            handler.sweepsOk(),
            handler.rescuesOk()
        ];
        for (uint256 i; i < 7; ++i) {
            uint256 v = vm.envOr(k[i], uint256(0)) + add[i];
            vm.setEnv(k[i], vm.toString(v));
            emit log_named_uint(k[i], v);
        }
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 60
    function invariant_no_value_leaves_a_box_except_to_allowed_parties() public view {
        assertEq(handler.violations(), 0, handler.lastViolation());
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 60
    function invariant_I2_no_allowance_left_behind() public view {
        uint256 n = handler.boxCount();
        address[5] memory spenders = [address(kyber), address(generic), usdgRouter, nvdaRouter, address(depository)];
        for (uint256 i; i < n; ++i) {
            address box = handler.boxes(i);
            for (uint256 j; j < spenders.length; ++j) {
                assertEq(usdg.allowance(box, spenders[j]), 0);
                assertEq(nvda.allowance(box, spenders[j]), 0);
            }
        }
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 60
    function invariant_I7_collateral_backs_every_S_token_and_nothing_is_released_unbacked() public view {
        uint256 lp = IHypCollateral(nvdaRouter).totalAssets();
        assertGe(nvda.balanceOf(nvdaRouter) - lp, handler.sSupplyNvda());
        assertGe(usdg.balanceOf(usdgRouter) - IHypCollateral(usdgRouter).totalAssets(), handler.sSupplyUsdg());
        assertEq(handler.forgedReleases(), 0);
    }

    /// forge-config: default.invariant.runs = 48
    /// forge-config: default.invariant.depth = 60
    /// Since review B-F1 a pending rescue pauses refund/return for its box; once it ends (here: its window or Layerswap
    /// expiry passes unexecuted) the refund/return must work again.
    function invariant_refund_or_return_always_possible_after_the_deadline() public {
        uint256 snap = vm.snapshotState();
        uint256 nb = handler.buyCount();
        for (uint256 i; i < nb; ++i) {
            BuyOrder memory o = handler.buyAt(i);
            address box = route.buyBoxOf(o);
            if (box.code.length != 0 && RhBoxBase(payable(box)).state() != 0) continue;
            // no more than the keeper fee: nothing to bridge, `refundBuy` says Nothing (audit M-2); a rescue takes it
            if (usdg.balanceOf(box) <= o.keeperFee) continue;
            // a stranger (this contract) can always do it once the grace is over (audit H1)
            if (vm.getBlockTimestamp() <= uint256(o.deadline) + GRACE) vm.warp(uint256(o.deadline) + GRACE + 1);
            _waitOutRescue(box);
            route.refundBuy{value: FEE}(o); // must not revert
            assertEq(usdg.balanceOf(box), 0);
        }
        uint256 ns = handler.sellCount();
        for (uint256 i; i < ns; ++i) {
            SellOrder memory o = handler.sellAt(i);
            address box = route.sellBoxOf(o);
            if (box.code.length != 0 && RhBoxBase(payable(box)).state() != 0) continue;
            if (nvda.balanceOf(box) == 0) continue;
            if (vm.getBlockTimestamp() <= uint256(o.deadline) + GRACE) vm.warp(uint256(o.deadline) + GRACE + 1);
            _waitOutRescue(box);
            route.returnSell{value: FEE}(o); // must not revert
            assertEq(nvda.balanceOf(box), 0);
        }
        vm.revertToState(snap);
    }

    function _waitOutRescue(address box) internal {
        if (!route.rescuePending(box)) return;
        (,,,,,, uint64 lsExpiry, uint64 notBefore,) = route.rescueOf(box);
        uint256 end = uint256(notBefore) + route.RESCUE_WINDOW();
        if (lsExpiry > end) end = lsExpiry;
        vm.warp(end + 1);
        assertFalse(route.rescuePending(box), "a rescue stays pending forever");
    }
}
