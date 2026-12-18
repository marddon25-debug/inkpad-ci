// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Test.sol";

import {Launchpad} from "../../src/Launchpad.sol";
import {DaoLaunchRouter} from "../../src/dao/DaoLaunchRouter.sol";
import {VaultFactory} from "../../src/VaultFactory.sol";
import {MockERC20} from "../../src/mocks/MockERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";

import {PadToken} from "../../src/dao/PadToken.sol";
import {DaoStaking} from "../../src/dao/DaoStaking.sol";
import {PadGovernor} from "../../src/dao/PadGovernor.sol";
import {FeeRouter} from "../../src/dao/FeeRouter.sol";
import {ReferralRegistry} from "../../src/dao/ReferralRegistry.sol";
import {EpochDistributor} from "../../src/dao/EpochDistributor.sol";
import {Guardian, IEpochVeto} from "../../src/dao/Guardian.sol";

/// The whole DAO launchpad, wired the way script/DeployDaoPad.s.sol wires it, on a local
/// Uniswap v3 factory with a 6-decimal USDC stand-in (Arc's base). Every ownership ends at
/// the timelock and the deployer keeps nothing.
abstract contract DaoFixture is Test {
    uint256 constant DL = type(uint256).max;
    uint256 constant SUPPLY = 1_000_000_000e18;

    IERC20 usdc;
    Launchpad pad;
    DaoLaunchRouter router;
    PadToken padToken;
    DaoStaking staking;
    PadGovernor governor;
    TimelockController timelock;
    FeeRouter fees;
    ReferralRegistry refs;
    EpochDistributor epochs;
    Guardian guardianC; // the contract holding CANCELLER; `guardian` is its signer

    address guardian = makeAddr("guardian");
    address poster = makeAddr("poster");
    address creator = makeAddr("creator");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address community = makeAddr("communityReserve");

    function _split() internal pure returns (FeeRouter.Split memory) {
        // creator 30% · holders 20% · referrer 10% · airdrop 5% · stakers 20% · treasury 15%
        return FeeRouter.Split(3000, 2000, 1000, 500, 2000, 1500);
    }

    function setUp() public virtual {
        // Foundry starts at timestamp 1, which TimelockController reserves as its DONE marker.
        vm.warp(1_760_000_000);
        usdc = _makeUsdc();
        address factory = deployCode("UniswapV3Factory.sol:UniswapV3Factory");

        // ── governance shell: timelock starts at delay 0 with this contract as bootstrap admin
        address[] memory none = new address[](0);
        address[] memory anyone = new address[](1); // executor role open to everyone
        timelock = new TimelockController(0, none, anyone, address(this));
        timelock.grantRole(timelock.PROPOSER_ROLE(), address(this));

        address[] memory to = new address[](2);
        uint256[] memory amts = new uint256[](2);
        to[0] = address(timelock);
        amts[0] = 600_000_000e18; // DAO treasury (vesting wallets in the real deploy)
        to[1] = community;
        amts[1] = 400_000_000e18;
        padToken = new PadToken("Pad", "ARCP", to, amts);

        staking = new DaoStaking(IERC20(address(padToken)), usdc, 7 days, address(this), "Staked Pad", "stARCP");
        governor = new PadGovernor(IVotes(address(staking)), timelock, 1 days, 5 days, 1_000_000e18, 4, 1 days, 10_000_000e18);

        fees = new FeeRouter(address(this), address(timelock), _split());
        refs = new ReferralRegistry();
        epochs = new EpochDistributor(address(fees), address(this), poster, address(0));
        guardianC = new Guardian(timelock, IEpochVeto(address(epochs)), guardian, uint64(block.timestamp + 365 days));
        epochs.setRoles(poster, address(guardianC));
        fees.setWiring(address(refs), address(staking), address(timelock), address(epochs));
        staking.setRewardsDistributor(address(fees));

        // ── the pad: 1% trade fee, paid to the FeeRouter
        pad = new Launchpad(factory, address(usdc), address(fees), 100, 0, 5000, address(new VaultFactory()), 1_000e6);
        router = new DaoLaunchRouter(factory, address(usdc), pad.FEE_TIER(), address(pad));
        pad.setRouter(address(router));
        pad.setTokenFeeBps(0); // the 1% router fee IS the platform fee on this pad
        fees.setCollector(address(router), true);

        // ── hand everything to the timelock
        fees.transferOwnership(address(timelock));
        staking.transferOwnership(address(timelock));
        epochs.transferOwnership(address(timelock));
        pad.transferAdmin(address(timelock));
        pad.locker().transferOwnership(address(timelock));

        address[] memory targets = new address[](6);
        bytes[] memory datas = new bytes[](6);
        targets[0] = address(fees);
        targets[1] = address(staking);
        targets[2] = address(epochs);
        targets[3] = address(pad.locker());
        for (uint256 i; i < 4; ++i) datas[i] = abi.encodeWithSignature("acceptOwnership()");
        targets[4] = address(timelock);
        datas[4] = abi.encodeCall(TimelockController.updateDelay, (2 days));
        targets[5] = address(timelock);
        datas[5] = abi.encodeCall(timelock.grantRole, (timelock.PROPOSER_ROLE(), address(governor)));
        uint256[] memory vals = new uint256[](6);
        timelock.scheduleBatch(targets, vals, datas, 0, 0, 0);
        timelock.executeBatch(targets, vals, datas, 0, 0);

        timelock.grantRole(timelock.CANCELLER_ROLE(), address(governor));
        timelock.grantRole(timelock.CANCELLER_ROLE(), address(guardianC));
        timelock.revokeRole(timelock.PROPOSER_ROLE(), address(this));
        timelock.revokeRole(timelock.CANCELLER_ROLE(), address(this));
        timelock.renounceRole(timelock.DEFAULT_ADMIN_ROLE(), address(this));
    }

    // ───────── helpers ─────────

    /// The quote asset. Overridden by the blocklist suite with a USDC-style token that can
    /// refuse addresses; anything returned must expose `mint(address,uint256)`.
    function _makeUsdc() internal virtual returns (IERC20) {
        return IERC20(address(new MockERC20("USD Coin", "USDC", 6, 0)));
    }

    function _fund(address who, uint256 amt) internal {
        MockERC20(address(usdc)).mint(who, amt);
        vm.startPrank(who);
        usdc.approve(address(pad), type(uint256).max);
        usdc.approve(address(router), type(uint256).max);
        vm.stopPrank();
    }

    function _launch() internal returns (address token) {
        Launchpad.LaunchParams memory p = Launchpad.LaunchParams(
            "Meme", "MEME", "u", Launchpad.Mode.V3LP, Launchpad.Category.MEME, 0, Launchpad.LpMode.LOCK, 0, 0,
            address(0), 0, 0, 0, address(0)
        );
        _fund(creator, 0);
        vm.prank(creator);
        token = pad.launch(p);
    }

    function _buy(address who, address token, uint256 usdcIn) internal returns (uint256 got) {
        _fund(who, usdcIn);
        vm.prank(who);
        got = router.buy(token, usdcIn, 0, who, DL);
    }

    function _sell(address who, address token, uint256 amt) internal returns (uint256 out) {
        vm.startPrank(who);
        IERC20(token).approve(address(router), amt);
        out = router.sell(token, amt, 0, who, DL);
        vm.stopPrank();
    }

    function _stake(address who, uint256 amt) internal {
        vm.prank(community);
        padToken.transfer(who, amt);
        vm.startPrank(who);
        padToken.approve(address(staking), amt);
        staking.stake(amt);
        vm.stopPrank();
    }

    /// FeeRouter must always hold at least everything it has booked.
    function _assertSolvent() internal view {
        assertGe(usdc.balanceOf(address(fees)), fees.owed(address(usdc)), "FeeRouter insolvent");
    }

    function _hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    function _leaf(address account, uint256 amount) internal pure returns (bytes32) {
        return keccak256(bytes.concat(keccak256(abi.encode(account, amount))));
    }
}
