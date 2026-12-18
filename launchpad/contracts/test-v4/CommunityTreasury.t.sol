// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {CommunityTreasury} from "../src/arc/community/CommunityTreasury.sol";
import {CommunityTreasuryFactory} from "../src/arc/community/CommunityTreasuryFactory.sol";

//   FOUNDRY_PROFILE=v4 forge test --match-contract CommunityTreasuryTest
// Pure-mock harness (no PoolManager / cancun gate), so every test RUNS. The mocks reproduce the live surfaces the
// treasury touches: ArcV4LauncherAS.getLaunch (12-word static struct) / venue() / vaultOf(), the venue's
// feeRouter() + sellFor (pulls from the seller, who approved the VENUE), PadFeeRouter.v4Sell (measured payout, minOut
// on the net) and ArcSplitVault.claimFor.

contract MockERC20 is ERC20 {
    uint8 private immutable dec;

    constructor(string memory n, uint8 d) ERC20(n, n) {
        dec = d;
    }

    function decimals() public view override returns (uint8) {
        return dec;
    }

    function mint(address to, uint256 a) external {
        _mint(to, a);
    }
}

contract MockLauncher {
    struct Launch {
        address creator;
        address pool;
        bytes32 poolId;
        address quote;
        uint64 createdAt;
        uint16 platformBuyBps;
        uint16 platformSellBps;
        uint16 creatorBuyBps;
        uint16 creatorSellBps;
        uint16 allocatedBps;
        uint256 openMarketCapUsdc;
        uint256 initialBuyUsdc;
    }

    mapping(address => Launch) internal launches;
    mapping(address => address) public vaultOf;
    address public venue;

    constructor(address v) {
        venue = v;
    }

    function record(address token, address creator, address vault) external {
        launches[token].creator = creator;
        launches[token].createdAt = uint64(block.timestamp);
        launches[token].openMarketCapUsdc = 5_000e6;
        vaultOf[token] = vault;
    }

    function getLaunch(address token) external view returns (Launch memory) {
        return launches[token];
    }
}

contract MockVenue {
    MockERC20 public usdc;
    address public feeRouter;
    uint256 public usdcPerToken; // 6-dp USDC per 1e18 tokens

    constructor(MockERC20 u) {
        usdc = u;
    }

    function setFeeRouter(address f) external {
        feeRouter = f;
    }

    function setPrice(uint256 p) external {
        usdcPerToken = p;
    }

    function sellFor(address token, address payer, uint256 amountIn, uint256, address to, uint256 deadline)
        external
        returns (uint256 out)
    {
        require(msg.sender == feeRouter, "venue: router only");
        require(block.timestamp <= deadline, "venue: expired");
        ERC20(token).transferFrom(payer, address(this), amountIn);
        out = (amountIn * usdcPerToken) / 1e18;
        usdc.mint(to, out);
    }
}

contract MockFeeRouter {
    MockERC20 public usdc;
    address public feeSink = address(0xFEE);

    constructor(MockERC20 u) {
        usdc = u;
    }

    function v4Sell(address venue, address token, uint256 amountIn, uint256 minOut, address to, uint256 deadline)
        external
        returns (uint256 net)
    {
        uint256 q0 = usdc.balanceOf(address(this));
        MockVenue(venue).sellFor(token, msg.sender, amountIn, 0, address(this), deadline);
        uint256 gross = usdc.balanceOf(address(this)) - q0;
        uint256 fee = gross / 100; // 1% app fee
        net = gross - fee;
        require(net >= minOut, "router: slippage");
        usdc.transfer(feeSink, fee);
        usdc.transfer(to, net);
    }
}

contract MockVault {
    MockERC20 public usdc;
    MockERC20 public token;
    mapping(address => uint256) public owedQ;
    mapping(address => uint256) public owedT;
    bool public broken;

    constructor(MockERC20 u, MockERC20 t) {
        usdc = u;
        token = t;
    }

    function accrue(address holder, uint256 q, uint256 t) external {
        owedQ[holder] += q;
        owedT[holder] += t;
        usdc.mint(address(this), q);
        token.mint(address(this), t);
    }

    function setBroken(bool b) external {
        broken = b;
    }

    function claimFor(address holder) external returns (uint256 q, uint256 t) {
        require(!broken, "vault: broken");
        q = owedQ[holder];
        t = owedT[holder];
        owedQ[holder] = 0;
        owedT[holder] = 0;
        if (q != 0) usdc.transfer(holder, q);
        if (t != 0) token.transfer(holder, t);
    }
}

contract CommunityTreasuryTest is Test {
    MockERC20 usdc;
    MockERC20 token;
    MockLauncher launcher;
    MockVenue venue;
    MockFeeRouter router;
    MockVault vault;
    CommunityTreasuryFactory factory;
    CommunityTreasury tr;

    address creator = makeAddr("creator");
    address burner1 = makeAddr("burner1");
    address burner2 = makeAddr("burner2");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address payee = makeAddr("payee");
    address keeper = makeAddr("keeper");

    uint256 constant SUPPLY = 1_000_000_000 ether;
    uint256 constant BUNDLE = 100_000_000 ether; // 10% of supply in the treasury

    function setUp() public {
        vm.warp(1_800_000_000);
        usdc = new MockERC20("USDC", 6);
        token = new MockERC20("TKN", 18);
        venue = new MockVenue(usdc);
        router = new MockFeeRouter(usdc);
        venue.setFeeRouter(address(router));
        venue.setPrice(10); // 10 raw USDC (0.00001 USDC) per token -> 100M tokens = 1,000 USDC
        launcher = new MockLauncher(address(venue));
        vault = new MockVault(usdc, token);
        address[] memory ls = new address[](1);
        ls[0] = address(launcher);
        factory = new CommunityTreasuryFactory(address(usdc), ls);

        // 1. BEFORE the launch: the creator opts in -> pending treasury.
        vm.prank(creator);
        tr = CommunityTreasury(factory.create(address(launcher), address(0), _cfg(), _disc(), _insiders()));
        // 2. The launch (launchAndBundle) disperses the bundle share to the treasury address.
        vm.warp(block.timestamp + 60);
        launcher.record(address(token), creator, address(vault));
        token.mint(address(tr), BUNDLE);
        token.mint(alice, 60_000_000 ether); // 6%
        token.mint(bob, 20_000_000 ether); // 2%
        token.mint(carol, 10_000_000 ether); // 1%
        token.mint(creator, 10_000_000 ether);
        token.mint(burner1, 5_000_000 ether);
        token.mint(address(0xdead), SUPPLY - BUNDLE - 105_000_000 ether); // pool / rest of supply
        assertEq(token.totalSupply(), SUPPLY);
        // 3. Bind.
        vm.prank(creator);
        tr.bind(address(token));
    }

    function _cfg() internal pure returns (CommunityTreasury.Config memory) {
        return CommunityTreasury.Config({
            votingDelay: 1 days,
            votingPeriod: 3 days,
            timelock: 2 days,
            executionWindow: 7 days,
            quorumBps: 300, // 3% of supply
            proposalThresholdBps: 50, // 0.5%
            maxSpendBps: 2_500 // 25% of the treasury per proposal
        });
    }

    function _disc() internal pure returns (CommunityTreasury.Disclosure memory) {
        return CommunityTreasury.Disclosure({
            creatorName: "J.Y.",
            creatorRole: "founder / dev",
            bundleNote: "10% bundle for listings + marketing, sold only by holder vote",
            uri: "ipfs://bafy-statement"
        });
    }

    function _insiders() internal view returns (address[] memory a) {
        a = new address[](2);
        a[0] = burner1;
        a[1] = burner2;
    }

    function _lock(address who, uint256 amt) internal {
        vm.startPrank(who);
        token.approve(address(tr), amt);
        tr.lock(amt);
        vm.stopPrank();
    }

    function _proposeSell(uint256 amt, uint256 minOut) internal returns (uint256 id) {
        vm.prank(creator);
        id = tr.propose(CommunityTreasury.Kind.SellTokens, amt, minOut, payee, "Pay CEX listing invoice #12");
    }

    function _toActive(uint256 id) internal {
        vm.warp(tr.getProposal(id).snapshot + 1);
    }

    function _toExecutable(uint256 id) internal {
        vm.warp(tr.getProposal(id).eta);
    }

    // ── setup / registry / disclosure ───────────────────────────────────────────────────

    function test_bindRegistersAndReadsLaunch() public view {
        assertEq(address(tr.token()), address(token));
        assertEq(factory.treasuryOf(address(token)), address(tr));
        assertEq(tr.venue(), address(venue));
        assertEq(tr.feeRouter(), address(router));
        assertEq(tr.dividendVault(), address(vault));
        assertEq(tr.ownedTokens(), BUNDLE);
        assertTrue(tr.isInsider(creator));
        assertTrue(tr.isInsider(burner1));
        assertEq(tr.insiderList().length, 3);
        CommunityTreasury.Disclosure memory d = tr.disclosure();
        assertEq(d.creatorName, "J.Y.");
        assertEq(tr.disclosureHash(), keccak256(abi.encode(d.creatorName, d.creatorRole, d.bundleNote, d.uri)));
    }

    function test_amendDisclosure_creatorOnly() public {
        CommunityTreasury.Disclosure memory d = _disc();
        d.creatorRole = "founder";
        vm.prank(alice);
        vm.expectRevert(CommunityTreasury.Auth.selector);
        tr.amendDisclosure(d);
        vm.prank(creator);
        tr.amendDisclosure(d);
        assertEq(tr.disclosure().creatorRole, "founder");
    }

    function test_bind_rejectsOtherCreatorsEarlierLaunchesAndStrangers() public {
        MockERC20 other = new MockERC20("O", 18);
        launcher.record(address(other), alice, address(0)); // someone else's launch
        vm.warp(block.timestamp + 1);
        vm.prank(creator);
        CommunityTreasury t2 = CommunityTreasury(factory.create(address(launcher), address(0), _cfg(), _disc(), _insiders()));
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.BadLaunch.selector);
        t2.bind(address(other));
        // a launch from BEFORE the treasury existed
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.BadLaunch.selector);
        t2.bind(address(token)); // token was launched before t2 was created
        // a stranger cannot bind
        MockERC20 mine = new MockERC20("M", 18);
        vm.warp(block.timestamp + 1);
        launcher.record(address(mine), creator, address(0));
        vm.prank(alice);
        vm.expectRevert(CommunityTreasury.Auth.selector);
        t2.bind(address(mine));
        // a second treasury cannot claim an already-registered token, nor a stranger create one for it
        vm.prank(creator);
        CommunityTreasury t3 = CommunityTreasury(factory.create(address(launcher), address(0), _cfg(), _disc(), _insiders()));
        vm.prank(alice);
        vm.expectRevert(CommunityTreasury.BadLaunch.selector);
        factory.create(address(launcher), address(mine), _cfg(), _disc(), _insiders());
        vm.prank(creator);
        t3.bind(address(mine));
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.AlreadyBound.selector);
        t3.bind(address(mine));
    }

    function test_secondTreasuryForSameTokenCannotRegister() public {
        MockERC20 mine = new MockERC20("M", 18);
        vm.prank(creator);
        CommunityTreasury a = CommunityTreasury(factory.create(address(launcher), address(0), _cfg(), _disc(), _insiders()));
        vm.prank(creator);
        CommunityTreasury b = CommunityTreasury(factory.create(address(launcher), address(0), _cfg(), _disc(), _insiders()));
        vm.warp(block.timestamp + 1);
        launcher.record(address(mine), creator, address(0));
        vm.prank(creator);
        a.bind(address(mine));
        vm.prank(creator);
        vm.expectRevert(CommunityTreasuryFactory.AlreadyRegistered.selector);
        b.bind(address(mine));
    }

    function test_createAfterLaunch_bindsImmediately() public {
        MockERC20 mine = new MockERC20("M", 18);
        launcher.record(address(mine), creator, address(0));
        // created in the same block as the launch: createdAt == launch.createdAt passes
        vm.prank(creator);
        CommunityTreasury t = CommunityTreasury(factory.create(address(launcher), address(mine), _cfg(), _disc(), _insiders()));
        assertEq(address(t.token()), address(mine));
        assertEq(factory.treasuryOf(address(mine)), address(t));
    }

    function test_factory_rejectsUnknownLauncher() public {
        vm.prank(creator);
        vm.expectRevert(CommunityTreasuryFactory.BadLauncher.selector);
        factory.create(address(0xBEEF), address(0), _cfg(), _disc(), _insiders());
    }

    function test_implementationCannotBeInitialized() public {
        CommunityTreasury impl = CommunityTreasury(factory.implementation());
        vm.expectRevert(CommunityTreasury.AlreadyInitialized.selector);
        impl.initialize(creator, address(launcher), address(usdc), address(0), _cfg(), _disc(), _insiders());
        vm.expectRevert(CommunityTreasury.AlreadyInitialized.selector);
        tr.initialize(alice, address(launcher), address(usdc), address(0), _cfg(), _disc(), _insiders());
    }

    function test_configBoundsEnforced() public {
        CommunityTreasury.Config memory c = _cfg();
        c.timelock = 1 hours; // < 1 day
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.BadConfig.selector);
        factory.create(address(launcher), address(0), c, _disc(), _insiders());
        c = _cfg();
        c.quorumBps = 50; // < 1%
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.BadConfig.selector);
        factory.create(address(launcher), address(0), c, _disc(), _insiders());
        c = _cfg();
        c.maxSpendBps = 10_001;
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.BadConfig.selector);
        factory.create(address(launcher), address(0), c, _disc(), _insiders());
    }

    // ── the happy path: vote -> execute -> sell ─────────────────────────────────────────

    function test_voteExecuteSell_paysOnlyFixedPayee() public {
        _lock(alice, 40_000_000 ether); // 4% of supply > 3% quorum
        uint256 amt = 20_000_000 ether; // 20% of treasury (< 25% cap)
        uint256 id = _proposeSell(amt, 190e6); // gross 200 USDC, net 198 after the 1% app fee
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Pending));
        // cannot vote before the snapshot
        vm.prank(alice);
        vm.expectRevert(CommunityTreasury.WrongState.selector);
        tr.castVote(id, true);
        _toActive(id);
        vm.prank(alice);
        assertEq(tr.castVote(id, true), 40_000_000 ether);
        vm.warp(tr.getProposal(id).voteEnd + 1);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Queued));
        // timelock: not executable yet
        vm.prank(keeper);
        vm.expectRevert(CommunityTreasury.WrongState.selector);
        tr.execute(id);
        _toExecutable(id);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Executable));
        vm.prank(keeper);
        tr.execute(id);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Executed));
        assertEq(usdc.balanceOf(payee), 198e6);
        assertEq(usdc.balanceOf(keeper), 0);
        assertEq(usdc.balanceOf(address(tr)), 0);
        assertEq(tr.ownedTokens(), BUNDLE - amt);
        assertEq(token.allowance(address(tr), address(venue)), 0);
        // locked tokens untouched by the sale
        assertEq(tr.lockedOf(alice), 40_000_000 ether);
        assertEq(token.balanceOf(address(tr)), BUNDLE - amt + 40_000_000 ether);
        // cannot execute twice
        vm.expectRevert(CommunityTreasury.WrongState.selector);
        tr.execute(id);
    }

    function test_sendTokensAndUsdc() public {
        _lock(alice, 40_000_000 ether);
        vm.prank(creator);
        uint256 a = tr.propose(CommunityTreasury.Kind.SendTokens, 5_000_000 ether, 0, payee, "market maker loan");
        usdc.mint(address(tr), 500e6); // e.g. earlier sale proceeds / donation
        vm.prank(creator);
        uint256 b = tr.propose(CommunityTreasury.Kind.SendUsdc, 300e6, 0, payee, "audit invoice");
        _toActive(b);
        vm.startPrank(alice);
        tr.castVote(a, true);
        tr.castVote(b, true);
        vm.stopPrank();
        _toExecutable(b);
        tr.execute(a);
        tr.execute(b);
        assertEq(token.balanceOf(payee), 5_000_000 ether);
        assertEq(usdc.balanceOf(payee), 300e6);
        assertEq(tr.ownedUsdc(), 200e6);
    }

    function test_sellSlippage_revertsAndStaysExecutable() public {
        _lock(alice, 40_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 190e6);
        _toActive(id);
        vm.prank(alice);
        tr.castVote(id, true);
        _toExecutable(id);
        venue.setPrice(5); // price halves -> net 99 USDC < 190 floor
        vm.expectRevert();
        tr.execute(id);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Executable));
        assertEq(tr.ownedTokens(), BUNDLE);
        venue.setPrice(10);
        tr.execute(id);
        assertEq(usdc.balanceOf(payee), 198e6);
    }

    function test_executeAtLeast_onlyTightensTheFloor() public {
        _lock(alice, 40_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 100e6);
        _toActive(id);
        vm.prank(alice);
        tr.castVote(id, true);
        _toExecutable(id);
        // a looser floor than voted is ignored (the voted 100 USDC still applies): price drop to 4 -> 79.2 net reverts
        venue.setPrice(4);
        vm.expectRevert();
        tr.executeAtLeast(id, 1);
        venue.setPrice(10); // net 198
        vm.expectRevert(); // a tighter floor above the live quote reverts
        tr.executeAtLeast(id, 199e6);
        tr.executeAtLeast(id, 198e6);
        assertEq(usdc.balanceOf(payee), 198e6);
    }

    // ── failed and expired votes ────────────────────────────────────────────────────────

    function test_defeated_againstWins() public {
        _lock(alice, 40_000_000 ether);
        _lock(bob, 20_000_000 ether);
        _lock(carol, 10_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 1);
        _toActive(id);
        vm.prank(bob);
        tr.castVote(id, true); // 2% for
        vm.prank(alice);
        tr.castVote(id, false); // 4% against
        vm.prank(carol);
        tr.castVote(id, true); // 3% for total (= quorum) but against 4% wins
        vm.warp(tr.getProposal(id).eta);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Defeated));
        vm.expectRevert(CommunityTreasury.WrongState.selector);
        tr.execute(id);
        assertEq(tr.ownedTokens(), BUNDLE);
    }

    function test_defeated_noQuorum() public {
        _lock(bob, 20_000_000 ether); // 2% < 3% quorum
        uint256 id = _proposeSell(20_000_000 ether, 1);
        _toActive(id);
        vm.prank(bob);
        tr.castVote(id, true);
        vm.warp(tr.getProposal(id).eta);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Defeated));
        vm.expectRevert(CommunityTreasury.WrongState.selector);
        tr.execute(id);
    }

    function test_expired_afterExecutionWindow() public {
        _lock(alice, 40_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 1);
        _toActive(id);
        vm.prank(alice);
        tr.castVote(id, true);
        vm.warp(tr.getProposal(id).expiresAt + 1);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Expired));
        vm.expectRevert(CommunityTreasury.WrongState.selector);
        tr.execute(id);
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.WrongState.selector);
        tr.cancel(id);
    }

    // ── attacks ─────────────────────────────────────────────────────────────────────────

    /// Flash loan / just-in-time votes: tokens locked after the snapshot carry zero weight, and a same-block lock
    /// cannot be unlocked (so a flash loan could not even be repaid).
    function test_attack_flashLoanAndLateLockHaveNoWeight() public {
        _lock(alice, 40_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 1);
        _toActive(id);
        // "borrowed" tokens arrive after the snapshot
        token.mint(bob, 500_000_000 ether);
        _lock(bob, 500_000_000 ether);
        vm.prank(bob);
        vm.expectRevert(CommunityTreasury.NoWeight.selector);
        tr.castVote(id, false);
        // and they cannot be returned in the same tx/block
        vm.prank(bob);
        vm.expectRevert(CommunityTreasury.Locked.selector);
        tr.unlock(500_000_000 ether);
    }

    /// Checkpoints are per timestamp, and topping a lock up restarts its minimum lock.
    function test_attack_relockRestartsMinLock() public {
        _lock(bob, 10_000_000 ether);
        uint48 t = uint48(block.timestamp);
        assertEq(tr.votesAt(bob, t - 1), 0);
        assertEq(tr.votesAt(bob, t), 10_000_000 ether);
        vm.warp(block.timestamp + 4 days); // past the min lock
        _lock(bob, 1 ether); // re-locking restarts it
        vm.prank(bob);
        vm.expectRevert(CommunityTreasury.Locked.selector);
        tr.unlock(1 ether);
        assertEq(tr.unlockableAt(bob), vm.getBlockTimestamp() + 4 days);
    }

    /// Borrowed votes: tokens locked before the snapshot must stay locked through the whole vote.
    function test_attack_borrowedVotesMustStayLockedThroughVote() public {
        _lock(bob, 20_000_000 ether);
        _lock(alice, 40_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 1);
        _toActive(id);
        vm.prank(bob);
        tr.castVote(id, true);
        vm.prank(bob);
        vm.expectRevert(CommunityTreasury.Locked.selector);
        tr.unlock(20_000_000 ether);
        vm.warp(tr.getProposal(id).voteEnd + 1);
        vm.prank(bob);
        tr.unlock(20_000_000 ether); // only after the vote closed
        assertEq(token.balanceOf(bob), 20_000_000 ether);
    }

    /// Double voting by moving tokens after the snapshot: the receiver's snapshot weight is zero.
    function test_attack_doubleVoteViaTransferFails() public {
        _lock(carol, 10_000_000 ether);
        vm.warp(block.timestamp + 5 days); // carol's lock is now withdrawable
        _lock(alice, 40_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 1);
        _toActive(id);
        vm.startPrank(carol);
        tr.castVote(id, true);
        vm.expectRevert(CommunityTreasury.AlreadyVoted.selector);
        tr.castVote(id, true);
        tr.unlock(10_000_000 ether);
        token.transfer(bob, 10_000_000 ether);
        vm.stopPrank();
        _lock(bob, 10_000_000 ether);
        vm.prank(bob);
        vm.expectRevert(CommunityTreasury.NoWeight.selector);
        tr.castVote(id, true);
        assertEq(tr.getProposal(id).forVotes, 10_000_000 ether);
    }

    /// The creator's own wallets: the creator and every declared insider cannot lock, so cannot vote.
    function test_attack_creatorAndInsidersCannotVote() public {
        vm.startPrank(creator);
        token.approve(address(tr), 1 ether);
        vm.expectRevert(CommunityTreasury.NoVotingRights.selector);
        tr.lock(1 ether);
        vm.stopPrank();
        vm.startPrank(burner1);
        token.approve(address(tr), 1 ether);
        vm.expectRevert(CommunityTreasury.NoVotingRights.selector);
        tr.lock(1 ether);
        vm.stopPrank();
        // insiders can be added later (append-only) but never removed
        address[] memory more = new address[](1);
        more[0] = makeAddr("burner3");
        vm.prank(creator);
        tr.addInsiders(more);
        assertTrue(tr.isInsider(more[0]));
        // a wallet already holding a live lock cannot be retro-barred (it must be disclosed instead)
        _lock(bob, 1 ether);
        more[0] = bob;
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.BadInsider.selector);
        tr.addInsiders(more);
        // the treasury's own tokens never vote: with only the bundle in the contract, no one has weight
        uint256 id = _proposeSell(1 ether, 1);
        _toActive(id);
        vm.prank(address(tr));
        vm.expectRevert(CommunityTreasury.NoWeight.selector);
        tr.castVote(id, true);
    }

    function test_attack_spendCapPerProposal() public {
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.OverSpendCap.selector);
        tr.propose(CommunityTreasury.Kind.SellTokens, 25_000_001 ether, 1, payee, "dump it all");
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.BadAmount.selector);
        tr.propose(CommunityTreasury.Kind.SendUsdc, 1, 0, payee, "no usdc yet");
        // two 25% proposals passed in parallel: the second is re-capped against what is left at execution
        _lock(alice, 40_000_000 ether);
        uint256 a = _proposeSell(25_000_000 ether, 1);
        vm.prank(creator);
        uint256 b = tr.propose(CommunityTreasury.Kind.SendTokens, 25_000_000 ether, 0, payee, "second");
        _toActive(b);
        vm.startPrank(alice);
        tr.castVote(a, true);
        tr.castVote(b, true);
        vm.stopPrank();
        _toExecutable(b);
        tr.execute(a); // 75M left, cap now 18.75M
        vm.expectRevert(CommunityTreasury.OverSpendCap.selector);
        tr.execute(b);
    }

    function test_attack_saleWithoutPriceFloorRefused() public {
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.Slippage.selector);
        tr.propose(CommunityTreasury.Kind.SellTokens, 1 ether, 0, payee, "no floor");
    }

    function test_badPayeesRefused() public {
        vm.startPrank(creator);
        vm.expectRevert(CommunityTreasury.BadPayee.selector);
        tr.propose(CommunityTreasury.Kind.SendTokens, 1 ether, 0, address(0), "x");
        vm.expectRevert(CommunityTreasury.BadPayee.selector);
        tr.propose(CommunityTreasury.Kind.SendTokens, 1 ether, 0, address(tr), "x");
        vm.expectRevert(CommunityTreasury.BadPayee.selector);
        tr.propose(CommunityTreasury.Kind.SendTokens, 1 ether, 0, address(token), "x");
        vm.stopPrank();
    }

    function test_proposalThreshold() public {
        _lock(carol, 1_000_000 ether); // 0.1% < 0.5%
        vm.prank(carol);
        vm.expectRevert(CommunityTreasury.BelowThreshold.selector);
        tr.propose(CommunityTreasury.Kind.SendTokens, 1 ether, 0, carol, "me");
        _lock(bob, 5_000_000 ether); // 0.5%
        vm.prank(bob);
        tr.propose(CommunityTreasury.Kind.SendTokens, 1 ether, 0, bob, "bounty");
    }

    // ── cancel ──────────────────────────────────────────────────────────────────────────

    function test_cancel_byProposerEvenWhenQueued() public {
        _lock(alice, 40_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 1);
        _toActive(id);
        vm.prank(alice);
        tr.castVote(id, true);
        vm.warp(tr.getProposal(id).voteEnd + 1); // queued in the timelock
        vm.prank(alice);
        vm.expectRevert(CommunityTreasury.Auth.selector); // only the proposer can cancel a creator proposal
        tr.cancel(id);
        vm.prank(creator);
        tr.cancel(id);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Canceled));
        _toExecutable(id);
        vm.expectRevert(CommunityTreasury.WrongState.selector);
        tr.execute(id);
    }

    function test_cancel_anyoneWhenProposerDropsBelowThreshold() public {
        _lock(bob, 5_000_000 ether);
        vm.warp(block.timestamp + 4 days); // bob's lock is withdrawable from here
        vm.prank(bob);
        uint256 id = tr.propose(CommunityTreasury.Kind.SendTokens, 1 ether, 0, bob, "bounty");
        vm.prank(alice);
        vm.expectRevert(CommunityTreasury.Auth.selector);
        tr.cancel(id);
        vm.prank(bob);
        tr.unlock(1 ether);
        vm.prank(alice);
        tr.cancel(id);
        assertEq(uint8(tr.state(id)), uint8(CommunityTreasury.State.Canceled));
    }

    // ── dividends ───────────────────────────────────────────────────────────────────────

    function test_dividends_splitBetweenTreasuryAndLockers() public {
        token.mint(alice, 40_000_000 ether);
        _lock(alice, 100_000_000 ether); // treasury basis = 100M own + 100M locked
        vault.accrue(address(tr), 1_000e6, 2_000 ether);
        tr.harvest();
        assertEq(tr.ownedUsdc(), 500e6);
        assertEq(tr.ownedTokens(), BUNDLE + 1_000 ether);
        (uint256 q, uint256 t) = tr.rewardsOf(alice);
        assertEq(q, 500e6);
        assertEq(t, 1_000 ether);
        vm.prank(alice);
        tr.claimRewards();
        assertEq(usdc.balanceOf(alice), 500e6);
        assertEq(token.balanceOf(alice), 1_000 ether);
        // a SendUsdc proposal can never touch lockers' unclaimed USDC
        _lock(bob, 5_000_000 ether);
        vault.accrue(address(tr), 1_000e6, 0);
        tr.harvest();
        uint256 own = tr.ownedUsdc();
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.BadAmount.selector);
        tr.propose(CommunityTreasury.Kind.SendUsdc, own + 1, 0, payee, "too much");
    }

    function test_dividends_brokenVaultNeverBlocks() public {
        vault.setBroken(true);
        _lock(alice, 40_000_000 ether);
        uint256 id = _proposeSell(20_000_000 ether, 1);
        _toActive(id);
        vm.prank(alice);
        tr.castVote(id, true);
        _toExecutable(id);
        tr.execute(id);
        vm.warp(block.timestamp + 10 days);
        vm.prank(alice);
        tr.unlock(40_000_000 ether);
    }

    function test_unboundTreasuryRefusesEverything() public {
        vm.prank(creator);
        CommunityTreasury p = CommunityTreasury(factory.create(address(launcher), address(0), _cfg(), _disc(), _insiders()));
        vm.prank(alice);
        vm.expectRevert(CommunityTreasury.NotBound.selector);
        p.lock(1);
        vm.prank(creator);
        vm.expectRevert(CommunityTreasury.NotBound.selector);
        p.propose(CommunityTreasury.Kind.SendTokens, 1, 0, payee, "x");
    }
}
