// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {Client} from "../src/mirror/ccip/Client.sol";
import {MirrorHub} from "../src/mirror/MirrorHub.sol";
import {MirrorHubBase} from "../src/mirror/MirrorHubBase.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";
import {MirrorDesk} from "../src/mirror/MirrorDesk.sol";
import {MirrorOracle} from "../src/mirror/MirrorOracle.sol";

function one(address a) pure returns (address[] memory r) {
    r = new address[](1);
    r[0] = a;
}

/// Stands in for the CCIP router on Arc: a flat native fee, records the last message sent, and
/// delivers inbound messages to a receiver as the real router would.
contract MockRouter {
    uint256 public fee = 0.05 ether;
    uint64 public lastDest;
    Client.EVM2AnyMessage internal _last;
    uint256 public sent;

    function getFee(uint64, Client.EVM2AnyMessage memory) external view returns (uint256) {
        return fee;
    }

    function ccipSend(uint64 dest, Client.EVM2AnyMessage calldata m) external payable returns (bytes32) {
        require(msg.value == fee, "fee");
        lastDest = dest;
        _last = m;
        sent++;
        return keccak256(abi.encode(sent));
    }

    function last() external view returns (Client.EVM2AnyMessage memory) {
        return _last;
    }

    function deliver(address receiver, uint64 source, bytes memory sender, bytes memory data) external {
        Client.Any2EVMMessage memory m = Client.Any2EVMMessage({
            messageId: keccak256(data),
            sourceChainSelector: source,
            sender: sender,
            data: data,
            destTokenAmounts: new Client.EVMTokenAmount[](0)
        });
        MirrorHub(receiver).ccipReceive(m);
    }
}

contract USDCMock is ERC20 {
    constructor() ERC20("USDC", "USDC") {}

    function decimals() public pure override returns (uint8) {
        return 6;
    }

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }
}

contract MirrorTest is Test {
    uint64 constant SOL = 124615329519749607;
    bytes32 constant PROGRAM = bytes32(uint256(0xAA01));
    bytes32 constant SENDER = bytes32(uint256(0xAA02));
    bytes32 constant STATE = bytes32(uint256(0xAA03));
    bytes32 constant VAULT_AUTH = bytes32(uint256(0xAA04));
    bytes32 constant TSLAX = bytes32(uint256(0xBB01));
    bytes32 constant VAULT_ATA = bytes32(uint256(0xBB02));
    bytes32 constant TOKEN22 = bytes32(uint256(0xBB03));
    bytes32 constant MINT_CFG = bytes32(uint256(0xBB04));
    bytes32 constant DEST_ATA = bytes32(uint256(0xCC01));

    MockRouter router;
    MirrorHub hub;
    MirrorToken tsla;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        router = new MockRouter();
        hub = new MirrorHub(address(router), SOL, owner, guardian);
        vm.startPrank(owner);
        hub.wireVault(PROGRAM, SENDER, STATE, VAULT_AUTH);
        tsla = MirrorToken(hub.listStock("Tesla xStock mirror", "TSLAx.m", 8, TSLAX, VAULT_ATA, TOKEN22, MINT_CFG));
        hub.setMintLimit(address(tsla), 1_000e8, 1e8);
        vm.stopPrank();
    }

    function _mintMsg(address to, uint256 amount, uint64 id) internal pure returns (bytes memory) {
        return abi.encode(uint8(1), TSLAX, to, amount, id);
    }

    function _deliver(address to, uint256 amount) internal {
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), _mintMsg(to, amount, 1));
    }

    // ---------------------------------------------------------------- mint

    function test_mint_from_vault() public {
        _deliver(alice, 5e8);
        assertEq(tsla.balanceOf(alice), 5e8);
        assertEq(tsla.decimals(), 8);
        assertEq(tsla.underlying(), TSLAX);
    }

    function test_mint_rejects_non_router() public {
        Client.Any2EVMMessage memory m = Client.Any2EVMMessage(bytes32(0), SOL, abi.encodePacked(SENDER), _mintMsg(alice, 1, 1), new Client.EVMTokenAmount[](0));
        vm.expectRevert(MirrorHubBase.OnlyRouter.selector);
        hub.ccipReceive(m);
    }

    function test_mint_rejects_wrong_chain_or_sender() public {
        vm.expectRevert(MirrorHubBase.BadSource.selector);
        router.deliver(address(hub), 1, abi.encodePacked(SENDER), _mintMsg(alice, 1, 1));
        vm.expectRevert(MirrorHubBase.BadSource.selector);
        router.deliver(address(hub), SOL, abi.encodePacked(bytes32(uint256(0xBAD))), _mintMsg(alice, 1, 1));
        vm.expectRevert(MirrorHubBase.BadSource.selector);
        router.deliver(address(hub), SOL, abi.encodePacked(uint128(0xAA02)), _mintMsg(alice, 1, 1));
    }

    function test_mint_rejects_bad_payload() public {
        vm.expectRevert(MirrorHubBase.BadMessage.selector);
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encode(uint8(2), TSLAX, alice, uint256(1), uint64(1)));
        vm.expectRevert(MirrorHubBase.BadMessage.selector);
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encodePacked(uint8(1), TSLAX));
        vm.expectRevert(MirrorHubBase.NotListed.selector);
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encode(uint8(1), bytes32(uint256(7)), alice, uint256(1), uint64(1)));
    }

    function test_mint_waits_while_paused_or_frozen() public {
        vm.prank(guardian);
        hub.setPaused(address(tsla), true);
        vm.expectRevert(MirrorHubBase.StockPaused.selector);
        _deliver(alice, 1);
        vm.prank(guardian);
        hub.setPaused(address(tsla), false);
        vm.prank(guardian);
        hub.setFrozen(alice, true);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.AccountFrozen.selector, alice));
        _deliver(alice, 1);
    }

    function test_multiplier_sync_from_vault_and_ordering() public {
        assertEq(tsla.uiMultiplier(), 1e18);
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encode(uint8(3), TSLAX, uint256(1.0025e18), uint256(0), uint64(0), uint64(100)));
        assertEq(tsla.uiMultiplier(), 1.0025e18);
        _deliver(alice, 4e8);
        assertEq(tsla.uiBalanceOf(alice), 4.01e8);
        // an older reading arriving late changes nothing
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encode(uint8(3), TSLAX, uint256(1e18), uint256(0), uint64(0), uint64(99)));
        assertEq(tsla.uiMultiplier(), 1.0025e18);
        // a scheduled split switches at its time
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encode(uint8(3), TSLAX, uint256(1.0025e18), uint256(2.005e18), uint64(block.timestamp + 10), uint64(101)));
        assertEq(tsla.uiMultiplier(), 1.0025e18);
        vm.warp(block.timestamp + 10);
        assertEq(tsla.uiMultiplier(), 2.005e18);
        // only the wired sender, and never a zero multiplier
        vm.expectRevert(MirrorHubBase.BadSource.selector);
        router.deliver(address(hub), SOL, abi.encodePacked(bytes32(uint256(7))), abi.encode(uint8(3), TSLAX, uint256(9e18), uint256(0), uint64(0), uint64(200)));
        vm.expectRevert(MirrorToken.BadMultiplier.selector);
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encode(uint8(3), TSLAX, uint256(0), uint256(0), uint64(0), uint64(201)));
    }

    function test_mirror_has_permit() public {
        uint256 k = 0xB0B;
        address bob2 = vm.addr(k);
        _deliver(bob2, 10);
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", tsla.DOMAIN_SEPARATOR(), keccak256(abi.encode(
            keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"), bob2, alice, uint256(10), uint256(0), block.timestamp + 1))));
        (uint8 v, bytes32 r, bytes32 s2) = vm.sign(k, digest);
        tsla.permit(bob2, alice, 10, block.timestamp + 1, v, r, s2);
        assertEq(tsla.allowance(bob2, alice), 10);
    }

    function test_wire_is_one_shot() public {
        vm.prank(owner);
        vm.expectRevert(MirrorHubBase.AlreadyWired.selector);
        hub.wireVault(PROGRAM, bytes32(uint256(0xEE)), STATE, VAULT_AUTH);
    }

    function test_only_hub_mints_and_burns() public {
        vm.expectRevert(MirrorToken.OnlyHub.selector);
        tsla.mint(alice, 1);
        _deliver(alice, 10);
        vm.expectRevert(MirrorToken.OnlyHub.selector);
        tsla.burn(alice, 1);
    }

    function test_list_only_owner_and_once() public {
        vm.expectRevert(MirrorHubBase.OnlyOwner.selector);
        hub.listStock("x", "x", 8, bytes32(uint256(9)), VAULT_ATA, TOKEN22, MINT_CFG);
        vm.prank(owner);
        vm.expectRevert(MirrorHubBase.AlreadyListed.selector);
        hub.listStock("x", "x", 8, TSLAX, VAULT_ATA, TOKEN22, MINT_CFG);
    }

    // ---------------------------------------------------------------- redeem

    function test_redeem_burns_and_sends_release() public {
        _deliver(alice, 5e8);
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        hub.redeem{value: 0.08 ether}(address(tsla), 2e8, DEST_ATA);
        assertEq(tsla.balanceOf(alice), 3e8);
        assertEq(tsla.totalSupply(), 3e8);
        assertEq(alice.balance, 1 ether - 0.05 ether, "excess fee refunded");
        assertEq(router.lastDest(), SOL);

        Client.EVM2AnyMessage memory m = router.last();
        assertEq(m.receiver, abi.encode(PROGRAM));
        assertEq(m.feeToken, address(0));
        assertEq(m.data, abi.encodePacked(uint8(2), TSLAX, DEST_ATA, uint64(2e8), uint64(0)));
        assertEq(m.data.length, 1 + 32 + 32 + 8 + 8);
        // SVM extra args: tag, then the struct.
        assertEq(bytes4(m.extraArgs), Client.SVM_EXTRA_ARGS_V1_TAG);
        Client.SVMExtraArgsV1 memory x = abi.decode(_tail(m.extraArgs), (Client.SVMExtraArgsV1));
        assertEq(x.computeUnits, 200_000);
        assertEq(x.accountIsWritableBitmap, (1 << 3) | (1 << 4) | (1 << 6));
        assertTrue(x.allowOutOfOrderExecution);
        assertEq(x.tokenReceiver, bytes32(0));
        assertEq(x.accounts.length, 7);
        assertEq(x.accounts[0], STATE);
        assertEq(x.accounts[1], VAULT_AUTH);
        assertEq(x.accounts[2], TSLAX);
        assertEq(x.accounts[3], VAULT_ATA);
        assertEq(x.accounts[4], DEST_ATA);
        assertEq(x.accounts[5], TOKEN22);
        assertEq(x.accounts[6], MINT_CFG);
        assertEq(hub.releaseNonce(), 1);
    }

    function _tail(bytes memory b) internal pure returns (bytes memory out) {
        out = new bytes(b.length - 4);
        for (uint256 i; i < out.length; i++) out[i] = b[i + 4];
    }

    function test_redeem_guards() public {
        _deliver(alice, 5e8);
        vm.deal(alice, 1 ether);
        vm.startPrank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.InsufficientFee.selector, 0.05 ether));
        hub.redeem{value: 0.01 ether}(address(tsla), 1, DEST_ATA);
        vm.expectRevert(MirrorHubBase.ZeroAmount.selector);
        hub.redeem{value: 0.05 ether}(address(tsla), 0, DEST_ATA);
        vm.expectRevert(MirrorHubBase.ZeroAmount.selector);
        hub.redeem{value: 0.05 ether}(address(tsla), 1, bytes32(0));
        vm.expectRevert(MirrorHubBase.NotListed.selector);
        hub.redeem{value: 0.05 ether}(address(0xdead), 1, DEST_ATA);
        vm.expectRevert(); // burning more than the balance
        hub.redeem{value: 0.05 ether}(address(tsla), 6e8, DEST_ATA);
        vm.stopPrank();
        vm.prank(guardian);
        hub.setFrozen(alice, true);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorHubBase.AccountFrozen.selector, alice));
        hub.redeem{value: 0.05 ether}(address(tsla), 1, DEST_ATA);
    }

    // ---------------------------------------------------------------- controls

    function test_transfers_follow_pause_and_freeze() public {
        _deliver(alice, 10);
        vm.prank(alice);
        tsla.transfer(bob, 1);
        vm.prank(guardian);
        hub.setPaused(address(tsla), true);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorToken.TransferBlocked.selector, alice, bob));
        tsla.transfer(bob, 1);
        vm.prank(guardian);
        hub.setPaused(address(tsla), false);
        vm.prank(guardian);
        hub.setFrozen(bob, true);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(MirrorToken.TransferBlocked.selector, alice, bob));
        tsla.transfer(bob, 1);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(MirrorToken.TransferBlocked.selector, bob, alice));
        tsla.transfer(alice, 1);
    }

    function test_only_the_guardian_freezes_never_the_owner() public {
        vm.prank(alice);
        vm.expectRevert(MirrorHubBase.OnlyGuardian.selector);
        hub.setFrozen(bob, true);
        vm.prank(owner); // audit L-3: the owner alone can't freeze a holder
        vm.expectRevert(MirrorHubBase.OnlyGuardian.selector);
        hub.setFrozen(bob, true);
        vm.prank(hub.guardian());
        hub.setFrozen(bob, true);
        assertTrue(hub.frozen(bob));
    }
}

contract MirrorDeskTest is Test {
    uint64 constant SOL = 124615329519749607;
    bytes32 constant SENDER = bytes32(uint256(0xAA02));
    bytes32 constant TSLAX = bytes32(uint256(0xBB01));

    MockRouter router;
    MirrorHub hub;
    MirrorToken tsla;
    USDCMock usdc;
    MirrorDesk desk;
    MirrorOracle oracle;
    address reporter = makeAddr("reporter");
    address owner = makeAddr("owner");
    address feeTo = makeAddr("fee");
    address alice = makeAddr("alice");
    uint256 signerKey = 0xA11CE;
    address signer;

    function setUp() public {
        signer = vm.addr(signerKey);
        router = new MockRouter();
        hub = new MirrorHub(address(router), SOL, owner, owner);
        usdc = new USDCMock();
        vm.startPrank(owner);
        hub.wireVault(bytes32(uint256(1)), SENDER, bytes32(uint256(3)), bytes32(uint256(4)));
        tsla = MirrorToken(hub.listStock("Tesla", "TSLAx.m", 8, TSLAX, bytes32(uint256(5)), bytes32(uint256(6)), bytes32(uint256(7))));
        hub.setMintLimit(address(tsla), 1_000e8, 1e8);
        address[] memory hubs = new address[](1);
        hubs[0] = address(hub);
        oracle = new MirrorOracle(owner, owner, reporter);
        oracle.configure(one(address(tsla)), 1 hours);
        oracle.deployFeed(address(tsla), "UniTSLA / USD");
        desk = new MirrorDesk(address(usdc), hubs, owner, signer, feeTo, 30, address(oracle));
        desk.setTokenLimit(one(address(tsla)), 5_000e6, 1e6);
        desk.setDeskLimit(50_000e6, 10e6);
        vm.stopPrank();
        _price(400e8);
        // operator inventory: 10 mirrors + 10,000 USDC
        router.deliver(address(hub), SOL, abi.encodePacked(SENDER), abi.encode(uint8(1), TSLAX, address(this), uint256(10e8), uint64(1)));
        tsla.approve(address(desk), type(uint256).max);
        desk.deposit(address(tsla), 10e8);
        usdc.mint(address(desk), 10_000e6);
        usdc.mint(alice, 1_000e6);
    }

    function _price(uint128 p) internal {
        address[] memory t = new address[](1);
        uint128[] memory ps = new uint128[](1);
        uint64[] memory ts = new uint64[](1);
        (t[0], ps[0], ts[0]) = (address(tsla), p, uint64(block.timestamp));
        (uint256 cur,,) = oracle.priceOf(address(tsla));
        if (cur == 0) {
            vm.prank(owner); // the guardian sets a feed's first price
            oracle.confirmPrice(t[0], p, ts[0]);
            return;
        }
        vm.prank(reporter);
        oracle.push(t, ps, ts);
    }

    function _q(bool buy, uint256 m, uint256 u, uint256 nonce) internal view returns (MirrorDesk.Quote memory) {
        return MirrorDesk.Quote(alice, address(tsla), buy, m, u, desk.feeBps(), block.timestamp + 60, nonce);
    }

    function _sign(MirrorDesk.Quote memory q, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, desk.quoteHash(q));
        return abi.encodePacked(r, s, v);
    }

    function test_buy_then_sell_with_fee() public {
        vm.prank(alice);
        desk.attest();
        MirrorDesk.Quote memory q = _q(true, 1e8, 400e6, 1);
        bytes memory sig = _sign(q, signerKey);
        vm.startPrank(alice);
        usdc.approve(address(desk), type(uint256).max);
        desk.fill(q, sig);
        assertEq(tsla.balanceOf(alice), 1e8);
        assertEq(usdc.balanceOf(alice), 1_000e6 - 400e6 - 1.2e6);
        assertEq(usdc.balanceOf(feeTo), 1.2e6);

        MirrorDesk.Quote memory s = _q(false, 1e8, 395e6, 2);
        vm.stopPrank();
        bytes memory sig2 = _sign(s, signerKey);
        vm.startPrank(alice);
        tsla.approve(address(desk), 1e8);
        desk.fill(s, sig2);
        vm.stopPrank();
        assertEq(tsla.balanceOf(alice), 0);
        assertEq(usdc.balanceOf(alice), 1_000e6 - 401.2e6 + 395e6 - 1.185e6);
        assertEq(usdc.balanceOf(feeTo), 1.2e6 + 1.185e6);
    }

    function test_fill_guards() public {
        MirrorDesk.Quote memory q = _q(true, 1e8, 400e6, 1);
        bytes memory sig = _sign(q, signerKey);
        bytes memory forged = _sign(q, 0xB0B);
        vm.startPrank(alice);
        usdc.approve(address(desk), type(uint256).max);
        vm.expectRevert(MirrorDesk.NotAttested.selector);
        desk.fill(q, sig);
        desk.attest();
        vm.expectRevert(MirrorDesk.BadSignature.selector);
        desk.fill(q, forged);
        desk.fill(q, sig);
        vm.expectRevert(MirrorDesk.AlreadyFilled.selector);
        desk.fill(q, sig);
        vm.stopPrank();

        // someone else can't use alice's quote
        address eve = makeAddr("eve");
        vm.prank(eve);
        desk.attest();
        MirrorDesk.Quote memory q2 = _q(true, 1e8, 400e6, 2);
        bytes memory sig2 = _sign(q2, signerKey);
        vm.prank(eve);
        vm.expectRevert(MirrorDesk.WrongUser.selector);
        desk.fill(q2, sig2);

        vm.warp(block.timestamp + 61);
        vm.prank(alice);
        vm.expectRevert(MirrorDesk.Expired.selector);
        desk.fill(q2, sig2);
    }

    function test_halt_and_fee_cap() public {
        vm.prank(alice);
        desk.attest();
        vm.prank(owner);
        desk.setHalted(true);
        MirrorDesk.Quote memory q = _q(true, 1e8, 400e6, 1);
        bytes memory sig = _sign(q, signerKey);
        vm.prank(alice);
        vm.expectRevert(MirrorDesk.DeskHalted.selector);
        desk.fill(q, sig);
        vm.prank(owner);
        vm.expectRevert(MirrorDesk.FeeTooHigh.selector);
        desk.setConfig(signer, feeTo, 101);
        vm.expectRevert(MirrorDesk.OnlyOwner.selector);
        desk.withdraw(address(usdc), alice, 1);
    }

    function test_open_mirror_needs_no_attestation_restricted_does() public {
        MirrorDesk.Quote memory q = _q(true, 1e8, 400e6, 1);
        bytes memory sig = _sign(q, signerKey);
        vm.startPrank(alice);
        usdc.approve(address(desk), type(uint256).max);
        vm.expectRevert(MirrorDesk.NotAttested.selector);
        desk.fill(q, sig);
        vm.stopPrank();
        vm.expectRevert(MirrorDesk.OnlyOwner.selector);
        desk.setOpen(one(address(tsla)), true);
        vm.prank(owner);
        desk.setOpen(one(address(tsla)), true);
        vm.prank(alice);
        desk.fill(q, sig);
        assertEq(tsla.balanceOf(alice), 1e8);
    }

    /// Regression (review 2026-10-27): the fee is part of what the user signed for.
    function test_fill_reverts_if_fee_changed_after_quote() public {
        vm.prank(alice);
        desk.attest();
        MirrorDesk.Quote memory q = _q(true, 1e8, 400e6, 1);
        bytes memory sig = _sign(q, signerKey);
        vm.prank(owner);
        desk.setConfig(signer, feeTo, 100);
        vm.startPrank(alice);
        usdc.approve(address(desk), type(uint256).max);
        vm.expectRevert(MirrorDesk.FeeChanged.selector);
        desk.fill(q, sig);
        vm.stopPrank();
        // a quote signed at the new rate fills, at exactly that rate
        MirrorDesk.Quote memory q2 = _q(true, 1e8, 400e6, 2);
        bytes memory sig2 = _sign(q2, signerKey);
        vm.prank(alice);
        desk.fill(q2, sig2);
        assertEq(usdc.balanceOf(feeTo), 4e6);
    }

    function test_frozen_user_cannot_buy() public {
        vm.prank(alice);
        desk.attest();
        vm.prank(owner);
        hub.setFrozen(alice, true);
        MirrorDesk.Quote memory q = _q(true, 1e8, 400e6, 1);
        bytes memory sig = _sign(q, signerKey);
        vm.startPrank(alice);
        usdc.approve(address(desk), type(uint256).max);
        vm.expectRevert(abi.encodeWithSelector(MirrorToken.TransferBlocked.selector, address(desk), alice));
        desk.fill(q, sig);
        vm.stopPrank();
    }
}
