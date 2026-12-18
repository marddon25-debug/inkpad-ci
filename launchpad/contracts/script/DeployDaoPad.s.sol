// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {TimelockController} from "@openzeppelin/contracts/governance/TimelockController.sol";
import {IVotes} from "@openzeppelin/contracts/governance/utils/IVotes.sol";

import {Launchpad} from "../src/Launchpad.sol";
import {DaoLaunchRouter} from "../src/dao/DaoLaunchRouter.sol";
import {VaultFactory} from "../src/VaultFactory.sol";
import {CommunityPool} from "../src/CommunityPool.sol";
import {PadToken} from "../src/dao/PadToken.sol";
import {DaoStaking} from "../src/dao/DaoStaking.sol";
import {PadGovernor} from "../src/dao/PadGovernor.sol";
import {FeeRouter} from "../src/dao/FeeRouter.sol";
import {ReferralRegistry} from "../src/dao/ReferralRegistry.sol";
import {EpochDistributor} from "../src/dao/EpochDistributor.sol";
import {Guardian, IEpochVeto} from "../src/dao/Guardian.sol";

interface IV3FactoryOwner {
    function owner() external view returns (address);
    function setOwner(address) external;
}

/// @title DeployDaoPad
/// @notice The DAO launchpad in ONE broadcast: platform token + vesting, staking, governor,
/// timelock, FeeRouter, referral registry, epoch distributor, and a NEW pad whose
/// `feeRecipient` is the FeeRouter (it is immutable on the pad, which is why an existing pad
/// cannot be converted). At the end the deployer holds NO role: the timelock owns the pad,
/// the locker, the FeeRouter, staking and the distributor, and only the governor can
/// propose to it.
///
/// ROLES THAT MUST BE INDEPENDENT. The epoch POSTER publishes Merkle roots; the GUARDIAN signer
/// is the only party fast enough to veto a bad one inside the 24-hour window. If one key holds
/// both, it can post a root paying itself every holder and airdrop pool. So on mainnet this
/// script REFUSES unless GUARDIAN, EPOCH_POSTER and LIQUIDITY_WALLET are all set, all different,
/// and none is the deployer. On testnets the defaults fall back to the deployer, with a warning.
///
/// Arc testnet (no canonical Uniswap v3 there, so the script brings its own factory):
///   forge script script/DeployDaoPad.s.sol --rpc-url https://rpc.testnet.arc.io \
///     --private-key $PK --broadcast --slow --skip 'lib/v3-core/**' --skip 'src/vendor/**'
///
/// Arc mainnet additionally needs DAO_MAINNET_ACK="DEPLOY PAD DAO MAINNET 5042".
contract DeployDaoPad is Script {
    uint256 constant ARC_MAINNET = 5042;
    uint256 constant ARC_TESTNET = 5042002;
    address constant ARC_USDC = 0x3600000000000000000000000000000000000000;
    address constant ARC_V3_FACTORY = 0xf0db7b58379503491d857dB50AC9ece64c653918;

    uint256 constant SUPPLY = 1_000_000_000e18;

    struct Out {
        address factory;
        address base;
        PadToken token;
        DaoStaking staking;
        PadGovernor governor;
        TimelockController timelock;
        FeeRouter fees;
        ReferralRegistry refs;
        EpochDistributor epochs;
        Launchpad pad;
        DaoLaunchRouter router;
        uint256 block_;
        Guardian guardian;
        bool selfFactory;
    }

    Out o;
    address deployer;
    address guardian;
    address poster;
    address liquidity;

    function run() external {
        uint256 pk = vm.envUint("PRIVATE_KEY");
        deployer = vm.addr(pk);
        guardian = vm.envOr("GUARDIAN", deployer);
        poster = vm.envOr("EPOCH_POSTER", deployer);
        liquidity = vm.envOr("LIQUIDITY_WALLET", deployer);
        bool mainnet = block.chainid == ARC_MAINNET || vm.envOr("MAINNET", false);
        if (block.chainid == ARC_MAINNET) {
            require(
                keccak256(bytes(vm.envOr("DAO_MAINNET_ACK", string("")))) == keccak256("DEPLOY PAD DAO MAINNET 5042"),
                "mainnet needs DAO_MAINNET_ACK"
            );
        }
        checkRoles(mainnet, deployer, guardian, poster, liquidity);
        if (!mainnet && guardian == poster) console2.log("WARNING: guardian == epoch poster - acceptable on a testnet only");
        bool arc = block.chainid == ARC_MAINNET || block.chainid == ARC_TESTNET;
        o.base = vm.envOr("BASE_ASSET", arc ? ARC_USDC : address(0));
        require(o.base != address(0), "BASE_ASSET required off Arc");
        o.factory = vm.envOr("V3_FACTORY", block.chainid == ARC_MAINNET ? ARC_V3_FACTORY : address(0));

        vm.startBroadcast(pk);
        o.block_ = block.number;
        if (o.factory == address(0)) {
            require(block.chainid != ARC_MAINNET, "never self-deploy a factory on mainnet");
            o.factory = deployCode("UniswapV3Factory.sol:UniswapV3Factory");
            o.selfFactory = true; // its owner can switch on protocol fees: handed to the timelock below
        }
        _governance();
        _pad();
        _handover();
        vm.stopBroadcast();

        _postconditions();
        _write();
    }

    /// Pure so it can be tested without touching process env (forge runs tests in parallel).
    function checkRoles(bool mainnet, address deployer_, address guardian_, address poster_, address liquidity_)
        public
        pure
    {
        if (!mainnet) return;
        require(
            guardian_ != deployer_ && poster_ != deployer_ && liquidity_ != deployer_,
            "mainnet: roles must not be the deployer"
        );
        require(guardian_ != poster_, "mainnet: guardian and epoch poster must be different keys");
        require(liquidity_ != guardian_ && liquidity_ != poster_, "mainnet: liquidity wallet must be its own key");
    }

    function _governance() internal {
        address[] memory none = new address[](0);
        address[] memory anyone = new address[](1);
        o.timelock = new TimelockController(0, none, anyone, deployer);
        o.timelock.grantRole(o.timelock.PROPOSER_ROLE(), deployer);

        // ── supply: NO allocations, NO vesting. The whole fixed supply is minted to ONE wallet
        // (LIQUIDITY_WALLET) and is fully available at launch, to be put into the market from
        // there. The DAO treasury is funded by the fee split, not by a token allocation.
        address[] memory to = new address[](1);
        uint256[] memory amts = new uint256[](1);
        to[0] = liquidity;
        amts[0] = SUPPLY;
        o.token = new PadToken(vm.envOr("TOKEN_NAME", string("Pad")), vm.envOr("TOKEN_SYMBOL", string("ARCP")), to, amts);

        o.staking = new DaoStaking(
            IERC20(address(o.token)),
            IERC20(o.base),
            vm.envOr("UNSTAKE_COOLDOWN", uint256(7 days)),
            deployer,
            string.concat("Staked ", o.token.name()),
            string.concat("st", o.token.symbol())
        );
        o.governor = new PadGovernor(
            IVotes(address(o.staking)),
            o.timelock,
            uint48(vm.envOr("VOTING_DELAY", uint256(1 days))),
            uint32(vm.envOr("VOTING_PERIOD", uint256(5 days))),
            vm.envOr("PROPOSAL_THRESHOLD", uint256(1_000_000e18)), // 0.1% of supply, staked
            vm.envOr("QUORUM_PERCENT", uint256(4)), // of STAKED supply at the snapshot
            uint48(vm.envOr("LATE_QUORUM_EXTENSION", uint256(1 days))),
            vm.envOr("MIN_QUORUM", uint256(10_000_000e18)) // absolute floor: 1% of supply
        );

        // creator 30 · holders 20 · referrer 10 · airdrop 5 · stakers 20 · treasury 15
        o.fees = new FeeRouter(deployer, address(o.timelock), FeeRouter.Split(3000, 2000, 1000, 500, 2000, 1500));
        o.refs = new ReferralRegistry();
        o.epochs = new EpochDistributor(address(o.fees), deployer, poster, address(0));
        o.guardian = new Guardian(
            o.timelock, IEpochVeto(address(o.epochs)), guardian, uint64(block.timestamp + vm.envOr("GUARDIAN_TERM", uint256(365 days)))
        );
        o.epochs.setRoles(poster, address(o.guardian));
        o.fees.setWiring(address(o.refs), address(o.staking), address(o.timelock), address(o.epochs));
        o.staking.setRewardsDistributor(address(o.fees));
    }

    function _pad() internal {
        o.pad = new Launchpad(
            o.factory,
            o.base,
            address(o.fees),
            100, // 1% - the whole platform fee, split by the FeeRouter
            0,
            uint16(vm.envOr("CREATOR_LP_FEE_BPS", uint256(5000))),
            address(new VaultFactory()),
            vm.envOr("MIN_CURVE_VIRTUAL_BASE", uint256(1_000e6))
        );
        o.router = new DaoLaunchRouter(o.factory, o.base, o.pad.FEE_TIER(), address(o.pad));
        require(o.router.feeCollector(), "router did not detect the FeeRouter");
        require(o.router.platformFeeBps() == 100, "router fee is not 1%");
        o.pad.setRouter(address(o.router));
        o.pad.setTokenFeeBps(0); // the router's 1% IS the platform fee on this pad
        o.pad.locker().setCommunityImpl(address(new CommunityPool()));
        o.fees.setCollector(address(o.router), true);
    }

    function _handover() internal {
        TimelockController t = o.timelock;
        o.fees.transferOwnership(address(t));
        o.staking.transferOwnership(address(t));
        o.epochs.transferOwnership(address(t));
        o.pad.locker().transferOwnership(address(t));
        o.pad.transferAdmin(address(t));

        // accept the 2-step ownerships and raise the delay, as the timelock itself
        address[] memory targets = new address[](6);
        bytes[] memory datas = new bytes[](6);
        targets[0] = address(o.fees);
        targets[1] = address(o.staking);
        targets[2] = address(o.epochs);
        targets[3] = address(o.pad.locker());
        for (uint256 i; i < 4; ++i) datas[i] = abi.encodeWithSignature("acceptOwnership()");
        targets[4] = address(t);
        datas[4] = abi.encodeCall(TimelockController.updateDelay, (vm.envOr("TIMELOCK_DELAY", uint256(2 days))));
        targets[5] = address(t);
        datas[5] = abi.encodeCall(t.grantRole, (t.PROPOSER_ROLE(), address(o.governor)));
        uint256[] memory vals = new uint256[](6);
        bytes32 salt = keccak256("pad-dao-bootstrap");
        t.scheduleBatch(targets, vals, datas, 0, salt, 0);
        t.executeBatch(targets, vals, datas, 0, salt);

        if (o.selfFactory) IV3FactoryOwner(o.factory).setOwner(address(t));
        t.grantRole(t.CANCELLER_ROLE(), address(o.governor));
        t.grantRole(t.CANCELLER_ROLE(), address(o.guardian)); // the guardian CONTRACT, never a raw key
        t.revokeRole(t.PROPOSER_ROLE(), deployer);
        t.renounceRole(t.DEFAULT_ADMIN_ROLE(), deployer);
    }

    function _postconditions() internal view {
        TimelockController t = o.timelock;
        require(o.fees.owner() == address(t), "fees owner");
        require(o.staking.owner() == address(t), "staking owner");
        require(o.epochs.owner() == address(t), "epochs owner");
        require(o.pad.locker().owner() == address(t), "locker owner");
        require(o.pad.admin() == address(t), "pad admin");
        require(!t.hasRole(t.DEFAULT_ADMIN_ROLE(), deployer), "deployer still timelock admin");
        require(!t.hasRole(t.PROPOSER_ROLE(), deployer), "deployer still proposer");
        require(!t.hasRole(t.CANCELLER_ROLE(), deployer), "deployer can cancel");
        require(!t.hasRole(t.CANCELLER_ROLE(), guardian), "raw guardian key can cancel");
        require(o.epochs.guardian() == address(o.guardian) && o.epochs.poster() == poster, "epoch roles");
        require(o.guardian.signer() == guardian && o.guardian.sunset() > block.timestamp, "guardian");
        if (o.selfFactory) require(IV3FactoryOwner(o.factory).owner() == address(t), "factory owner");
        require(t.hasRole(t.PROPOSER_ROLE(), address(o.governor)), "governor cannot propose");
        require(t.getMinDelay() >= 1 hours, "timelock delay");
        require(o.token.totalSupply() == SUPPLY, "supply");
        require(o.router.platformRecipient() == address(o.fees), "fee recipient");
        require(o.pad.tokenFeeBps() == 0, "token fee");
    }

    function _write() internal {
        string memory k = "dao";
        vm.serializeUint(k, "chainId", block.chainid);
        vm.serializeUint(k, "fromBlock", o.block_);
        vm.serializeAddress(k, "factory", o.factory);
        vm.serializeAddress(k, "base", o.base);
        vm.serializeAddress(k, "padToken", address(o.token));
        vm.serializeAddress(k, "staking", address(o.staking));
        vm.serializeAddress(k, "governor", address(o.governor));
        vm.serializeAddress(k, "timelock", address(o.timelock));
        vm.serializeAddress(k, "feeRouter", address(o.fees));
        vm.serializeAddress(k, "referrals", address(o.refs));
        vm.serializeAddress(k, "epochDistributor", address(o.epochs));
        vm.serializeAddress(k, "launchpad", address(o.pad));
        vm.serializeAddress(k, "router", address(o.router));
        vm.serializeAddress(k, "locker", address(o.pad.locker()));
        vm.serializeAddress(k, "supplyWallet", liquidity);
        vm.serializeAddress(k, "guardian", address(o.guardian));
        vm.serializeAddress(k, "guardianSigner", guardian);
        vm.serializeAddress(k, "deployer", deployer);
        string memory json = vm.serializeAddress(k, "epochPoster", poster);
        string memory path = string.concat("deployments/dao-", vm.toString(block.chainid), ".json");
        vm.writeJson(json, path);
        console2.log("wrote", path);
        console2.log("launchpad ", address(o.pad));
        console2.log("router    ", address(o.router));
        console2.log("feeRouter ", address(o.fees));
        console2.log("governor  ", address(o.governor));
        console2.log("timelock  ", address(o.timelock));
        console2.log("padToken  ", address(o.token));
    }
}
