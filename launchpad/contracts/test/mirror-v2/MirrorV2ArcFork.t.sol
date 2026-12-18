// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Client} from "../../src/mirror/ccip/Client.sol";
import {MirrorHubEvm} from "../../src/mirror/MirrorHubEvm.sol";
import {MirrorHubEvmV2} from "../../src/mirror/v2/MirrorHubEvmV2.sol";
import {MirrorTokenV2, MirrorTokenV2Deployer} from "../../src/mirror/v2/MirrorTokenV2.sol";
import {MirrorToken} from "../../src/mirror/MirrorToken.sol";
import {MirrorQuorum} from "../../src/mirror/MirrorQuorum.sol";
import {RateLimit} from "../../src/mirror/RateLimit.sol";

interface IOracle {
    function configure(address[] calldata tokens, uint32 heartbeat) external;
    function confirmPrices(address[] calldata tokens, uint128[] calldata prices, uint64[] calldata times) external;
    function deployFeed(address token, string calldata description) external returns (address);
}

interface ILauncher {
    function setQuote(address quote, address oracle, uint32 maxAge, bool enabled) external;
    function openQuoteAmount(address quote, uint256 usd6) external view returns (uint256);
}

interface IDesk {
    function setHub(address hub, bool enabled) external;
    function setOpen(address[] calldata tokens, bool o) external;
    function setTokenLimit(address[] calldata tokens, uint128 capacity, uint96 ratePerSec) external;
}

interface IKeeper {
    function setMarket(address token, uint24 fee, int24 tickSpacing) external;
    function initializePool(address token) external returns (int24);
}

/// Arc MAINNET fork: hub v6 + 27 MirrorTokenV2 against the live hub v5, CCIP router, oracle, pair launcher, desk
/// and keeper, and the owner's real 2.376 UniNVDA. The live router/USDC use post-berlin opcodes, so the test switches
/// its own EXECUTION to cancun (`vm.setEvmVersion`); compilation stays on the default profile:
///   forge test --match-path 'test/mirror-v2/MirrorV2ArcFork.t.sol'
/// ARC_RPC_URL overrides the default RPC.
contract MirrorV2ArcForkTest is Test {
    address constant V5 = 0xD38be193906Dc4e4996858915a5fb75EA21Bae50;
    address constant OWNER = 0xa6274c9b22C127143B201294EDdc51C344444444;
    address constant GUARD = 0x9b5353970960A6092A5654CAb52502E30a1a1F80;
    address constant ROUTER = 0xB79791184973589c38e114D43Eb8E4588C283A18;
    address constant RELAY_V1 = 0xcb365c397DdC13062866dCCCfFdaaa48bd6519f6;
    address constant TSLA1 = 0x19927097ae160a8689604d847f8316fA5778Cd5D;
    address constant NVDA1 = 0x44ef034b62BBeC05A0f605CE16ED654439dDd42d;
    address constant ORACLE = 0x210c4c14a01EEa909e000AB1990473663Cac3d45;
    address constant LAUNCHER = 0x58d8Bc87215010AB1693C3e96506f133F44190E9;
    address constant DESK = 0x45Af6B7635c56c345aFb4862Ac510F327649e445;
    address constant KEEPER = 0x2aaDc1F9345163Fd1AF46A674B6a115E7022EcFA;

    MirrorHubEvm v5 = MirrorHubEvm(payable(V5));
    MirrorHubEvmV2 hub;
    MirrorQuorum quorum;
    address relayV2 = makeAddr("relayV2 (new Base relay)");
    uint256 k1 = 0xA11CE;
    uint256 k2 = 0xB0B;
    address alice = makeAddr("alice");
    uint256 bobKey = 0xB0B0B;
    address bob;
    address tsla2;
    address nvda2;
    uint64 sel;
    uint256 gasDeploy;
    uint256 gasList;
    uint256 gasBatchMax;
    uint256 gasLegacy;

    function _g(uint256 g0) internal view returns (uint256) {
        return g0 - gasleft();
    }

    function setUp() public {
        // pinned so forge caches every RPC read (ARC_FORK_BLOCK overrides; 0 = latest)
        uint256 blk = vm.envOr("ARC_FORK_BLOCK", uint256(29_187_000));
        string memory rpc = vm.envOr("ARC_RPC_URL", string("https://rpc.blockdaemon.mainnet.arc.io"));
        if (blk == 0) vm.createSelectFork(rpc);
        else vm.createSelectFork(rpc, blk);
        vm.setEvmVersion("cancun");
        bob = vm.addr(bobKey);
        sel = v5.remoteSelector();

        uint256 g0 = gasleft();
        MirrorTokenV2Deployer dep = new MirrorTokenV2Deployer();
        hub = new MirrorHubEvmV2(ROUTER, sel, OWNER, GUARD, V5, address(dep));
        gasDeploy = _g(g0);

        // list every live v1 stock again, same name/symbol/decimals/underlying (one owner tx)
        uint256 n = v5.mirrorCount();
        MirrorHubEvmV2.Listing[] memory ls = new MirrorHubEvmV2.Listing[](n);
        for (uint256 i; i < n; i++) {
            MirrorToken t = MirrorToken(v5.mirrors(i));
            (uint128 cap,, uint96 rate,,,,,) = v5.mintLimit(address(t));
            ls[i] = MirrorHubEvmV2.Listing(t.name(), t.symbol(), t.decimals(), address(uint160(uint256(t.underlying()))), cap, rate, v5.minRedeem(address(t)));
        }
        vm.startPrank(OWNER);
        // in batches of 9, as the /owner step sends them: Arc caps a transaction at 2^24 gas
        address[] memory toks = new address[](n);
        for (uint256 b; b < n; b += 9) {
            uint256 m = n - b < 9 ? n - b : 9;
            MirrorHubEvmV2.Listing[] memory part = new MirrorHubEvmV2.Listing[](m);
            for (uint256 j; j < m; j++) part[j] = ls[b + j];
            g0 = gasleft();
            address[] memory got = hub.listStocks(part);
            uint256 used = _g(g0);
            gasList += used;
            if (used > gasBatchMax) gasBatchMax = used;
            for (uint256 j; j < m; j++) toks[b + j] = got[j];
        }
        tsla2 = toks[0];
        nvda2 = toks[1];
        assertEq(tsla2 != address(0) && MirrorTokenV2(tsla2).underlying() == MirrorToken(TSLA1).underlying(), true);
        assertEq(MirrorTokenV2(nvda2).underlying(), MirrorToken(NVDA1).underlying());
        hub.wireRelay(relayV2);
        address[] memory signers = new address[](2);
        signers[0] = vm.addr(k1);
        signers[1] = vm.addr(k2);
        quorum = new MirrorQuorum(OWNER, GUARD, signers, 2);
        hub.setFastSigner(address(quorum));
        hub.setFastCap(tsla2, 125e18);
        hub.setFastFee(40, OWNER);
        // setLegacyBatch for all 27 (one tx)
        address[] memory v1s = new address[](n);
        for (uint256 i; i < n; i++) v1s[i] = v5.mirrors(i);
        g0 = gasleft();
        hub.setLegacyBatch(toks, v1s);
        gasLegacy = _g(g0);
        vm.stopPrank();
        vm.deal(alice, 100 ether);
        vm.deal(bob, 100 ether);
    }

    function _msg(address src, uint64 srcSel, bytes memory data, bytes32 id) internal pure returns (Client.Any2EVMMessage memory m) {
        m.messageId = id;
        m.sourceChainSelector = srcSel;
        m.sender = abi.encode(src);
        m.data = data;
        m.destTokenAmounts = new Client.EVMTokenAmount[](0);
    }

    function _ccipMint(address h, address src, address token, address to, uint256 amt, uint64 depId) internal {
        bytes32 under = MirrorTokenV2(token).underlying();
        vm.prank(ROUTER);
        MirrorHubEvmV2(h).ccipReceive(_msg(src, sel, abi.encode(uint8(1), under, to, amt, depId), keccak256(abi.encode(depId))));
    }

    function _sig2(bytes32 d) internal view returns (bytes memory) {
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(k1, d);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(k2, d);
        bytes memory a = abi.encodePacked(r1, s1, v1);
        bytes memory b = abi.encodePacked(r2, s2, v2);
        return vm.addr(k1) < vm.addr(k2) ? bytes.concat(a, b) : bytes.concat(b, a);
    }

    function test_report_gas() public view {
        console.log("deploy deployer+hub gas", gasDeploy);
        console.log("listStocks(27) gas, 3 tx", gasList);
        console.log("largest listStocks(9) batch gas", gasBatchMax);
        console.log("setLegacyBatch(27) gas", gasLegacy);
        assertLt(gasBatchMax, 16_777_216, "each batch fits Arc's per-tx gas cap");
    }

    function test_mint_paths_transfer_burn() public {
        // 1. CCIP-proven deposit mints v2 (only from the new relay)
        _ccipMint(address(hub), relayV2, tsla2, alice, 1e18, 1);
        assertEq(IERC20(tsla2).balanceOf(alice), 1e18);
        console.log("CCIP MINT v2 -> alice", IERC20(tsla2).balanceOf(alice));
        // the OLD relay can't mint v2
        bytes32 under = MirrorTokenV2(tsla2).underlying();
        vm.prank(ROUTER);
        vm.expectRevert();
        hub.ccipReceive(_msg(RELAY_V1, sel, abi.encode(uint8(1), under, alice, 1e18, uint64(2)), bytes32(uint256(2))));
        // nobody but the hub mints
        vm.prank(OWNER);
        vm.expectRevert(MirrorTokenV2.OnlyHub.selector);
        MirrorTokenV2(tsla2).mint(OWNER, 1);

        // 2. quorum fast mint (2-of-2), then CCIP confirms without minting again
        uint64 dl = uint64(block.timestamp + 600);
        bytes memory sig = _sig2(hub.fastDigest(tsla2, alice, 2e18, 7, dl));
        vm.prank(alice);
        hub.fastMint(tsla2, alice, 2e18, 7, dl, sig);
        assertEq(hub.fastOutstanding(tsla2), 2e18);
        _ccipMint(address(hub), relayV2, tsla2, alice, 2e18, 7);
        assertEq(hub.fastOutstanding(tsla2), 0);
        assertEq(IERC20(tsla2).totalSupply(), 3e18);
        console.log("fast mint + CCIP confirm: supply", IERC20(tsla2).totalSupply());

        // 3. transfer: no hook, works even while the stock is paused at the hub
        vm.prank(GUARD);
        hub.setPaused(tsla2, true);
        vm.prank(alice);
        IERC20(tsla2).transfer(bob, 1e18);
        assertEq(IERC20(tsla2).balanceOf(bob), 1e18);
        console.log("transfer while hub-paused ok, bob", IERC20(tsla2).balanceOf(bob));
        vm.warp(block.timestamp + 3 days + 1); // the pause lapses by itself
        assertFalse(hub.stockPaused(tsla2));

        // 4. burn: own balance only, or with allowance; the hub has NO way to burn without approval
        vm.prank(bob);
        MirrorTokenV2(tsla2).burn(1e17);
        assertEq(IERC20(tsla2).balanceOf(bob), 9e17);
        vm.prank(address(hub));
        vm.expectRevert();
        MirrorTokenV2(tsla2).burnFrom(bob, 1);
        (bool ok,) = tsla2.call(abi.encodeWithSignature("burn(address,uint256)", bob, 1));
        assertFalse(ok, "no burn(address,uint256)");
        (ok,) = tsla2.call(abi.encodeWithSignature("transfersAllowed(address,address,address)", tsla2, bob, bob));
        assertFalse(ok);
        // redeem without allowance fails; with a permit it burns and sends a real CCIP message
        bytes32 dest = bytes32(uint256(uint160(bob)));
        uint256 fee = hub.quoteRedeem(tsla2, 5e17, dest);
        vm.prank(bob);
        vm.expectRevert();
        hub.redeem{value: fee}(tsla2, 5e17, bob);
        bytes32 ph = keccak256(
            abi.encodePacked(
                "\x19\x01",
                MirrorTokenV2(tsla2).DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                        bob,
                        address(hub),
                        5e17,
                        MirrorTokenV2(tsla2).nonces(bob),
                        block.timestamp + 100
                    )
                )
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(bobKey, ph);
        uint256 s0 = IERC20(tsla2).totalSupply();
        vm.prank(bob);
        hub.redeemWithPermit{value: fee}(tsla2, 5e17, bob, block.timestamp + 100, v, r, s);
        assertEq(IERC20(tsla2).totalSupply(), s0 - 5e17);
        console.log("redeemWithPermit burned 0.5, CCIP fee wei", fee);
    }

    function test_v1_to_v2_swap_and_cutover() public {
        // a v1 UniTSLA arrives the v1 way (CCIP MINT on hub v5 through the v1 relay)
        _ccipMint(V5, RELAY_V1, TSLA1, alice, 3e18, 9_999_000_001);
        assertEq(IERC20(TSLA1).balanceOf(alice), 3e18);

        // 1:1 convert
        vm.startPrank(alice);
        IERC20(TSLA1).approve(address(hub), 3e18);
        hub.convert(tsla2, 3e18);
        vm.stopPrank();
        assertEq(IERC20(tsla2).balanceOf(alice), 3e18);
        assertEq(IERC20(TSLA1).balanceOf(address(hub)), 3e18);
        assertEq(hub.legacyBacked(tsla2), 3e18);
        assertEq(hub.redeemable(tsla2), 0, "converted supply is not new-lane redeemable");
        console.log("convert v1->v2 1:1", IERC20(tsla2).balanceOf(alice));

        // unconvert 1 back to v1
        vm.startPrank(alice);
        IERC20(tsla2).approve(address(hub), type(uint256).max);
        hub.unconvert(tsla2, 1e18);
        assertEq(IERC20(TSLA1).balanceOf(alice), 1e18);
        // redeem converted v2 straight to the real stock on Robinhood through hub v5
        uint256 fee = hub.quoteRedeemLegacy(tsla2, 1e18, alice);
        uint256 v1s = IERC20(TSLA1).totalSupply();
        hub.redeemLegacy{value: fee + 1 ether}(tsla2, 1e18, alice);
        vm.stopPrank();
        assertEq(IERC20(TSLA1).totalSupply(), v1s - 1e18);
        assertEq(hub.legacyBacked(tsla2), 1e18);
        assertEq(IERC20(tsla2).balanceOf(alice), 1e18);
        console.log("redeemLegacy burned v1 via hub v5, fee", fee);

        // the real holder: the owner's UniNVDA converts 1:1 (2.376 at block 29,179,000; 0 at 29,187,000 after the owner
        // traded it, so then it arrives the v1 way first)
        uint256 ob = IERC20(NVDA1).balanceOf(OWNER);
        if (ob == 0) {
            _ccipMint(V5, RELAY_V1, NVDA1, OWNER, 2e18, 9_999_000_005);
            ob = IERC20(NVDA1).balanceOf(OWNER);
        }
        vm.startPrank(OWNER);
        IERC20(NVDA1).approve(address(hub), ob);
        hub.convert(nvda2, ob);
        vm.stopPrank();
        assertEq(IERC20(nvda2).balanceOf(OWNER), ob);
        console.log("owner UniNVDA v1->v2", ob);

        // CUTOVER on hub v5: fast mint off + mint bucket to zero (owner or guardian; instant)
        vm.startPrank(OWNER);
        uint256 g0 = gasleft();
        v5.setFastSigner(address(0));
        v5.tightenMintLimit(TSLA1, 0, 0);
        console.log("cutover gas (setFastSigner(0) + 1 tightenMintLimit)", g0 - gasleft());
        vm.stopPrank();
        // v1 can no longer be minted: CCIP MINT reverts (RateLimited), fast mint reverts (FastOff)
        vm.expectRevert(abi.encodeWithSelector(RateLimit.RateLimited.selector, 0));
        this.extCcipMint(V5, RELAY_V1, TSLA1, alice, 1e18, 9_999_000_002);
        vm.prank(alice);
        vm.expectRevert(bytes4(keccak256("FastOff()")));
        v5.fastMint(TSLA1, alice, 1e18, 9_999_000_003, uint64(block.timestamp + 60), "");
        // loosening back needs owner + 2 days in public (guardian can veto)
        vm.prank(OWNER);
        v5.setMintLimit(TSLA1, 1e21, 1e17);
        vm.expectRevert();
        this.extCcipMint(V5, RELAY_V1, TSLA1, alice, 1e18, 9_999_000_004);
        // already-minted v1 still converts after cutover
        vm.startPrank(alice);
        IERC20(TSLA1).approve(address(hub), 1e18);
        hub.convert(tsla2, 1e18);
        vm.stopPrank();
        assertEq(IERC20(tsla2).balanceOf(alice), 2e18);
        console.log("post-cutover convert ok");
    }

    function extCcipMint(address h, address src, address token, address to, uint256 amt, uint64 depId) external {
        _ccipMint(h, src, token, to, amt, depId);
    }

    /// Owner wiring of the live periphery to v2 (gas + proof the live contracts accept a v2 token).
    function test_owner_wiring() public {
        uint256 n = v5.mirrorCount();
        address[] memory v2s = new address[](n);
        uint128[] memory px = new uint128[](n);
        uint64[] memory ts = new uint64[](n);
        for (uint256 i; i < n; i++) {
            v2s[i] = MirrorHubEvmV2(hub).mirrors(i);
            (uint128 p,,,,,,,) = IOracleFeeds(ORACLE).feeds(v5.mirrors(i));
            px[i] = p == 0 ? 1e10 : p;
            ts[i] = uint64(block.timestamp);
        }
        vm.startPrank(OWNER);
        uint256 g = gasleft();
        IOracle(ORACLE).configure(v2s, 3600);
        console.log("oracle.configure(27)", g - gasleft());
        g = gasleft();
        IOracle(ORACLE).confirmPrices(v2s, px, ts);
        console.log("oracle.confirmPrices(27) (guardian=owner)", g - gasleft());
        g = gasleft();
        IOracle(ORACLE).deployFeed(tsla2, "UniTSLA v2 / USD");
        console.log("oracle.deployFeed(1)", g - gasleft());
        g = gasleft();
        ILauncher(LAUNCHER).setQuote(tsla2, ORACLE, 3600, true);
        ILauncher(LAUNCHER).setQuote(TSLA1, ORACLE, 3600, false);
        console.log("launcher setQuote v2 on + v1 off", g - gasleft());
        console.log("launcher: $1000 in UniTSLA v2 raw", ILauncher(LAUNCHER).openQuoteAmount(tsla2, 1000e6));
        g = gasleft();
        IDesk(DESK).setHub(address(hub), true);
        IDesk(DESK).setOpen(v2s, true);
        IDesk(DESK).setTokenLimit(v2s, 50_000e6, 1e6);
        console.log("desk setHub+setOpen(27)+setTokenLimit(27)", g - gasleft());
        g = gasleft();
        IKeeper(KEEPER).setMarket(tsla2, 500, 10);
        IKeeper(KEEPER).initializePool(tsla2);
        console.log("keeper setMarket+initializePool (1 stock)", g - gasleft());
        vm.stopPrank();
    }
}

interface IOracleFeeds {
    function feeds(address) external view returns (uint128, uint64, uint64, uint128, uint64, uint32, bool, uint128);
}
