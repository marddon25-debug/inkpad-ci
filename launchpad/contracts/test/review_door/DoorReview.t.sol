// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {UniWarpHub} from "../../src/crosschain/UniWarpHub.sol";
import {UniDoorArc} from "../../src/crosschain/UniDoorArc.sol";
import {ArcUsdcStub} from "../crosschain/UniDoorArcFork.t.sol";

interface IMTr {
    function attesterManager() external view returns (address);
    function enableAttester(address) external;
    function setSignatureThreshold(uint256) external;
    function receiveMessage(bytes calldata message, bytes calldata attestation) external returns (bool);
}

interface IQuote {
    function quoteGasPayment(uint32) external view returns (uint256);
}

/// Adversarial review of UniDoorArc on an Arc mainnet fork (same harness as UniDoorArcFork.t.sol).
contract DoorReviewTest is Test {
    address constant DD = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address constant MT = 0x81D40F21F12A8F0E3252Bccb954D722d4c464B64;
    address constant TM = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant LAUNCHER = 0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34;
    address constant LAUNCHER_AS = 0x39A8F2ca509596e60C10bE200c98a87E4484A52e;
    address constant LAUNCHER_ASX = 0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40;
    address constant TOKEN = 0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B;
    address constant VENUE = 0x5acC37E70b1eBbc567260470d3762960703323a5;
    uint32 constant BASE_DOMAIN = 6;
    uint32 constant ARC_DOMAIN = 26;

    Vm.Wallet attester;
    UniDoorArc door;
    UniWarpHub hub;
    address homeRouter;
    address buyer = address(0xB0B);
    address relayer = address(0x7E1A);
    bytes collateralCode;
    bytes syntheticCode;
    uint256 nonceSeed;

    function setUp() public {
        vm.createSelectFork(vm.envOr("ARC_FORK_RPC", string("https://arc.drpc.org")));
        vm.setEvmVersion("cancun");
        attester = vm.createWallet("cctp-attester");
        vm.startPrank(IMTr(MT).attesterManager());
        IMTr(MT).enableAttester(attester.addr);
        IMTr(MT).setSignatureThreshold(1);
        vm.stopPrank();
        vm.etch(USDC, address(new ArcUsdcStub()).code);
        collateralCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        syntheticCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20.hex"));
        hub = _hub();
        uint32[] memory evm = new uint32[](3);
        (evm[0], evm[1], evm[2]) = (56, 5042, 8453);
        UniWarpHub.RouteSpec memory s;
        s.home = 5042;
        s.homeToken = bytes32(uint256(uint160(TOKEN)));
        s.deployer = address(this);
        s.name = IERC20Metadata(TOKEN).name();
        s.symbol = IERC20Metadata(TOKEN).symbol();
        s.decimals = IERC20Metadata(TOKEN).decimals();
        s.evm = evm;
        homeRouter = hub.deployRoute(collateralCode, syntheticCode, s);
        door = new UniDoorArc(MT, TM, USDC, address(hub), [LAUNCHER, LAUNCHER_AS, LAUNCHER_ASX]);
    }

    function _hub() internal returns (UniWarpHub) {
        uint32[] memory d = new uint32[](10);
        address[] memory m = new address[](10);
        (d[0], m[0]) = (1, 0xc005dc82818d67AF737725bD4bf75435d065D239);
        (d[1], m[1]) = (10, 0xd4C1905BB1D26BC93DAC913e13CaCC278CdCC80D);
        (d[2], m[2]) = (56, 0x2971b9Aec44bE4eb673DF1B88cDB57b96eefe8a4);
        (d[3], m[3]) = (137, 0x5d934f4e2f797775e53561bB72aca21ba36B96BB);
        (d[4], m[4]) = (143, 0x3a464f746D23Ab22155710f44dB16dcA53e0775E);
        (d[5], m[5]) = (4663, 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7);
        (d[6], m[6]) = (5042, 0x7f50C5776722630a0024fAE05fDe8b47571D7B39);
        (d[7], m[7]) = (8453, 0xeA87ae93Fa0019a82A727bfd3eBd1cFCa8f64f1D);
        (d[8], m[8]) = (42161, 0x979Ca5202784112f4738403dBec5D0F3B9daabB9);
        (d[9], m[9]) = (43114, 0xFf06aFcaABaDDd1fb08371f9ccA15D73D51FeBD6);
        bytes memory init = abi.encodePacked(type(UniWarpHub).creationCode, abi.encode(d, m, keccak256(collateralCode), keccak256(syntheticCode)));
        bytes32 salt = keccak256("unipad.warphub.v1");
        address predicted = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), DD, salt, keccak256(init))))));
        if (predicted.code.length == 0) {
            (bool ok,) = DD.call(abi.encodePacked(salt, init));
            require(ok, "hub");
        }
        return UniWarpHub(predicted);
    }

    function _order(uint32 outDomain, uint256 minOut) internal view returns (UniDoorArc.Order memory o) {
        o.version = 1;
        o.token = TOKEN;
        o.launcher = LAUNCHER;
        o.minOut = minOut;
        o.deadline = uint64(block.timestamp + 900);
        o.outDomain = outDomain;
        o.outRecipient = bytes32(uint256(uint160(buyer)));
        o.homeRouter = homeRouter;
        o.arcFallback = buyer;
        o.refundDomain = BASE_DOMAIN;
        o.refundRecipient = bytes32(uint256(uint160(buyer)));
        o.relayerFee = 30_000; // the client's DEFAULT_RELAYER_FEE
    }

    function _message(uint256 amount, bytes memory hook, address destCaller, address mintRecipient) internal returns (bytes memory) {
        bytes memory header = abi.encodePacked(
            uint32(1), BASE_DOMAIN, ARC_DOMAIN, keccak256(abi.encode("review-nonce", ++nonceSeed)),
            bytes32(uint256(uint160(TM))), bytes32(uint256(uint160(TM))), bytes32(uint256(uint160(destCaller))),
            uint32(2000), uint32(2000)
        );
        bytes memory body = abi.encodePacked(
            uint32(1), bytes32(uint256(uint160(BASE_USDC))), bytes32(uint256(uint160(mintRecipient))), amount,
            bytes32(uint256(uint160(buyer))), uint256(0), uint256(0), uint256(0), hook
        );
        return abi.encodePacked(header, body);
    }

    function _attest(bytes memory message) internal returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(attester, keccak256(message));
        return abi.encodePacked(r, s, v);
    }

    // ------------------------------------------------------------------------------------------------------------
    // F1: an order that DECODES but has arcFallback = 0 and an Arc refund with no Arc recipient reverts on every
    // call forever (deadline, retries, anyone). The comment calls it "retry-safe", but the order is attested and
    // immutable, so it can never succeed: the burned USDC is unmintable for good.
    function test_F1_decodedOrderWithoutFallback_revertsForever() public {
        UniDoorArc.Order memory o = _order(5042, 1);
        o.arcFallback = address(0);
        o.refundDomain = ARC_DOMAIN;
        o.refundRecipient = bytes32(0);
        bytes memory m = _message(100e6, abi.encode(o), address(door), address(door));
        bytes memory att = _attest(m);
        vm.warp(block.timestamp + 30 days); // long after the deadline: still no way out
        vm.prank(relayer);
        (bool ok,) = address(door).call(abi.encodeCall(UniDoorArc.buy, (m, att)));
        assertTrue(ok, "F1: attested 100 USDC can never be minted (every buy reverts 'no refund address')");
    }

    // F1b: same with a CCTP-rejected refund domain (no remote TokenMessenger) and arcFallback = 0.
    function test_F1b_badRefundDomainWithoutFallback_revertsForever() public {
        UniDoorArc.Order memory o = _order(5042, 1);
        o.arcFallback = address(0);
        o.refundDomain = 999;
        bytes memory m = _message(100e6, abi.encode(o), address(door), address(door));
        bytes memory att = _attest(m);
        vm.warp(block.timestamp + 30 days);
        vm.prank(relayer);
        (bool ok,) = address(door).call(abi.encodeCall(UniDoorArc.buy, (m, att)));
        assertTrue(ok, "F1b: refund to domain 999 fails, no fallback -> permanent revert");
    }

    // ------------------------------------------------------------------------------------------------------------
    // F2: a burn that mints to the door with destinationCaller = 0 is refused by buy(), but anyone can receive it
    // straight on the MessageTransmitter: the USDC lands in the door with no order run, and nothing ever moves it.
    function test_F2_destCallerZero_filledNotStranded() public {
        bytes memory m = _message(100e6, abi.encode(_order(5042, 1)), address(0), address(door));
        bytes memory att = _attest(m);
        // FIXED: the door now fills a no-caller burn itself (relayed first, it never strands). Residual, documented in
        // MULTICHAIN_PLAN.md: someone calling Circle's transmitter directly BEFORE any relayer still lands it in the
        // door unprocessed - the UniPad client always names the door as caller, so only hand-built burns are exposed.
        vm.prank(relayer);
        uint256 out = door.buy(m, att);
        assertGt(out, 0, "filled through the door");
        assertEq(IERC20(USDC).balanceOf(address(door)), 0, "nothing stranded");
    }

    // ------------------------------------------------------------------------------------------------------------
    // F3: the client prices minOut on (amount - Circle fee - relayer fee) and ignores the Hyperlane gas the door
    // takes out of the order for a cross-chain delivery. Even with a PERFECT quote (exact venue output for that
    // spend, price impact included) and the client's 3% slippage, small cross-chain buys always refund.
    function test_F3_crossChainGasNotInClientMinOut_fixed() public {
        uint256 amount = 2e6; // 2 USDC from Base, delivered on BNB Chain
        uint256 q = IQuote(homeRouter).quoteGasPayment(56);
        uint256 gasUsdc = (q + q / 10 + 1e12 - 1) / 1e12;
        console2.log("quoteGasPayment(56) wei", q);
        console2.log("door reserves (USDC 6dp)", gasUsdc);
        // FIXED client: doorSpend(amount, fastFeeBps = 0, DEFAULT_RELAYER_FEE, gasUsdc) takes the delivery gas off too
        uint256 clientSpend = amount - 30_000 - gasUsdc;
        address arcBuyer = address(0xA4C);
        deal(USDC, arcBuyer, clientSpend);
        uint256 snap = vm.snapshotState();
        vm.startPrank(arcBuyer);
        IERC20(USDC).approve(VENUE, type(uint256).max);
        (bool ok, bytes memory r) = VENUE.call(abi.encodeWithSignature("buy(address,uint256,uint256,address,uint256)", TOKEN, clientSpend, 1, arcBuyer, block.timestamp + 60));
        vm.stopPrank();
        require(ok, "quote");
        uint256 exactOut = abi.decode(r, (uint256));
        vm.revertToState(snap);
        uint256 minOut = exactOut * (10_000 - 300) / 10_000; // DEFAULT_DOOR_SLIPPAGE_BPS
        vm.deal(address(door), 1e18); // native USDC for the stub (see ArcUsdcStub)
        bytes memory m = _message(amount, abi.encode(_order(56, minOut)), address(door), address(door));
        bytes memory att = _attest(m);
        vm.prank(relayer);
        uint256 out = door.buy(m, att);
        assertGt(out, 0, "F3: price did not move at all, yet the buy refunded (gas not in the client's spend)");
    }

    // ------------------------------------------------------------------------------------------------------------
    // Probe (not a finding unless it fails): can a relayer pick a gas limit that makes the inner venue call /
    // transferRemote run out of gas while buy() itself completes (forced refund / forced fallback, fee kept)?
    function test_probe_relayerGasGriefArc() public {
        _sweep(5042);
    }

    function test_probe_relayerGasGriefBsc() public {
        _sweep(56);
    }

    function _sweep(uint32 outDomain) internal {
        vm.deal(address(door), 1e18);
        bytes memory m = _message(50e6, abi.encode(_order(outDomain, 1)), address(door), address(door));
        bytes memory att = _attest(m);
        uint256 griefs;
        uint256 firstOk;
        for (uint256 g = 150_000; g < 1_500_000; g += 5_000) {
            uint256 snap = vm.snapshotState();
            vm.recordLogs();
            vm.prank(relayer);
            try door.buy{gas: g}(m, att) returns (uint256 out) {
                if (firstOk == 0) firstOk = g;
                bool fellBack;
                Vm.Log[] memory logs = vm.getRecordedLogs();
                for (uint256 i; i < logs.length; ++i) if (logs[i].topics[0] == UniDoorArc.FellBack.selector) fellBack = true;
                if (out == 0 || fellBack) {
                    griefs++;
                    console2.log("grief at gas", g, out, fellBack);
                }
            } catch {}
            vm.revertToState(snap);
        }
        console2.log("first successful gas", firstOk);
        assertEq(griefs, 0, "relayer can force refund/fallback with a gas limit");
    }
}
