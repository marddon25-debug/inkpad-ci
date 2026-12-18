// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {RhStockRoute} from "../../src/stockroute/RhStockRoute.sol";
import {SStockGuardIsm} from "../../src/stockroute/SStockGuardIsm.sol";
import {RhSolverDesk} from "../../src/stockroute/RhSolverDesk.sol";
import {RhSolverSellBox} from "../../src/stockroute/RhSolverSellBox.sol";
import {RhKeeperRelay} from "../../src/stockroute/RhKeeperRelay.sol";
import {SellOrder, Venue, VENUE_KYBER, SN_DOMAIN, IHypCollateral} from "../../src/stockroute/lib/Types.sol";

interface IMailboxFork {
    function defaultIsm() external view returns (address);
    function delivered(bytes32 id) external view returns (bool);
    function nonce() external view returns (uint32);
}

/// Fast lane audit proofs 11 / 1b / 4-RH on a Robinhood Chain mainnet fork (STOCKS_AUDIT_FAST_CONTRACTS.md section 6),
/// in two phases around the Starknet devnet driver (script/stockroute/sn-devnet-fastlane.mjs):
///   phase 1  FAST_RH_OUT=<rh.json> RH_FORK_BLOCK=<n> forge test --match-test test_fast_phase1
///            route core + NVDA route (S- token = the devnet's predicted S-NVDA) + desk + sell lane + relay, then
///            buyAndLock(orderId3) with a live Kyber route and 3x the Hyperlane fee: writes rh.json (route, router,
///            sellBox, buyMessage, buyMessageId) for the devnet run (P3 / P1b there).
///   phase 2  FAST_RH_OUT=<rh.json> FAST_SN_OUT=<sn-fastlane-out.json> forge test --match-test test_fast_phase2
///            the devnet's REAL fill_sell message (escrow -> Starknet mailbox) delivered on Robinhood through
///            RhKeeperRelay.sellOrRevert and sold into the solver sell lane. The live default ISM is answered by
///            vm.mockCall: no real Starknet validator can sign a message made on a fork (labelled in the result).
/// Both phases pin the same fork block so every address is the same. Skips (NOT a pass) without RPC / Kyber / inputs.
contract FastLaneDeskForkTest is Test {
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant NVDA = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC;
    address constant MAILBOX = 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7;
    address constant KYBER = 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5;
    address constant LS_DEPOSITORY = 0xE226E4825CB215aBaFAd98fdd400583eAb6a594f;
    bytes32 constant COLLATERAL_HASH = 0x144597a7352e41385b1f6dfe7c639fe741d271560091c4f5da3575af7461219e;
    bytes32 constant DISPATCH = keccak256("Dispatch(address,uint32,bytes32,bytes)");
    bytes32 constant DISPATCH_ID = keccak256("DispatchId(bytes32)");
    // from `sn-devnet-fastlane.mjs --predict` (deterministic devnet addresses; fixed salts and seed 7)
    bytes32 constant SN_NVDA = 0x077aacfac40400fb9040036fb70ebf5694002124002649cbe1793aed4da3774f;
    bytes32 constant ORDER3 = 0x02ddcc85468bc30d46e7350a2523bcc681d198a30698fd8ce3be3f1448c468e2;
    bytes32 constant SN_SOLVER = 0x0227e990052934309de53ed6f0c9b5cbe833bdc9c0eaf53328240729d5a30b56;
    bytes32 constant SN_USER = 0x01e34f761133d943f1c81a5b7adfe28b956bb2ea603f26fd507aa987833909a7;
    uint8 constant LANE = 2;
    uint256 constant SELL_AMOUNT = 0.25e18; // the devnet's o4.amountIn
    uint64 constant SELL_DEADLINE = 4_102_444_800; // 2100-01-01: fixed, so the sell box is the same in both phases

    bool forked;
    string skipWhy;
    RhStockRoute route;
    SStockGuardIsm guard;
    RhSolverDesk desk;
    RhKeeperRelay relay;
    address nvdaRouter;
    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address solver = makeAddr("solverRh");

    function setUp() public {
        string memory rpc = vm.envOr("RH_FORK_RPC", string("https://rpc.mainnet.chain.robinhood.com"));
        uint256 blk = vm.envOr("RH_FORK_BLOCK", uint256(0));
        try this.forkAt(rpc, blk) {
            forked = block.chainid == 4663;
            if (!forked) skipWhy = "RPC is not Robinhood Chain (4663)";
        } catch {
            skipWhy = "Robinhood RPC unreachable: fork tests NOT run";
            return;
        }
        if (!forked) return;
        vm.setEvmVersion("cancun");
        bytes memory code = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        assertEq(keccak256(code), COLLATERAL_HASH);
        route = new RhStockRoute(
            RhStockRoute.Config({
                usdg: USDG, mailbox: MAILBOX, feeRecipient: makeAddr("feeTo"), maxFeeBps: 100, maxKeeperFee: 1e6,
                lsDepository: LS_DEPOSITORY, collateralCodeHash: COLLATERAL_HASH, rescueDelay: 2 hours,
                gasToStarknet: 64_000, surplusMin: 500_000, owner: owner, guardian: makeAddr("guardian"),
                pauser: makeAddr("pauser"), maxPause: 3 days, loosenDelay: 2 days, maxLsDeposit: 1_000e6,
                exitGrace: 24 hours, rescueDelayEvm: 12 hours, feeBps: 50
            })
        );
        guard = route.ISM();
        vm.startPrank(owner);
        nvdaRouter = route.deployRoute(NVDA, SN_NVDA, code, address(0), 100e18, 1 hours);
        route.addVenue(1, Venue(KYBER, KYBER, VENUE_KYBER, true));
        route.addLane(LANE, "", type(RhSolverSellBox).creationCode);
        route.setLane(LANE, true);
        relay = new RhKeeperRelay(route, owner);
        relay.setOperator(keeper, true);
        route.setKeeper(address(relay), true);
        vm.stopPrank();
        desk = new RhSolverDesk(address(route), 1, makeAddr("sweepTo"));
        vm.deal(solver, 1 ether);
        vm.deal(keeper, 1 ether);
    }

    function forkAt(string memory rpc, uint256 blk) external {
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);
    }

    function _need() internal {
        if (!forked) vm.skip(true, skipWhy);
    }

    function _kyber(address tokenIn, address tokenOut, uint256 amountIn, address recipient) internal returns (bytes memory data, uint256 out) {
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

    function _sellOrder() internal view returns (SellOrder memory) {
        return SellOrder({
            snUser: SN_USER, token: NVDA, amount: SELL_AMOUNT, minOut: 1, keeperFee: 100_000, feeBps: 0,
            deadline: SELL_DEADLINE, lsId: bytes32(uint256(0x44)), lsReceiver: solver, lsAmount: 0,
            lsExpiry: SELL_DEADLINE, lsAll: false, salt: keccak256("fast lane fork"), lane: LANE
        });
    }

    /// buyAndLock from the solver with `value` ETH; returns the dispatched message and the desk's Bought fields.
    function _buy(bytes32 orderId, uint256 usdgIn, uint256 value) internal returns (bytes memory message, bytes32 dispatchId, bytes32 boughtId, uint256 locked, uint256 ethSpent) {
        deal(USDG, solver, usdgIn);
        (bytes memory data,) = _kyber(USDG, NVDA, usdgIn, address(desk));
        uint256 e0 = solver.balance;
        vm.recordLogs();
        vm.startPrank(solver);
        IERC20(USDG).approve(address(desk), usdgIn);
        (boughtId, locked) = desk.buyAndLock{value: value}(orderId, NVDA, usdgIn, 1, data, SN_SOLVER);
        vm.stopPrank();
        ethSpent = e0 - solver.balance;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != MAILBOX) continue;
            if (logs[i].topics[0] == DISPATCH) message = abi.decode(logs[i].data, (bytes));
            if (logs[i].topics[0] == DISPATCH_ID) dispatchId = logs[i].topics[1];
        }
    }

    function test_fast_phase1_buyAndLock_real_kyber_overpaid_fee_comes_back() public {
        _need();
        uint256 fee = IHypCollateral(nvdaRouter).quoteGasPayment(SN_DOMAIN);
        (bytes memory message, bytes32 dispatchId, bytes32 boughtId, uint256 locked, uint256 ethSpent) = _buy(ORDER3, 5e6, 3 * fee);
        assertEq(ethSpent, fee, "P11: 3x the Hyperlane fee sent, exactly 1x spent: the overpayment came back to the solver");
        assertEq(keccak256(message), dispatchId, "P1: DispatchId = keccak(message)");
        assertEq(boughtId, dispatchId, "Bought.messageId = the mailbox's id");
        assertEq(locked & ((1 << 40) - 1), uint256(ORDER3) & ((1 << 40) - 1), "the locked amount carries the order's 40-bit tag");
        assertEq(IERC20(NVDA).balanceOf(nvdaRouter), locked, "locked as collateral");
        assertEq(IERC20(USDG).balanceOf(address(desk)), 0, "desk keeps no USDG");
        assertEq(IERC20(NVDA).balanceOf(address(desk)), 0, "desk keeps no stock dust");
        assertEq(address(desk).balance, 0, "desk keeps no ETH");
        assertTrue(desk.doneFor(solver, ORDER3));
        // message layout: version 3 | nonce | 4663 | router | SN | S-NVDA | (SN_SOLVER, locked)
        assertEq(uint8(message[0]), 3);
        bytes32 sender;
        bytes32 recipient;
        bytes32 to;
        uint256 amt;
        assembly {
            sender := mload(add(message, add(32, 9)))
            recipient := mload(add(message, add(32, 45)))
            to := mload(add(message, add(32, 77)))
            amt := mload(add(message, add(32, 109)))
        }
        assertEq(sender, bytes32(uint256(uint160(nvdaRouter))));
        assertEq(recipient, SN_NVDA);
        assertEq(to, SN_SOLVER);
        assertEq(amt, locked);
        address sellBox = route.sellBoxOf(_sellOrder());
        emit log_named_decimal_uint("NVDA locked for 5 USDG", locked, 18);
        emit log_named_decimal_uint("Hyperlane fee paid (ETH)", ethSpent, 18);
        string memory outPath = vm.envOr("FAST_RH_OUT", string(""));
        if (bytes(outPath).length != 0) {
            string memory j = "rh";
            vm.serializeAddress(j, "route", address(route));
            vm.serializeAddress(j, "router", nvdaRouter);
            vm.serializeAddress(j, "rhStock", NVDA);
            vm.serializeAddress(j, "sellBox", sellBox);
            vm.serializeUint(j, "block", block.number);
            vm.serializeBytes32(j, "buyMessageId", dispatchId);
            string memory s = vm.serializeBytes(j, "buyMessage", message);
            vm.writeJson(s, outPath);
        }
    }

    function test_fast_phase2_starknet_fill_sell_message_sold_through_the_relay() public {
        _need();
        string memory snOut = vm.envOr("FAST_SN_OUT", string(""));
        if (bytes(snOut).length == 0) vm.skip(true, "FAST_SN_OUT not set: phase 2 NOT run");
        string memory sj = vm.readFile(snOut);
        bytes memory message = vm.parseJsonBytes(sj, ".sellMessage");
        bytes32 snId = vm.parseJsonBytes32(sj, ".sellMessageId");
        assertEq(keccak256(message), snId, "P1 (sell): keccak of the Starknet mailbox's message = SellFilled.message_id");
        string memory rhOut = vm.envOr("FAST_RH_OUT", string(""));
        if (bytes(rhOut).length != 0) assertEq(vm.parseJsonAddress(vm.readFile(rhOut), ".sellBox"), route.sellBoxOf(_sellOrder()), "same sell box as phase 1");
        // collateral to release: a larger desk buy first (a different order id)
        uint256 fee = IHypCollateral(nvdaRouter).quoteGasPayment(SN_DOMAIN);
        _buy(bytes32(uint256(0x5e11ab1e)), 80e6, fee);
        assertGe(IERC20(NVDA).balanceOf(nvdaRouter), SELL_AMOUNT);
        SellOrder memory o = _sellOrder();
        address box = route.sellBoxOf(o);
        (bytes memory data, uint256 quoted) = _kyber(NVDA, USDG, SELL_AMOUNT, box);
        // minOut stays 1: it is part of the order hash, and the devnet's message already names this box; the sale is
        // checked against the live quote below instead
        // LABELLED MOCK: the live default ISM would need real Starknet validator signatures of this fork-made message
        vm.mockCall(IMailboxFork(MAILBOX).defaultIsm(), abi.encodeWithSignature("verify(bytes,bytes)"), abi.encode(true));
        uint256 u0 = IERC20(USDG).balanceOf(solver);
        uint256 k0 = IERC20(USDG).balanceOf(address(relay));
        uint256 g0 = gasleft();
        vm.prank(keeper);
        address got = relay.sellOrRevert("", message, o, 1, data, 0);
        uint256 gasUsed = g0 - gasleft();
        vm.clearMockedCalls();
        assertEq(got, box);
        assertTrue(IMailboxFork(MAILBOX).delivered(snId), "the Starknet message is delivered on Robinhood");
        uint256 paid = IERC20(USDG).balanceOf(solver) - u0;
        uint256 kfee = IERC20(USDG).balanceOf(address(relay)) - k0;
        assertEq(kfee, o.keeperFee, "keeper fee to the relay (the keeper of record)");
        assertGe(paid + kfee, quoted * 98 / 100, "sold within 2% of the live quote");
        assertEq(IERC20(NVDA).balanceOf(box), 0);
        assertEq(RhSolverSellBox(payable(box)).state(), 1);
        emit log_named_uint("sellOrRevert gas (process + guard + release + Kyber sale; ISM mocked)", gasUsed);
        emit log_named_decimal_uint("USDG to the solver for 0.25 NVDA", paid, 6);
        // replay: the same message again is a no-op delivery and the sale cannot run twice
        vm.prank(keeper);
        vm.expectRevert();
        relay.sellOrRevert("", message, o, 1, data, 0);
    }
}
