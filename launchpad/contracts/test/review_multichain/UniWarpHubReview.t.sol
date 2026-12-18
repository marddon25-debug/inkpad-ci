// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {UniWarpHub} from "../../src/crosschain/UniWarpHub.sol";

interface IWarp {
    function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) external payable returns (bytes32);
    function handle(uint32 origin, bytes32 sender, bytes calldata message) external payable;
    function routers(uint32 domain) external view returns (bytes32);
    function owner() external view returns (address);
    function totalSupply() external view returns (uint256);
}

/// Minimal Hyperlane Mailbox: localDomain + a dispatch that records the body; everything else returns a zero word.
contract MockMailbox {
    uint32 public immutable localDomain;
    bytes public lastBody;
    uint32 public lastDest;

    constructor(uint32 d) {
        localDomain = d;
    }

    function dispatch(uint32 dest, bytes32, bytes calldata body, bytes calldata, address) external payable returns (bytes32) {
        lastDest = dest;
        lastBody = body;
        return bytes32(uint256(1));
    }

    fallback() external payable {
        assembly {
            mstore(0, 0)
            return(0, 32)
        }
    }
}

contract PlainToken is ERC20 {
    constructor() ERC20("Plain", "PLN") {
        _mint(msg.sender, 1_000_000e18);
    }
}

/// 1% fee on every transfer (burned).
contract FeeToken is ERC20 {
    constructor() ERC20("Fee", "FEE") {
        _mint(msg.sender, 1_000_000e18);
    }

    function _update(address from, address to, uint256 v) internal override {
        if (from != address(0) && to != address(0)) {
            uint256 fee = v / 100;
            super._update(from, address(0), fee);
            v -= fee;
        }
        super._update(from, to, v);
    }
}

contract UniWarpHubReviewTest is Test {
    bytes collateralCode;
    bytes syntheticCode;
    UniWarpHub hub;
    uint32[] doms;
    address[] boxes;
    address creator = address(0xC0FFEE);
    address attacker = address(0xBAD);

    function setUp() public {
        vm.setEvmVersion("cancun");
        collateralCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        syntheticCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20.hex"));
        uint32[10] memory ids = [uint32(1), 10, 56, 137, 143, 4663, 5042, 8453, 42161, 43114];
        for (uint256 i; i < 10; ++i) {
            doms.push(ids[i]);
            boxes.push(address(new MockMailbox(ids[i])));
        }
        hub = new UniWarpHub(doms, boxes, keccak256(collateralCode), keccak256(syntheticCode));
    }

    function _spec(uint32 home, address token, uint32[] memory evm, UniWarpHub.Remote[] memory ext)
        internal
        view
        returns (UniWarpHub.RouteSpec memory s)
    {
        s.home = home;
        s.homeToken = bytes32(uint256(uint160(token)));
        s.deployer = creator;
        s.name = ERC20(token).name();
        s.symbol = ERC20(token).symbol();
        s.decimals = ERC20(token).decimals();
        s.evm = evm;
        s.ext = ext;
    }

    function _two(uint32 a, uint32 b) internal pure returns (uint32[] memory x) {
        x = new uint32[](2);
        (x[0], x[1]) = (a, b);
    }

    /// F1: the creator's exact spec can be front-run on the home chain. The route is then recorded with the attacker as
    /// deployer forever, and the creator's own call reverts AlreadyDeployed - so the app's canonical rule
    /// (home deployer == token creator) can never be satisfied for that spec, and every retry can be copied the same way.
    function test_F1_creatorCanonicalRouteCanBeFrontRun() public {
        vm.chainId(5042);
        vm.prank(creator);
        PlainToken t = new PlainToken();
        UniWarpHub.RouteSpec memory s = _spec(5042, address(t), _two(56, 5042), new UniWarpHub.Remote[](0));

        vm.prank(attacker); // copies the creator's pending calldata
        vm.expectRevert(UniWarpHub.NotDeployer.selector);
        hub.deployRoute(collateralCode, syntheticCode, s);

        vm.prank(creator);
        (bool ok,) = address(hub).call(abi.encodeCall(UniWarpHub.deployRoute, (collateralCode, syntheticCode, s)));
        bytes32 salt = hub.saltOf(s);
        // correct behaviour: the creator can still own the canonical route of their own spec
        assertTrue(ok && hub.deployerOf(salt) == creator, "creator's canonical route squatted by a front-runner");
    }

    /// F2 (known limit, mitigated by policy): a fee-on-transfer home token locks amount - fee while the message mints
    /// the full amount remotely. The hub cannot detect such tokens, so the NatSpec now scopes the supply promise and the
    /// app only offers routes for UniPad launch tokens (tax on pool trades only). This pins the behaviour.
    function test_F2_feeOnTransferHomeInflatesRemoteSupply_knownLimit() public {
        vm.chainId(5042);
        vm.prank(creator);
        FeeToken t = new FeeToken();
        UniWarpHub.RouteSpec memory s = _spec(5042, address(t), _two(56, 5042), new UniWarpHub.Remote[](0));
        vm.prank(creator);
        address home = hub.deployRoute(collateralCode, syntheticCode, s);
        vm.chainId(56);
        address remote = hub.deployRoute(collateralCode, syntheticCode, s);

        vm.chainId(5042);
        vm.startPrank(creator);
        t.approve(home, 1000e18);
        IWarp(home).transferRemote(56, bytes32(uint256(uint160(creator))), 1000e18);
        vm.stopPrank();
        uint256 locked = t.balanceOf(home);
        bytes memory body = MockMailbox(payable(hub.mailboxOf(5042))).lastBody();

        vm.chainId(56);
        vm.prank(hub.mailboxOf(56));
        IWarp(remote).handle(5042, bytes32(uint256(uint160(home))), body);
        assertGt(IWarp(remote).totalSupply(), locked, "fee-on-transfer home tokens break supply equality (why the app restricts home tokens)");
    }

    /// Worst case gas: 10 EVM members + 6 ext = 16 on the home chain, against Arc's 2^24 per-tx cap.
    function test_gas_sixteenMembersHome() public {
        vm.chainId(5042);
        vm.prank(creator);
        PlainToken t = new PlainToken();
        UniWarpHub.Remote[] memory ext = new UniWarpHub.Remote[](6);
        for (uint256 i; i < 6; ++i) {
            ext[i] = UniWarpHub.Remote({domain: uint32(1_000_000 + i), router: bytes32(i + 1), gas: 2_000_000});
        }
        UniWarpHub.RouteSpec memory s = _spec(5042, address(t), doms, ext);
        vm.prank(creator);
        uint256 g = gasleft();
        address r = hub.deployRoute(collateralCode, syntheticCode, s);
        g -= gasleft();
        emit log_named_uint("deployRoute gas, home, 16 members (execution only)", g);
        assertEq(IWarp(r).owner(), address(0));
        assertLt(g + 16 * (collateralCode.length + syntheticCode.length), 1 << 24, "over Arc 2^24 cap");
        vm.chainId(1);
        g = gasleft();
        hub.deployRoute(collateralCode, syntheticCode, s);
        emit log_named_uint("deployRoute gas, remote, 16 members (execution only)", gasleft() > 0 ? g - gasleft() : 0);
    }
}
