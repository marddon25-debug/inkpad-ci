// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Client} from "../../src/mirror/ccip/Client.sol";
import {IAny2EVMMessageReceiver} from "../../src/mirror/ccip/IAny2EVMMessageReceiver.sol";
import {MirrorVaultEvm} from "../../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../../src/mirror/MirrorToken.sol";
import {MirrorQuorum} from "../../src/mirror/MirrorQuorum.sol";
import {RateLimit} from "../../src/mirror/RateLimit.sol";
import {MirrorHubBaseV2} from "../../src/mirror/v2/MirrorHubBaseV2.sol";
import {MirrorHubEvmV2} from "../../src/mirror/v2/MirrorHubEvmV2.sol";
import {MirrorTokenV2, MirrorTokenV2Deployer} from "../../src/mirror/v2/MirrorTokenV2.sol";

/// One per chain: a flat native fee, a log of sent messages, and delivery as the real router would.
contract V2Router {
    uint256 public fee = 0.001 ether;
    struct Sent {
        uint64 dest;
        address sender;
        bytes receiver;
        bytes data;
    }
    Sent[] public sent;

    function getFee(uint64, Client.EVM2AnyMessage memory) external view returns (uint256) {
        return fee;
    }

    function ccipSend(uint64 dest, Client.EVM2AnyMessage calldata m) external payable returns (bytes32) {
        require(msg.value == fee, "fee");
        sent.push(Sent(dest, msg.sender, m.receiver, m.data));
        return keccak256(abi.encode(sent.length, dest));
    }

    function last() external view returns (Sent memory) {
        return sent[sent.length - 1];
    }

    function deliver(address receiver, uint64 source, address sender, bytes memory data) external {
        IAny2EVMMessageReceiver(receiver).ccipReceive(
            Client.Any2EVMMessage(keccak256(data), source, abi.encode(sender), data, new Client.EVMTokenAmount[](0))
        );
    }
}

contract V2Stock is ERC20 {
    uint256 public uiMultiplier = 1e18;

    constructor() ERC20("NVIDIA", "NVDA") {}

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }
}

/// Hub v6 + MirrorTokenV2 on the full Robinhood -> Base -> Arc lane (vault/relay/routers are the unchanged v1
/// sources, redeployed and wired to hub v6), plus the 1:1 v1 -> v2 swap against a real v1 hub (MirrorHubEvm).
contract MirrorV2Test is Test {
    uint64 constant RH = 6180753054346818345;
    uint64 constant BASE = 15971525489660198786;
    uint64 constant ARC = 6370580034781731079;

    V2Router rhRouter;
    V2Router baseRouter;
    V2Router arcRouter;
    // v2 lane
    MirrorVaultEvm vault;
    MirrorRelay relay;
    MirrorHubEvmV2 hub;
    MirrorTokenV2 uni;
    // v1 lane (legacy)
    MirrorVaultEvm vault1;
    MirrorRelay relay1;
    MirrorHubEvm hub1;
    MirrorToken uni1;

    V2Stock nvda;
    MirrorQuorum quorum;
    uint256 k1 = 0xA11CE;
    uint256 k2 = 0xB0B;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address sellRouter = makeAddr("sellRouter");
    uint256 aliceKey = 0xA1;
    address alice;
    address bob = makeAddr("bob");

    function setUp() public {
        alice = vm.addr(aliceKey);
        rhRouter = new V2Router();
        baseRouter = new V2Router();
        arcRouter = new V2Router();
        nvda = new V2Stock();

        vault = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        vault1 = new MirrorVaultEvm(address(rhRouter), BASE, owner);
        relay1 = new MirrorRelay(address(baseRouter), RH, ARC, owner);
        hub1 = new MirrorHubEvm(address(arcRouter), BASE, owner, guardian);
        MirrorTokenV2Deployer dep = new MirrorTokenV2Deployer();
        hub = new MirrorHubEvmV2(address(arcRouter), BASE, owner, guardian, address(hub1), address(dep));

        address[] memory signers = new address[](2);
        signers[0] = vm.addr(k1);
        signers[1] = vm.addr(k2);
        quorum = new MirrorQuorum(owner, guardian, signers, 2);

        vm.startPrank(owner);
        // v1 lane
        vault1.wireRelay(address(relay1));
        relay1.wire(address(vault1), address(hub1));
        hub1.wireRelay(address(relay1));
        vault1.listToken(address(nvda), 0);
        uni1 = MirrorToken(hub1.listStock("Uni NVIDIA", "UniNVDA", 18, address(nvda)));
        hub1.setMintLimit(address(uni1), 1_000e18, 1e18);
        hub1.setFastSigner(address(quorum));
        hub1.setFastCap(address(uni1), 10e18);
        // v2 lane, in the /owner step order
        MirrorHubEvmV2.Listing[] memory ls = new MirrorHubEvmV2.Listing[](1);
        ls[0] = MirrorHubEvmV2.Listing("Uni NVIDIA", "UniNVDA", 18, address(nvda), 1_000e18, 1e18, 0);
        uni = MirrorTokenV2(hub.listStocks(ls)[0]);
        address[] memory v2s = new address[](1);
        address[] memory v1s = new address[](1);
        v2s[0] = address(uni);
        v1s[0] = address(uni1);
        hub.setLegacyBatch(v2s, v1s);
        hub.setFastSigner(address(quorum));
        hub.setFastCap(address(uni), 10e18);
        relay.wire(address(vault), address(hub));
        vault.wireRelay(address(relay));
        hub.wireRelay(address(relay));
        hub.setSellRouter(sellRouter);
        vault.listToken(address(nvda), 0);
        vault.setReleaseLimit(address(nvda), 1_000e18, 1e18);
        vault1.setReleaseLimit(address(nvda), 1_000e18, 1e18);
        vm.stopPrank();

        vm.deal(address(relay), 1 ether);
        vm.deal(address(relay1), 1 ether);
        nvda.mint(alice, 100e18);
        vm.deal(alice, 1 ether);
        vm.deal(bob, 1 ether);
    }

    // ---------------------------------------------------------------- helpers

    function _deposit(MirrorVaultEvm v, uint256 amount, address to) internal returns (uint64 id) {
        id = v.deposits();
        vm.startPrank(alice);
        nvda.approve(address(v), amount);
        v.deposit{value: rhRouter.fee()}(address(nvda), amount, to);
        vm.stopPrank();
    }

    /// Carry the last Robinhood message to Arc through `r`, as CCIP would.
    function _carryToArc(MirrorRelay r, MirrorVaultEvm v, address h) internal {
        V2Router.Sent memory a = rhRouter.last();
        baseRouter.deliver(address(r), RH, address(v), a.data);
        V2Router.Sent memory b = baseRouter.last();
        assertEq(abi.decode(b.receiver, (address)), h);
        arcRouter.deliver(h, BASE, address(r), b.data);
    }

    /// Carry the last Arc release to Robinhood.
    function _carryToRh(MirrorRelay r, MirrorVaultEvm v, address h) internal {
        V2Router.Sent memory a = arcRouter.last();
        baseRouter.deliver(address(r), ARC, h, a.data);
        V2Router.Sent memory b = baseRouter.last();
        rhRouter.deliver(address(v), BASE, address(r), b.data);
    }

    function _sig2(bytes32 d) internal view returns (bytes memory) {
        (uint8 v1, bytes32 r1, bytes32 s1) = vm.sign(k1, d);
        (uint8 v2, bytes32 r2, bytes32 s2) = vm.sign(k2, d);
        bytes memory a = abi.encodePacked(r1, s1, v1);
        bytes memory b = abi.encodePacked(r2, s2, v2);
        return vm.addr(k1) < vm.addr(k2) ? bytes.concat(a, b) : bytes.concat(b, a);
    }

    function _permit(address token, uint256 key, address spender, uint256 value, uint256 deadline)
        internal
        view
        returns (uint8 v, bytes32 r, bytes32 s)
    {
        address holder = vm.addr(key);
        bytes32 h = keccak256(
            abi.encodePacked(
                "\x19\x01",
                MirrorTokenV2(token).DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                        holder,
                        spender,
                        value,
                        MirrorTokenV2(token).nonces(holder),
                        deadline
                    )
                )
            )
        );
        (v, r, s) = vm.sign(key, h);
    }

    // ---------------------------------------------------------------- token surface

    function test_token_is_plain() public {
        assertEq(uni.hub(), address(hub));
        assertEq(uni.decimals(), 18);
        assertEq(uni.underlying(), bytes32(uint256(uint160(address(nvda)))));
        (bool ok,) = address(uni).call(abi.encodeWithSignature("burn(address,uint256)", alice, 1));
        assertFalse(ok, "no privileged burn selector");
        (ok,) = address(uni).call(abi.encodeWithSignature("transfersAllowed(address,address,address)", address(uni), alice, bob));
        assertFalse(ok, "no transfer gate");
        (ok,) = address(uni).call(abi.encodeWithSignature("owner()"));
        assertFalse(ok, "no owner");
        // nobody but the hub mints, the owner included
        vm.prank(owner);
        vm.expectRevert(MirrorTokenV2.OnlyHub.selector);
        uni.mint(owner, 1);
        // the hub has no setFrozen/transfersAllowed
        (ok,) = address(hub).call(abi.encodeWithSignature("setFrozen(address,bool)", alice, true));
        assertFalse(ok);
    }

    // ---------------------------------------------------------------- mint

    function test_ccip_mint_through_lane_1to1() public {
        _deposit(vault, 5e18, alice);
        assertEq(nvda.balanceOf(address(vault)), 5e18);
        _carryToArc(relay, vault, address(hub));
        assertEq(uni.balanceOf(alice), 5e18);
        assertEq(uni.totalSupply(), nvda.balanceOf(address(vault)), "1:1 backing");
        assertEq(hub.redeemable(address(uni)), 5e18);
    }

    function test_old_relay_cannot_mint_v2() public {
        bytes memory data = abi.encode(uint8(1), bytes32(uint256(uint160(address(nvda)))), alice, uint256(1e18), uint64(0));
        vm.expectRevert(MirrorHubBaseV2.BadSource.selector);
        arcRouter.deliver(address(hub), BASE, address(relay1), data);
    }

    function test_fast_mint_then_ccip_confirms_without_double_mint() public {
        uint64 id = _deposit(vault, 2e18, alice);
        uint64 dl = uint64(block.timestamp + 600);
        bytes memory sig = _sig2(hub.fastDigest(address(uni), alice, 2e18, id, dl));
        vm.prank(alice);
        hub.fastMint(address(uni), alice, 2e18, id, dl, sig);
        assertEq(uni.balanceOf(alice), 2e18);
        assertEq(hub.fastOutstanding(address(uni)), 2e18);
        assertEq(hub.redeemable(address(uni)), 0, "unconfirmed supply is not redeemable");
        // replaying the voucher fails
        vm.prank(alice);
        vm.expectRevert(MirrorHubBaseV2.FastUsed.selector);
        hub.fastMint(address(uni), alice, 2e18, id, dl, sig);
        // the CCIP MINT confirms: no second mint
        _carryToArc(relay, vault, address(hub));
        assertEq(uni.totalSupply(), 2e18);
        assertEq(hub.fastOutstanding(address(uni)), 0);
        assertEq(hub.redeemable(address(uni)), 2e18);
        // and re-delivering it never mints again
        V2Router.Sent memory b = baseRouter.last();
        vm.expectRevert(MirrorHubBaseV2.FastUsed.selector);
        arcRouter.deliver(address(hub), BASE, address(relay), b.data);
        assertEq(uni.totalSupply(), nvda.balanceOf(address(vault)));
    }

    function test_one_signer_cannot_fast_mint() public {
        uint64 dl = uint64(block.timestamp + 600);
        bytes32 d = hub.fastDigest(address(uni), alice, 1e18, 77, dl);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(k1, d);
        vm.prank(alice);
        vm.expectRevert(MirrorHubBaseV2.BadVoucher.selector);
        hub.fastMint(address(uni), alice, 1e18, 77, dl, abi.encodePacked(r, s, v));
        // two copies of the same signer fail too
        vm.prank(alice);
        vm.expectRevert(MirrorHubBaseV2.BadVoucher.selector);
        hub.fastMint(address(uni), alice, 1e18, 77, dl, abi.encodePacked(r, s, v, r, s, v));
    }

    function test_fast_cap_bounds_unbacked_supply() public {
        uint64 dl = uint64(block.timestamp + 600);
        bytes memory sig = _sig2(hub.fastDigest(address(uni), alice, 11e18, 900, dl));
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBaseV2.FastCapReached.selector, 10e18));
        hub.fastMint(address(uni), alice, 11e18, 900, dl, sig);
        // the guardian switches fast minting off at once
        vm.prank(guardian);
        hub.setFastSigner(address(0));
        sig = _sig2(hub.fastDigest(address(uni), alice, 1e18, 901, dl));
        vm.prank(alice);
        vm.expectRevert(MirrorHubBaseV2.FastOff.selector);
        hub.fastMint(address(uni), alice, 1e18, 901, dl, sig);
        // and a new signer from the owner waits 2 days in public (guardian can veto)
        vm.prank(owner);
        hub.setFastSigner(address(quorum));
        assertEq(hub.fastSigner(), address(0));
    }

    // ---------------------------------------------------------------- pause

    function test_transfer_while_paused_and_pause_lapses() public {
        _deposit(vault, 3e18, alice);
        _carryToArc(relay, vault, address(hub));
        vm.prank(guardian);
        hub.setPaused(address(uni), true);
        assertTrue(hub.stockPaused(address(uni)));
        vm.prank(alice);
        uni.transfer(bob, 1e18);
        assertEq(uni.balanceOf(bob), 1e18, "transfers never stop");
        // mints and redeems do stop
        vm.prank(bob);
        uni.approve(address(hub), 1e18);
        vm.prank(bob);
        vm.expectRevert(MirrorHubBaseV2.StockPaused.selector);
        hub.redeem{value: 0.001 ether}(address(uni), 1e18, bob);
        // the owner can pause but not unpause early
        vm.prank(owner);
        vm.expectRevert(MirrorHubBaseV2.OnlyGuardian.selector);
        hub.setPaused(address(uni), false);
        // lapses by itself after 3 days
        vm.warp(block.timestamp + 3 days);
        assertFalse(hub.stockPaused(address(uni)));
        vm.prank(bob);
        hub.redeem{value: 0.001 ether}(address(uni), 1e18, bob);
        assertEq(uni.balanceOf(bob), 0);
    }

    // ---------------------------------------------------------------- burn / redeem

    function test_burn_and_redeem_need_holder_consent() public {
        _deposit(vault, 3e18, alice);
        _carryToArc(relay, vault, address(hub));
        // own burn
        vm.prank(alice);
        uni.burn(1e17);
        assertEq(uni.balanceOf(alice), 29e17);
        // the hub itself can't burn without allowance
        vm.prank(address(hub));
        vm.expectRevert();
        uni.burnFrom(alice, 1);
        // redeem without allowance reverts
        vm.prank(alice);
        vm.expectRevert();
        hub.redeem{value: 0.001 ether}(address(uni), 1e18, alice);
        assertEq(uni.balanceOf(alice), 29e17);
    }

    function test_redeem_with_permit_releases_real_stock() public {
        _deposit(vault, 3e18, alice);
        _carryToArc(relay, vault, address(hub));
        uint256 dl = block.timestamp + 100;
        (uint8 v, bytes32 r, bytes32 s) = _permit(address(uni), aliceKey, address(hub), 1e18, dl);
        uint256 b0 = nvda.balanceOf(alice);
        vm.prank(alice);
        hub.redeemWithPermit{value: 0.002 ether}(address(uni), 1e18, alice, dl, v, r, s);
        assertEq(uni.balanceOf(alice), 2e18);
        assertEq(uni.allowance(alice, address(hub)), 0);
        _carryToRh(relay, vault, address(hub));
        assertEq(nvda.balanceOf(alice), b0 + 1e18);
        assertEq(uni.totalSupply(), nvda.balanceOf(address(vault)), "still 1:1");
    }

    function test_unconfirmed_only_redeems_to_sell_router() public {
        uint64 id = _deposit(vault, 2e18, alice);
        uint64 dl = uint64(block.timestamp + 600);
        bytes memory sig = _sig2(hub.fastDigest(address(uni), alice, 2e18, id, dl));
        vm.startPrank(alice);
        hub.fastMint(address(uni), alice, 2e18, id, dl, sig);
        uni.approve(address(hub), 2e18);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBaseV2.Unconfirmed.selector, 0));
        hub.redeem{value: 0.001 ether}(address(uni), 1e18, alice);
        hub.redeem{value: 0.001 ether}(address(uni), 1e18, sellRouter);
        vm.stopPrank();
    }

    function test_owner_cannot_touch_reserves() public {
        _deposit(vault, 3e18, alice);
        _carryToArc(relay, vault, address(hub));
        // no hub path mints or burns for the owner
        vm.startPrank(owner);
        vm.expectRevert(MirrorTokenV2.OnlyHub.selector);
        uni.mint(owner, 1e18);
        vm.expectRevert();
        uni.burnFrom(alice, 1);
        // a forged MINT from the owner (not the router) is refused
        vm.expectRevert(MirrorHubBaseV2.OnlyRouter.selector);
        hub.ccipReceive(Client.Any2EVMMessage(bytes32(0), BASE, abi.encode(address(relay)), "", new Client.EVMTokenAmount[](0)));
        // re-wiring the lane is impossible
        vm.expectRevert(MirrorHubBaseV2.AlreadyWired.selector);
        hub.wireRelay(owner);
        vm.stopPrank();
        // the vault has no withdraw: only a RELEASE from the wired relay moves stock
        (bool ok,) = address(vault).call(abi.encodeWithSignature("withdraw(address,uint256)", address(nvda), 1));
        assertFalse(ok);
        assertEq(nvda.balanceOf(address(vault)), 3e18);
    }

    // ---------------------------------------------------------------- v1 -> v2

    function _v1(uint256 amount) internal {
        _deposit(vault1, amount, alice);
        _carryToArc(relay1, vault1, address(hub1));
        assertEq(uni1.balanceOf(alice), amount);
    }

    function test_convert_1to1_unconvert_and_redeem_legacy() public {
        _v1(3e18);
        vm.startPrank(alice);
        uni1.approve(address(hub), 3e18);
        hub.convert(address(uni), 3e18);
        assertEq(uni.balanceOf(alice), 3e18);
        assertEq(uni1.balanceOf(address(hub)), 3e18);
        assertEq(hub.legacyBacked(address(uni)), 3e18);
        assertEq(hub.redeemable(address(uni)), 0, "converted supply never draws on the v2 vault");
        // the way back
        uni.approve(address(hub), type(uint256).max);
        hub.unconvert(address(uni), 1e18);
        assertEq(uni1.balanceOf(alice), 1e18);
        // redeem converted supply to the real stock through the v1 hub, in one call
        uint256 fee = hub.quoteRedeemLegacy(address(uni), 1e18, alice);
        uint256 b0 = nvda.balanceOf(alice);
        hub.redeemLegacy{value: fee}(address(uni), 1e18, alice);
        vm.stopPrank();
        assertEq(hub.legacyBacked(address(uni)), 1e18);
        assertEq(uni.totalSupply(), 1e18);
        _carryToRh(relay1, vault1, address(hub1));
        assertEq(nvda.balanceOf(alice), b0 + 1e18);
        // v1 vault still backs v1 supply 1:1
        assertEq(uni1.totalSupply(), nvda.balanceOf(address(vault1)));
    }

    function test_convert_with_permit() public {
        _v1(2e18);
        uint256 dl = block.timestamp + 100;
        (uint8 v, bytes32 r, bytes32 s) = _permit(address(uni1), aliceKey, address(hub), 2e18, dl);
        vm.prank(alice);
        hub.convertWithPermit(address(uni), 2e18, dl, v, r, s);
        assertEq(uni.balanceOf(alice), 2e18);
        assertEq(uni1.balanceOf(alice), 0);
    }

    function test_set_legacy_checks() public {
        vm.startPrank(owner);
        address[] memory a = new address[](1);
        address[] memory b = new address[](1);
        a[0] = address(uni);
        b[0] = address(uni1);
        vm.expectRevert(MirrorHubEvmV2.NoLegacy.selector); // once per stock
        hub.setLegacyBatch(a, b);
        vm.expectRevert(MirrorHubEvmV2.LegacyMismatch.selector);
        hub.setLegacyBatch(a, new address[](0));
        vm.stopPrank();
        vm.prank(alice);
        vm.expectRevert(MirrorHubBaseV2.OnlyOwner.selector);
        hub.setLegacy(address(uni), address(uni1));
    }

    function test_v1_minting_stops_after_cutover_and_converts_still_work() public {
        _v1(2e18);
        // (a) pause v1 deposits
        vm.prank(owner);
        vault1.setDepositsPaused(true);
        vm.startPrank(alice);
        nvda.approve(address(vault1), 1e18);
        vm.expectRevert();
        vault1.deposit{value: 0.001 ether}(address(nvda), 1e18, alice);
        vm.stopPrank();
        // (d) cut v1 minting: fast signer off + mint limit 0
        vm.startPrank(owner);
        hub1.setFastSigner(address(0));
        hub1.tightenMintLimit(address(uni1), 0, 0);
        vm.stopPrank();
        bytes memory data = abi.encode(uint8(1), bytes32(uint256(uint160(address(nvda)))), alice, uint256(1e18), uint64(999));
        vm.expectRevert(abi.encodeWithSelector(RateLimit.RateLimited.selector, 0));
        arcRouter.deliver(address(hub1), BASE, address(relay1), data);
        vm.prank(alice);
        vm.expectRevert(bytes4(keccak256("FastOff()")));
        hub1.fastMint(address(uni1), alice, 1e18, 998, uint64(block.timestamp + 60), "");
        // re-opening v1 is not instant
        vm.prank(owner);
        hub1.setMintLimit(address(uni1), 1_000e18, 1e18);
        vm.expectRevert();
        arcRouter.deliver(address(hub1), BASE, address(relay1), data);
        // (e) existing v1 still migrates 1:1
        vm.startPrank(alice);
        uni1.approve(address(hub), 2e18);
        hub.convert(address(uni), 2e18);
        vm.stopPrank();
        assertEq(uni.balanceOf(alice), 2e18);
    }
}
