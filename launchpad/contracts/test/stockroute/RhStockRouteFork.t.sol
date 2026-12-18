// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {RhBoxBase} from "../../src/stockroute/RhBoxBase.sol";
import {RhBuyBox} from "../../src/stockroute/RhBuyBox.sol";
import {RhSellBox} from "../../src/stockroute/RhSellBox.sol";
import {KyberCheck} from "../../src/stockroute/lib/KyberCheck.sol";
import {
    BuyOrder,
    SellOrder,
    Venue,
    VENUE_KYBER,
    SN_DOMAIN,
    IHypCollateral,
    ILayerswapDepository
} from "../../src/stockroute/lib/Types.sol";

interface IRealMailbox {
    function defaultIsm() external view returns (address);
    function localDomain() external view returns (uint32);
    function nonce() external view returns (uint32);
    function process(bytes calldata metadata, bytes calldata message) external payable;
    function delivered(bytes32 id) external view returns (bool);
}

interface IRebalancing {
    function allowedRebalancers() external view returns (address[] memory);
    function allowedBridges(uint32 domain) external view returns (address[] memory);
}

/// T-F on a Robinhood Chain mainnet fork (chain 4663): real USDG, real stock tokens, the real KyberSwap router with a
/// route built live for the box (script/stockroute-kyber.mjs via ffi), Hyperlane's pinned HypERC20Collateral bytecode
/// and the live Robinhood Mailbox with its live hooks and IGP, and Layerswap's real Robinhood Depository
/// (docs/STOCK_ROUTE_B_LAYERSWAP.md §1) paying its whitelisted solver. Read-only public RPC; every test skips with a
/// reason when the RPC or the Kyber API is unreachable (a skipped test is NOT a pass).
contract RhStockRouteForkTest is Test {
    uint64 constant GRACE = 24 hours; // EXIT_GRACE: exits are keeper-only this long after the deadline (audit H1)
    uint32 constant SN = SN_DOMAIN;
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC;
    address constant TSLA = 0x322F0929c4625eD5bAd873c95208D54E1c003b2d;
    address constant MAILBOX = 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7;
    address constant KYBER = 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5;
    address constant LS_DEPOSITORY = 0xE226E4825CB215aBaFAd98fdd400583eAb6a594f;
    address constant LS_SOLVER = 0x2Fc617E933a52713247CE25730f6695920B3befe; // whitelisted receiver, measured 2026-12-09
    bytes32 constant COLLATERAL_HASH = 0x144597a7352e41385b1f6dfe7c639fe741d271560091c4f5da3575af7461219e;
    bytes32 constant SN_USDG = bytes32(uint256(0x05a1d0115d0e6e5a7c3f1f6c0d2b3e4f5a6b7c8d9e0f1a2b3c4d5e6f7a8b9c0d));
    bytes32 constant SN_NVDA = bytes32(uint256(0x0712c0ffee0000000000000000000000000000000000000000000000000000aa));
    bytes32 constant USER = bytes32(uint256(0x04a3b2c1d0e0f00112233445566778899aabbccddeeff00112233445566778));
    bytes32 constant DISPATCH = keccak256("Dispatch(address,uint32,bytes32,bytes)");

    bool forked;
    string skipWhy;
    bytes collateralCode;
    RhStockRoute route;
    SStockGuardIsm guard;
    address usdgRouter;
    address nvdaRouter;
    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address lsReceiver = LS_SOLVER;

    function setUp() public {
        string memory rpc = vm.envOr("RH_FORK_RPC", string("https://rpc.mainnet.chain.robinhood.com"));
        try vm.createSelectFork(rpc) returns (uint256) {
            forked = true;
        } catch {
            skipWhy = "Robinhood RPC unreachable: fork tests NOT run";
            return;
        }
        if (block.chainid != 4663) {
            forked = false;
            skipWhy = "RPC is not Robinhood Chain (4663)";
            return;
        }
        // Hyperlane's collateral is cancun bytecode; Robinhood Chain runs cancun opcodes
        vm.setEvmVersion("cancun");
        // Robinhood Chain is an Arbitrum Orbit chain: some v4 pool hooks Kyber routes through (seen 2026-12-12: hook
        // 0xC0ed…e434 on pool 0xA151…8010) call ArbSys.arbBlockNumber() at 0x64 in beforeSwap. The node reports 0xFE as
        // that address's code and forge has no Arbitrum precompiles, so the call hits INVALID, burns all gas and the
        // whole swap reverts SwapFailed (run 48937625731: both live-Kyber tests, ~903M gas) whenever the live route
        // happens to use such a pool. On Arbitrum arbBlockNumber() is the L2 block number, i.e. block.number here.
        vm.etch(address(0x64), hex"00");
        vm.mockCall(address(0x64), abi.encodeWithSignature("arbBlockNumber()"), abi.encode(block.number));
        collateralCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        assertEq(keccak256(collateralCode), COLLATERAL_HASH);
        route = new RhStockRoute(
            RhStockRoute.Config({
                usdg: USDG,
                mailbox: MAILBOX,
                feeRecipient: makeAddr("feeTo"),
                maxFeeBps: 100,
                maxKeeperFee: 1e6,
                lsDepository: LS_DEPOSITORY,
                collateralCodeHash: COLLATERAL_HASH,
                rescueDelay: 2 hours,
                gasToStarknet: 64_000,
                surplusMin: 500_000,
                owner: owner,
                guardian: makeAddr("guardian"),
                pauser: makeAddr("pauser"),
                maxPause: 3 days,
                loosenDelay: 2 days,
                maxLsDeposit: 2_000e6,
                exitGrace: GRACE,
                rescueDelayEvm: 2 hours,
                feeBps: 0
            })
        );
        guard = route.ISM();
        vm.startPrank(owner);
        usdgRouter = route.deployRoute(USDG, SN_USDG, collateralCode, address(0), 10_000e6, 1 hours);
        nvdaRouter = route.deployRoute(NVDA, SN_NVDA, collateralCode, address(0), 100e18, 1 hours);
        route.setKeeper(keeper, true);
        route.addVenue(1, Venue(KYBER, KYBER, VENUE_KYBER, true));
        vm.stopPrank();
        vm.deal(keeper, 1 ether);
    }

    function _need() internal {
        if (!forked) vm.skip(true, skipWhy);
    }

    /// A live Kyber route for `amountIn` paying `recipient`; skips the test when the API is unreachable.
    function _kyber(address tokenIn, address tokenOut, uint256 amountIn, address recipient)
        internal
        returns (bytes memory data, uint256 out)
    {
        string[] memory cmd = new string[](6);
        cmd[0] = "node";
        cmd[1] = "script/stockroute-kyber.mjs";
        cmd[2] = vm.toString(tokenIn);
        cmd[3] = vm.toString(tokenOut);
        cmd[4] = vm.toString(amountIn);
        cmd[5] = vm.toString(recipient);
        Vm.FfiResult memory r = vm.tryFfi(cmd);
        if (r.exitCode != 0 || r.stdout.length == 0) vm.skip(true, string.concat("Kyber API unreachable: ", string(r.stderr)));
        address router;
        (data, out, router) = abi.decode(r.stdout, (bytes, uint256, address));
        assertEq(router, KYBER);
    }

    /// Layerswap's payout: a plain USDG transfer from a holder to the (still empty) box address.
    function _layerswapPays(address box, uint256 amount) internal {
        address ls = makeAddr("layerswapHotWallet");
        deal(USDG, ls, amount);
        vm.prank(ls);
        IERC20(USDG).transfer(box, amount);
    }

    function _order(uint256 minIn, uint256 minRate) internal view returns (BuyOrder memory) {
        return BuyOrder({
            snUser: USER,
            stock: NVDA,
            minIn: minIn,
            minRate: minRate,
            keeperFee: 250_000,
            feeBps: 0,
            deadline: uint64(vm.getBlockTimestamp() + 30 minutes),
            salt: keccak256(abi.encode("fork", minIn, minRate)),
            lane: 0
        });
    }

    /// (router, recipient, amount) of the TokenMessage in the last Mailbox Dispatch log.
    function _dispatched(Vm.Log[] memory logs) internal pure returns (address sender, uint32 dest, bytes32 to, uint256 amount) {
        for (uint256 i = logs.length; i > 0; --i) {
            Vm.Log memory l = logs[i - 1];
            if (l.topics.length == 4 && l.topics[0] == DISPATCH) {
                sender = address(uint160(uint256(l.topics[1])));
                dest = uint32(uint256(l.topics[2]));
                bytes memory m = abi.decode(l.data, (bytes));
                assembly {
                    to := mload(add(m, add(32, 77)))
                    amount := mload(add(m, add(32, 109)))
                }
                return (sender, dest, to, amount);
            }
        }
        revert("no Dispatch");
    }

    // ───────────────────────────── T-F9 on the real chain ─────────────────────────────

    function test_fork_deployRoute_real_collateral_is_renounced_and_pinned() public {
        _need();
        IHypCollateral c = IHypCollateral(nvdaRouter);
        assertEq(c.owner(), address(0));
        assertEq(c.interchainSecurityModule(), address(guard));
        assertEq(c.routers(SN), SN_NVDA);
        assertEq(c.destinationGas(SN), 64_000);
        assertEq(c.wrappedToken(), NVDA);
        assertEq(c.feeRecipient(), address(0));
        assertEq(c.totalAssets(), 0);
        assertEq(IRebalancing(nvdaRouter).allowedRebalancers().length, 0);
        assertEq(IRebalancing(nvdaRouter).allowedBridges(SN).length, 0);
        assertEq(guard.route(abi.encodePacked(uint8(3), uint32(0), SN, bytes32(0), uint32(4663), bytes32(0))), IRealMailbox(MAILBOX).defaultIsm());
        uint256 q = c.quoteGasPayment(SN);
        emit log_named_decimal_uint("IGP quote to Starknet (ETH)", q, 18);
        emit log_named_address("live default ISM", IRealMailbox(MAILBOX).defaultIsm());
        assertGt(q, 0);
    }

    // ───────────────────────────── T-F1 / T-F2 / T-F3 ─────────────────────────────

    function test_fork_buy_real_kyber_real_nvda_real_mailbox() public {
        _need();
        uint256 deposit = 20e6;
        BuyOrder memory probe = _order(deposit, 1);
        // the order commits to a floor computed from a live quote (1% under it), like the browser does
        (, uint256 quoted) = _kyber(USDG, NVDA, deposit - probe.keeperFee, makeAddr("quoteOnly"));
        uint256 minRate = quoted * 99 / 100 * 1e18 / (deposit - probe.keeperFee);
        BuyOrder memory o = _order(deposit * 995 / 1000, minRate);
        address box = route.buyBoxOf(o);
        _layerswapPays(box, deposit);
        uint256 amountIn = deposit - o.keeperFee;
        (bytes memory data,) = _kyber(USDG, NVDA, amountIn, box);
        uint256 fee = IHypCollateral(nvdaRouter).quoteGasPayment(SN);
        uint256 eth0 = keeper.balance;
        vm.recordLogs();
        uint256 g0 = gasleft();
        vm.prank(keeper);
        route.openAndBuy{value: fee * 2}(o, 1, amountIn, data);
        uint256 gasUsed = g0 - gasleft();
        (address sender, uint32 dest, bytes32 to, uint256 amount) = _dispatched(vm.getRecordedLogs());
        emit log_named_uint("openAndBuy gas (clone + live Kyber + transferRemote)", gasUsed);
        emit log_named_decimal_uint("NVDA delivered for $19.75", amount, 18);
        assertEq(sender, nvdaRouter);
        assertEq(dest, SN);
        assertEq(to, USER);
        assertGe(amount, amountIn * minRate / 1e18);
        assertEq(IERC20(NVDA).balanceOf(nvdaRouter), amount, "locked as collateral");
        assertEq(IERC20(USDG).balanceOf(box), 0);
        assertEq(IERC20(NVDA).balanceOf(box), 0);
        assertEq(IERC20(USDG).balanceOf(keeper), o.keeperFee);
        assertEq(keeper.balance, eth0 - fee, "the IGP overpayment came back to the keeper");
        assertEq(IERC20(USDG).allowance(box, KYBER), 0);
        assertEq(IERC20(NVDA).allowance(box, nvdaRouter), 0);
        assertEq(RhBuyBox(payable(box)).state(), 1);
    }

    function test_fork_floor_and_calldata_checks_with_a_real_route() public {
        _need();
        uint256 deposit = 20e6;
        BuyOrder memory o = _order(deposit, 1);
        uint256 amountIn = deposit - o.keeperFee;
        address quoteOnly = makeAddr("quoteOnly2");
        (, uint256 quoted) = _kyber(USDG, NVDA, amountIn, quoteOnly);
        o = _order(deposit, quoted * 105 / 100 * 1e18 / amountIn); // a floor 5% above the market
        address box = route.buyBoxOf(o);
        _layerswapPays(box, deposit);
        (bytes memory data,) = _kyber(USDG, NVDA, amountIn, box);
        uint256 fee = IHypCollateral(nvdaRouter).quoteGasPayment(SN);
        vm.prank(keeper);
        vm.expectPartialRevert(RhBoxBase.Slippage.selector);
        route.openAndBuy{value: fee}(o, 1, amountIn, data);
        // the same real route aimed at another receiver is refused before any token moves
        (bytes memory other,) = _kyber(USDG, NVDA, amountIn, quoteOnly);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(KyberCheck.KyberRoute.selector, uint8(4)));
        route.openAndBuy{value: fee}(o, 1, amountIn, other);
        assertEq(IERC20(USDG).balanceOf(box), deposit);
    }

    // ───────────────────────────── T-F4 refund over the real USDG route ─────────────────────────────

    function test_fork_refund_after_deadline_dispatches_S_USDG() public {
        _need();
        BuyOrder memory o = _order(10e6, 1e18);
        address box = route.buyBoxOf(o);
        _layerswapPays(box, 15e6);
        vm.warp(o.deadline + GRACE + 1);
        address anyone = makeAddr("anyone");
        vm.deal(anyone, 1 ether);
        uint256 fee = IHypCollateral(usdgRouter).quoteGasPayment(SN);
        vm.recordLogs();
        vm.prank(anyone);
        route.refundBuy{value: fee}(o);
        (address sender, uint32 dest, bytes32 to, uint256 amount) = _dispatched(vm.getRecordedLogs());
        assertEq(sender, usdgRouter);
        assertEq(dest, SN);
        assertEq(to, USER);
        assertEq(amount, 15e6 - o.keeperFee);
        assertEq(IERC20(USDG).balanceOf(usdgRouter), 15e6 - o.keeperFee);
        assertEq(IERC20(USDG).balanceOf(anyone), o.keeperFee);
    }

    // ───────────────────────────── T-F5 sell: real Mailbox.process through the guard ─────────────────────────────

    function test_fork_sell_release_through_real_mailbox_then_real_kyber() public {
        _need();
        // first a real buy locks NVDA in the router
        uint256 deposit = 30e6;
        BuyOrder memory b = _order(deposit, 1);
        address bbox = route.buyBoxOf(b);
        _layerswapPays(bbox, deposit);
        (bytes memory bdata,) = _kyber(USDG, NVDA, deposit - b.keeperFee, bbox);
        uint256 fee = IHypCollateral(nvdaRouter).quoteGasPayment(SN);
        vm.prank(keeper);
        route.openAndBuy{value: fee}(b, 1, deposit - b.keeperFee, bdata);
        uint256 locked = IERC20(NVDA).balanceOf(nvdaRouter);
        assertGt(locked, 0);

        // the user burns half of it on Starknet; the release arrives through the REAL Mailbox.process. The live default
        // ISM needs real Starknet validator signatures, so it is answered by a mock here (T-H2 replays real ones).
        uint256 amount = locked / 2;
        (, uint256 usdgQuote) = _kyber(NVDA, USDG, amount, makeAddr("quoteOnly3"));
        SellOrder memory o = SellOrder({
            snUser: USER,
            token: NVDA,
            amount: amount,
            minOut: usdgQuote * 99 / 100,
            keeperFee: 100_000,
            feeBps: 0,
            deadline: uint64(vm.getBlockTimestamp() + 30 minutes),
            lsId: bytes32(uint256(30_264_583)), // a Layerswap sequence_number, left-padded
            lsReceiver: lsReceiver,
            lsAmount: usdgQuote * 99 / 100 - 100_000,
            lsExpiry: uint64(vm.getBlockTimestamp() + 5 hours),
            lsAll: false,
            salt: keccak256("sell"),
            lane: 0
        });
        address box = route.sellBoxOf(o);
        address dIsm = IRealMailbox(MAILBOX).defaultIsm();
        vm.mockCall(dIsm, abi.encodeWithSignature("verify(bytes,bytes)"), abi.encode(true));
        bytes memory message = abi.encodePacked(
            uint8(3), uint32(424242), SN, SN_NVDA, uint32(4663), bytes32(uint256(uint160(nvdaRouter))),
            abi.encodePacked(bytes32(uint256(uint160(box))), amount)
        );
        uint256 avail0 = guard.available(nvdaRouter);
        uint256 pg0 = gasleft();
        IRealMailbox(MAILBOX).process("", message);
        uint256 processGas = pg0 - gasleft();
        // the release's whole process (ISM answered by a mock; the real 2-of-3 check adds its own cost, see T-H2)
        emit log_named_uint("Robinhood process gas, release (guard + collateral handle, ISM mocked)", processGas);
        assertLt(processGas, 250_000, "fits the 250,000 destination gas the S- copies record for 4663");
        assertTrue(IRealMailbox(MAILBOX).delivered(keccak256(message)));
        assertEq(IERC20(NVDA).balanceOf(box), amount);
        assertEq(guard.available(nvdaRouter), avail0 - amount, "the release consumed the hourly bucket");
        // a release with a foreign Starknet sender is refused by the real router even with the ISM mocked open
        bytes memory forged = abi.encodePacked(
            uint8(3), uint32(424243), SN, bytes32(uint256(0xbad)), uint32(4663), bytes32(uint256(uint160(nvdaRouter))),
            abi.encodePacked(bytes32(uint256(uint160(box))), amount)
        );
        vm.expectRevert();
        IRealMailbox(MAILBOX).process("", forged);
        vm.clearMockedCalls();

        (bytes memory sdata,) = _kyber(NVDA, USDG, amount, box);
        uint256 solver0 = IERC20(USDG).balanceOf(LS_SOLVER);
        vm.prank(keeper);
        route.openAndSell(o, 1, sdata);
        assertEq(IERC20(USDG).balanceOf(LS_SOLVER) - solver0, o.lsAmount, "the real Depository paid the solver exactly");
        assertEq(IERC20(NVDA).balanceOf(box), 0);
        assertEq(IERC20(NVDA).allowance(box, KYBER), 0);
        assertEq(RhSellBox(payable(box)).state(), 1);
    }

    function test_fork_returnSell_sends_real_stock_back_over_hyperlane() public {
        _need();
        // collateral already in the router (stands for earlier buys), then a release that never sells
        deal(NVDA, nvdaRouter, 1e18);
        SellOrder memory o = SellOrder({
            snUser: USER, token: NVDA, amount: 0.2e18, minOut: 1, keeperFee: 0, feeBps: 0,
            deadline: uint64(vm.getBlockTimestamp() + 30 minutes), lsId: bytes32(0), lsReceiver: lsReceiver, lsAmount: 1,
            lsExpiry: uint64(vm.getBlockTimestamp() + 5 hours), lsAll: false, salt: keccak256("ret"),
            lane: 0
        });
        address box = route.sellBoxOf(o);
        vm.prank(MAILBOX);
        IHypCollateralHandle(nvdaRouter).handle(SN, SN_NVDA, abi.encodePacked(bytes32(uint256(uint160(box))), uint256(0.2e18)));
        assertEq(IERC20(NVDA).balanceOf(box), 0.2e18);
        vm.warp(o.deadline + GRACE + 1);
        uint256 fee = IHypCollateral(nvdaRouter).quoteGasPayment(SN);
        vm.recordLogs();
        route.returnSell{value: fee}(o);
        (address sender,, bytes32 to, uint256 amount) = _dispatched(vm.getRecordedLogs());
        assertEq(sender, nvdaRouter);
        assertEq(to, USER);
        assertEq(amount, 0.2e18);
        assertEq(IERC20(NVDA).balanceOf(nvdaRouter), 1e18);
    }

    // ───────────────────────────── Layerswap's real Depository (S-USDG cash-out: no swap, no Kyber) ─────────────────────

    function _cashOut(uint256 amount, address receiver, uint256 lsAmount) internal returns (SellOrder memory o, address box) {
        deal(USDG, usdgRouter, IERC20(USDG).balanceOf(usdgRouter) + amount); // collateral from earlier S-USDG mints
        o = SellOrder({
            snUser: USER, token: USDG, amount: amount, minOut: amount, keeperFee: 100_000, feeBps: 0,
            deadline: uint64(vm.getBlockTimestamp() + 30 minutes), lsId: bytes32(uint256(30_272_843)),
            lsReceiver: receiver, lsAmount: lsAmount, lsExpiry: uint64(vm.getBlockTimestamp() + 5 hours), lsAll: false,
            salt: keccak256(abi.encode("cash", amount, receiver, lsAmount)), lane: 0
        });
        box = route.sellBoxOf(o);
        vm.prank(MAILBOX);
        IHypCollateralHandle(usdgRouter).handle(SN, SN_USDG, abi.encodePacked(bytes32(uint256(uint160(box))), amount));
        assertEq(IERC20(USDG).balanceOf(box), amount);
    }

    function test_fork_layerswap_depository_facts_hold() public {
        _need();
        ILayerswapDepository d = ILayerswapDepository(LS_DEPOSITORY);
        assertGt(LS_DEPOSITORY.code.length, 0);
        assertFalse(d.paused());
        assertTrue(d.isWhitelisted(LS_SOLVER), "the solver we pay is whitelisted");
        assertFalse(d.isWhitelisted(makeAddr("attacker")));
    }

    function test_fork_susdg_cash_out_into_the_real_depository() public {
        _need();
        (SellOrder memory o, address box) = _cashOut(25e6, LS_SOLVER, 24.9e6);
        uint256 solver0 = IERC20(USDG).balanceOf(LS_SOLVER);
        vm.recordLogs();
        vm.prank(keeper);
        route.openAndSell(o, 0, "");
        assertEq(IERC20(USDG).balanceOf(LS_SOLVER) - solver0, 24.9e6, "pulled == amount on the real Depository");
        assertEq(IERC20(USDG).balanceOf(box), 0);
        assertEq(IERC20(USDG).allowance(box, LS_DEPOSITORY), 0, "approval reset");
        // Layerswap matches the deposit to the swap by Deposited.id = the swap's sequence_number
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter == LS_DEPOSITORY && logs[i].topics.length > 1 && logs[i].topics[1] == o.lsId) seen = true;
        }
        assertTrue(seen, "Deposited(id = sequence_number) emitted by the real Depository");
    }

    function test_fork_real_depository_refuses_a_receiver_layerswap_never_whitelisted() public {
        _need();
        (SellOrder memory o, address box) = _cashOut(25e6, makeAddr("attacker"), 24.9e6);
        vm.prank(keeper);
        vm.expectRevert();
        route.openAndSell(o, 0, "");
        assertEq(IERC20(USDG).balanceOf(box), 25e6, "nothing left the box");
        vm.warp(o.deadline + GRACE + 1);
        uint256 fee = IHypCollateral(usdgRouter).quoteGasPayment(SN);
        route.returnSell{value: fee}(o); // the S-USDG goes back to the user
        assertEq(IERC20(USDG).balanceOf(box), 0);
    }

    function test_fork_deposit_above_the_cap_fails_and_the_guardian_can_lower_it() public {
        _need();
        (SellOrder memory o,) = _cashOut(2_500e6, LS_SOLVER, 2_499e6);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(RhBoxBase.TooBig.selector, 2_499e6, 2_000e6));
        route.openAndSell(o, 0, "");
        vm.prank(makeAddr("guardian"));
        route.setMaxLsDeposit(500e6);
        assertEq(route.maxLsDeposit(), 500e6);
    }
}

interface IHypCollateralHandle {
    function handle(uint32 origin, bytes32 sender, bytes calldata message) external payable;
}
