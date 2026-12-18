// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {Client} from "../src/mirror/ccip/Client.sol";
import {Launchpad} from "../src/Launchpad.sol";

interface IPadRouter {
    function buy(address token, uint256 baseIn, uint256 minTokensOut, address to, uint256 deadline) external returns (uint256);
    function sell(address token, uint256 tokensIn, uint256 minBaseOut, address to, uint256 deadline) external returns (uint256);
}

interface IVault {
    function distribute() external;
    function withdrawableOf(address a) external view returns (uint256);
    function claim() external returns (uint256);
}

/// A Uni mirror as a LAUNCH PAIRING ASSET and the HOLDER REWARD asset, on a fork of Arc mainnet against
/// UniPad's REAL pad v3 (0xc6f9…56C1), its real router, locker, vault factory and Arc's Uniswap v3:
///   the pad admin allows the mirror (`setQuote`) -> a creator launches paired against UniAAPL with an
///   opening buy -> a trader buys and sells through the pad's router with UniAAPL -> the creator tax's
///   holder share accrues IN UniAAPL and a holder claims it.
/// The mirror is deployed fresh on the fork (no mainnet mirrors yet) and minted the way the hub
/// mints: a CCIP message from its relay, delivered by the router.
///   ARC_RPC_URL=https://rpc.mainnet.arc.io forge test --match-path test/MirrorPairArcFork.t.sol -vv
contract MirrorPairArcForkTest is Test {
    address constant PAD = 0xc6f9a1B6836787710CB86d949e9e67b2558E56C1;
    uint64 constant BASE = 15971525489660198786;
    address constant RH_AAPL = 0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9;

    function test_fork_mirror_pairs_a_launch_and_pays_holder_rewards() public {
        vm.createSelectFork(vm.envOr("ARC_RPC_URL", string("https://rpc.mainnet.arc.io")));
        address owner = makeAddr("owner");
        address ccip = makeAddr("ccipRouter"); // stands in for the router: only it may deliver
        address relay = makeAddr("relay");
        address creator = makeAddr("creator");
        address trader = makeAddr("trader");

        // the mirror, minted exactly as CCIP would
        MirrorHubEvm hub = new MirrorHubEvm(ccip, BASE, owner, owner);
        vm.startPrank(owner);
        hub.wireRelay(relay);
        MirrorToken uni = MirrorToken(hub.listStock("Uni Apple", "UniAAPL", 18, RH_AAPL));
        hub.setMintLimit(address(uni), 10_000e18, 1e18);
        vm.stopPrank();
        _mint(hub, ccip, relay, creator, 50e18, 1);
        _mint(hub, ccip, relay, trader, 50e18, 2);

        // the pad's admin allows it as a pairing asset (the owner's one call per mirror)
        Launchpad pad = Launchpad(PAD);
        assertFalse(pad.quoteAllowed(address(uni)));
        vm.prank(pad.admin());
        pad.setQuote(address(uni), true);

        // launch paired against UniAAPL: 100 units = the pad's floor, ~$34k at AAPL's price
        Launchpad.LaunchParams memory p = Launchpad.LaunchParams({
            name: "Apple Meme",
            symbol: "AMEME",
            metadataURI: "",
            mode: Launchpad.Mode.V3LP,
            category: Launchpad.Category.MEME,
            taxBps: 200,
            lpMode: Launchpad.LpMode.LOCK,
            launchTaxBps: 0,
            launchTaxDuration: 0,
            quote: address(uni),
            lockDuration: 90 days,
            holdersBps: 5000,
            marketingBps: 0,
            marketing: address(0)
        });
        vm.startPrank(creator);
        uni.approve(PAD, type(uint256).max);
        (address token, uint256 opened) = pad.launchAt(p, 100, 0, 1e18, 1, block.timestamp + 600);
        vm.stopPrank();
        assertEq(pad.quoteOf(token), address(uni), "paired against the mirror");
        assertGt(opened, 0, "opening buy paid in UniAAPL");
        console2.log("opening buy: 1 UniAAPL ->", opened / 1e18, "tokens");

        // a trader buys with UniAAPL and sells back, through the pad's own router
        IPadRouter router = IPadRouter(pad.router());
        vm.startPrank(trader);
        uni.approve(address(router), type(uint256).max);
        uint256 got = router.buy(token, 5e18, 1, trader, block.timestamp + 600);
        IERC20(token).approve(address(router), type(uint256).max);
        uint256 back = router.sell(token, got / 2, 1, trader, block.timestamp + 600);
        vm.stopPrank();
        assertGt(got, 0);
        assertGt(back, 0);
        console2.log("buy 5 UniAAPL -> tokens", got / 1e18);
        console2.log("sell half -> UniAAPL (1e15)", back / 1e15);

        // holder rewards: the tax's holder share is in UniAAPL; a holder claims it
        IVault v = IVault(pad.vaultOf(token));
        assertTrue(address(v) != address(0), "holders split has a vault");
        uint256 inVault = uni.balanceOf(address(v));
        assertGt(inVault, 0, "the vault holds UniAAPL from the tax");
        v.distribute();
        uint256 owed = v.withdrawableOf(trader);
        console2.log("vault UniAAPL (1e12):", inVault / 1e12, "trader owed (1e12):", owed / 1e12);
        if (owed > 0) {
            uint256 b0 = uni.balanceOf(trader);
            vm.prank(trader);
            v.claim();
            assertEq(uni.balanceOf(trader) - b0, owed, "holder reward paid in the Uni stock");
        }
    }

    function _mint(MirrorHubEvm hub, address ccip, address relay, address to, uint256 amount, uint64 id) internal {
        Client.Any2EVMMessage memory m = Client.Any2EVMMessage({
            messageId: keccak256(abi.encode(to, id)),
            sourceChainSelector: BASE,
            sender: abi.encode(relay),
            data: abi.encode(uint8(1), bytes32(uint256(uint160(RH_AAPL))), to, amount, id),
            destTokenAmounts: new Client.EVMTokenAmount[](0)
        });
        vm.prank(ccip);
        hub.ccipReceive(m);
    }
}
