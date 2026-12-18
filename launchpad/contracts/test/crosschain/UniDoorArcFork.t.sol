// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, Vm} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {UniWarpHub} from "../../src/crosschain/UniWarpHub.sol";
import {UniDoorArc} from "../../src/crosschain/UniDoorArc.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

/// Stand-in for Arc USDC: the real one is the gas token and delegates to two native precompiles (0x1800...0000/0001,
/// a single 0xef byte on chain) that anvil cannot run - see test/ArcMainnetFork.t.sol. Same address, 6 dp, and the
/// two calls Circle's TokenMinter makes (mint to the recipient, burn its own balance), so CCTP runs unmodified.
contract ArcUsdcStub is ERC20 {
    constructor() ERC20("USDC", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 amount) external returns (bool) {
        _mint(to, amount);
        return true;
    }

    function burn(uint256 amount) external {
        _burn(msg.sender, amount);
    }
}

interface IMT {
    function attesterManager() external view returns (address);
    function enableAttester(address) external;
    function setSignatureThreshold(uint256) external;
    function usedNonces(bytes32) external view returns (uint256);
}

/// Arc mainnet fork: Circle's REAL MessageTransmitterV2 / TokenMessengerV2 / TokenMinter, the REAL UniPad v4 venue and
/// a live launch, the REAL Hyperlane mailbox. The only change to Circle's contracts is one extra attester (ours, via
/// the attester manager) and threshold 1, so the test can attest a CCTP message from Base like Circle would. Everything
/// after the signature check - nonce, sender authentication, minting to the door, the hook - is production code.
contract UniDoorArcForkTest is Test {
    address constant DD = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    address constant MT = 0x81D40F21F12A8F0E3252Bccb954D722d4c464B64;
    address constant TM = 0x28b5a0e9C621a5BadaA536219b3a228C8168cf5d;
    address constant USDC = 0x3600000000000000000000000000000000000000;
    address constant BASE_USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant LAUNCHER = 0x99c09120D75A822B5dCdf1341D2400Bc3EA5dB34;
    address constant LAUNCHER_B = 0x401761735b64B70E64424DC833615873B6ff4cCc;
    address constant LAUNCHER_AS = 0x39A8F2ca509596e60C10bE200c98a87E4484A52e;
    address constant TOKEN = 0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B; // a live UniPad Arc v4 launch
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
        vm.startPrank(IMT(MT).attesterManager());
        IMT(MT).enableAttester(attester.addr);
        IMT(MT).setSignatureThreshold(1);
        vm.stopPrank();
        vm.etch(USDC, address(new ArcUsdcStub()).code);

        // the token's multi-chain route on Arc (UniWarpHub, Arc + BNB Chain + Base)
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

        door = new UniDoorArc(MT, TM, USDC, address(hub), [LAUNCHER, LAUNCHER_B, LAUNCHER_AS]);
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

    function _order(uint32 outDomain, bytes32 outRecipient, uint256 minOut) internal view returns (UniDoorArc.Order memory o) {
        o.version = 1;
        o.token = TOKEN;
        o.launcher = LAUNCHER;
        o.minOut = minOut;
        o.deadline = uint64(block.timestamp + 600);
        o.outDomain = outDomain;
        o.outRecipient = outRecipient;
        o.homeRouter = homeRouter;
        o.arcFallback = buyer;
        o.refundDomain = BASE_DOMAIN;
        o.refundRecipient = bytes32(uint256(uint160(buyer)));
        o.relayerFee = 20_000; // 0.02 USDC
    }

    /// A CCTP V2 message from Base, as Circle's attesters would sign it after a depositForBurnWithHook there.
    function _message(uint256 amount, bytes memory hook, address destCaller, address mintRecipient) internal returns (bytes memory) {
        bytes memory header = abi.encodePacked(
            uint32(1), BASE_DOMAIN, ARC_DOMAIN, keccak256(abi.encode("nonce", ++nonceSeed)),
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

    function _relay(bytes memory message) internal returns (uint256) {
        bytes memory att = _attest(message);
        vm.prank(relayer);
        return door.buy(message, att);
    }

    /// Bought from Base, delivered on Arc: the one Arc pool moves, the buyer holds the token, the relayer is paid.
    function test_buyFromBase_deliverOnArc() public {
        bytes memory m = _message(50e6, abi.encode(_order(5042, bytes32(uint256(uint160(buyer))), 1)), address(door), address(door));
        uint256 out = _relay(m);
        assertGt(out, 0, "bought");
        assertEq(IERC20(TOKEN).balanceOf(buyer), out, "delivered on Arc");
        assertEq(IERC20(USDC).balanceOf(relayer), 20_000, "relayer paid the fee the buyer allowed");
        assertEq(IERC20(USDC).balanceOf(address(door)), 0, "door holds nothing");
        assertEq(IERC20(TOKEN).balanceOf(address(door)), 0);
        emit log_named_uint("tokens for 50 USDC from Base", out);
        // replay: Circle's nonce is spent
        bytes memory att = _attest(m);
        vm.expectRevert();
        door.buy(m, att);
    }

    /// Bought from Base, delivered on BNB Chain: locked in the token's route on Arc, Hyperlane message dispatched.
    function test_buyFromBase_deliverOnBsc() public {
        uint256 lockedBefore = IERC20(TOKEN).balanceOf(homeRouter);
        bytes memory m = _message(50e6, abi.encode(_order(56, bytes32(uint256(uint160(buyer))), 1)), address(door), address(door));
        vm.deal(address(door), 1e18); // stands in for "USDC is native on Arc" (stub limitation, see ArcUsdcStub)
        vm.recordLogs();
        uint256 out = _relay(m);
        assertGt(out, 0);
        assertEq(IERC20(TOKEN).balanceOf(homeRouter) - lockedBefore, out, "locked on Arc for the copy on BSC");
        assertEq(IERC20(TOKEN).balanceOf(buyer), 0);
        assertEq(IERC20(USDC).balanceOf(address(door)), 0, "the reserved gas USDC is sent on, never kept");
        bool delivered;
        Vm.Log[] memory logs = vm.getRecordedLogs();
        for (uint256 i; i < logs.length; ++i) if (logs[i].topics[0] == UniDoorArc.Delivered.selector) delivered = true;
        assertTrue(delivered, "Delivered event (Hyperlane message id)");
    }

    /// The price moved past the buyer's minimum: no trade, USDC burned back to the buyer on Base through CCTP.
    function test_priceGuard_refundsThroughCctp() public {
        bytes memory m = _message(50e6, abi.encode(_order(5042, bytes32(uint256(uint160(buyer))), type(uint128).max)), address(door), address(door));
        uint256 supplyBefore = IERC20(USDC).totalSupply();
        uint256 out = _relay(m);
        assertEq(out, 0);
        assertEq(IERC20(TOKEN).balanceOf(buyer), 0);
        assertEq(IERC20(USDC).balanceOf(address(door)), 0, "nothing stuck");
        // minted 50, relayer kept 0.02, 49.98 burned again toward Base
        assertEq(supplyBefore + 50e6 - IERC20(USDC).totalSupply(), 50e6 - 20_000, "refund burned to Base");
    }

    /// Expired before it reached Arc, refund chosen on Arc: the buyer gets the USDC on Arc.
    function test_expired_refundsOnArc() public {
        UniDoorArc.Order memory o = _order(5042, bytes32(uint256(uint160(buyer))), 1);
        o.deadline = uint64(block.timestamp - 1);
        o.refundDomain = ARC_DOMAIN;
        _relay(_message(10e6, abi.encode(o), address(door), address(door)));
        assertEq(IERC20(USDC).balanceOf(buyer), 10e6 - 20_000);
        assertEq(IERC20(TOKEN).balanceOf(buyer), 0);
    }

    /// A launcher that is not UniPad's (could name any venue): refused, refunded.
    function test_foreignLauncher_refunded() public {
        UniDoorArc.Order memory o = _order(5042, bytes32(uint256(uint160(buyer))), 1);
        o.launcher = address(0xDEAD);
        o.refundDomain = ARC_DOMAIN;
        _relay(_message(10e6, abi.encode(o), address(door), address(door)));
        assertEq(IERC20(USDC).balanceOf(buyer), 10e6 - 20_000);
    }

    /// A delivery route that is not a UniWarpHub router for this token: refused, refunded.
    function test_fakeRoute_refunded() public {
        UniDoorArc.Order memory o = _order(56, bytes32(uint256(uint160(buyer))), 1);
        o.homeRouter = address(0xBAD);
        o.refundDomain = ARC_DOMAIN;
        _relay(_message(10e6, abi.encode(o), address(door), address(door)));
        assertEq(IERC20(USDC).balanceOf(buyer), 10e6 - 20_000);
    }

    /// Garbage in the hook: the USDC goes back to the burner on the source chain, never stuck in the door.
    function test_unreadableOrder_refundsSender() public {
        uint256 supplyBefore = IERC20(USDC).totalSupply();
        _relay(_message(10e6, hex"deadbeef", address(door), address(door)));
        assertEq(IERC20(USDC).balanceOf(address(door)), 0);
        assertEq(IERC20(USDC).totalSupply(), supplyBefore, "minted and burned back to Base");
    }

    /// Only messages addressed to the door (destination caller AND mint recipient) are accepted.
    function test_rejectsMessagesNotForTheDoor() public {
        bytes memory hook = abi.encode(_order(5042, bytes32(uint256(uint160(buyer))), 1));
        bytes memory a = _message(10e6, hook, buyer, address(door)); // another caller named: refused
        bytes memory att = _attest(a);
        vm.expectRevert(abi.encodeWithSelector(UniDoorArc.BadMessage.selector, "caller"));
        door.buy(a, att);
        // no caller named (anyone may mint it): filled through the door rather than stranded in it
        bytes memory z = _message(10e6, hook, address(0), address(door));
        assert(door.buy(z, _attest(z)) > 0);
        bytes memory b = _message(10e6, hook, address(door), buyer);
        att = _attest(b);
        vm.expectRevert(abi.encodeWithSelector(UniDoorArc.BadMessage.selector, "recipient"));
        door.buy(b, att);
    }

    /// One pool: a buy relayed from "Base" and a buy on Arc move the same price.
    function test_onePrice_remoteBuyMovesTheArcPool() public {
        address venue = 0x5acC37E70b1eBbc567260470d3762960703323a5;
        address arcBuyer = address(0xA4C);
        deal(USDC, arcBuyer, 20e6);
        vm.startPrank(arcBuyer);
        IERC20(USDC).approve(venue, type(uint256).max);
        uint256 snap = vm.snapshotState();
        (bool ok, bytes memory r) = venue.call(abi.encodeWithSignature("buy(address,uint256,uint256,address,uint256)", TOKEN, 10e6, 1, arcBuyer, block.timestamp + 60));
        require(ok, "arc buy");
        uint256 outFresh = abi.decode(r, (uint256));
        vm.revertToState(snap);
        vm.stopPrank();
        _relay(_message(500e6, abi.encode(_order(5042, bytes32(uint256(uint160(buyer))), 1)), address(door), address(door)));
        vm.prank(arcBuyer);
        (ok, r) = venue.call(abi.encodeWithSignature("buy(address,uint256,uint256,address,uint256)", TOKEN, 10e6, 1, arcBuyer, block.timestamp + 60));
        require(ok, "arc buy after");
        assertLt(abi.decode(r, (uint256)), outFresh, "the remote buy raised the price on Arc: one pool");
    }
}
