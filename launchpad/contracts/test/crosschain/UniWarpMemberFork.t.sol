// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {UniWarpHub} from "../../src/crosschain/UniWarpHub.sol";
import {UniWarpMember} from "../../src/crosschain/UniWarpMember.sol";

interface IMemberWarp {
    function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) external payable returns (bytes32);
    function quoteGasPayment(uint32 destination) external view returns (uint256);
    function routers(uint32 domain) external view returns (bytes32);
    function owner() external view returns (address);
    function handle(uint32 origin, bytes32 sender, bytes calldata message) external payable;
    function destinationGas(uint32 domain) external view returns (uint256);
    function enrollRemoteRouter(uint32 domain, bytes32 router) external;
    function domains() external view returns (uint32[] memory);
}

/// An Arc token's route with a HyperEVM member (UniWarpMember), on real forks of Arc and HyperEVM mainnet with each
/// chain's live Hyperlane Mailbox and Hyperlane's published router bytecode. The hub is NOT changed: HyperEVM joins as an
/// `ext` member whose router the spec names. Delivery is the Mailbox calling `handle` (what `process` does after the
/// default ISM verifies the validators' signatures: on chain, HyperEVM's default ISM routes origin 5042 and Arc's routes
/// origin 999, read 2026-11-03), so everything below the ISM is the production path. HyperEVM -> Elysium is Elysium's
/// canonical Orbit gateway (proven on the testnets: web/scripts/multichain-elysium-testnet.mjs).
contract UniWarpMemberForkTest is Test {
    address constant DETERMINISTIC_DEPLOYER = 0x4e59b44847b379578588920cA78FbF26c0B4956C;
    bytes32 constant HUB_SALT = keccak256("unipad.warphub.v1");
    uint32 constant ARC = 5042;
    uint32 constant BASE = 8453;
    uint32 constant HYPEREVM = 999;
    uint32 constant SOLANA = 1399811149;
    address constant HY_MAILBOX = 0x3a464f746D23Ab22155710f44dB16dcA53e0775E;
    /// A live UniPad Arc launch (LaunchToken).
    address constant ARC_TOKEN = 0xe0F742B41353476f6da17Cb32A27B9FBb6Dfa18B;

    bytes collateralCode;
    bytes syntheticCode;
    uint256 arcFork;
    uint256 hyFork;
    address user = address(0xA11CE);

    function setUp() public {
        collateralCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20Collateral.hex"));
        syntheticCode = vm.parseBytes(vm.readFile("crosschain/hyperlane/HypERC20.hex"));
        arcFork = vm.createFork(vm.envOr("ARC_FORK_RPC", string("https://arc.drpc.org")));
        hyFork = vm.createFork(vm.envOr("HYPEREVM_FORK_RPC", string("https://rpc.hyperliquid.xyz/evm")));
    }

    function _sel(uint256 id) internal {
        vm.selectFork(id);
        vm.setEvmVersion("cancun");
    }

    // The hub's served chains (ascending) and their Mailboxes (scripts/gen-uniwarp-hub.mjs MAINNET): HyperEVM is NOT
    // among them.
    function _cfg() internal pure returns (uint32[] memory d, address[] memory m) {
        d = new uint32[](10);
        m = new address[](10);
        (d[0], m[0]) = (1, 0xc005dc82818d67AF737725bD4bf75435d065D239);
        (d[1], m[1]) = (10, 0xd4C1905BB1D26BC93DAC913e13CaCC278CdCC80D);
        (d[2], m[2]) = (56, 0x2971b9Aec44bE4eb673DF1B88cDB57b96eefe8a4);
        (d[3], m[3]) = (137, 0x5d934f4e2f797775e53561bB72aca21ba36B96BB);
        (d[4], m[4]) = (143, 0x3a464f746D23Ab22155710f44dB16dcA53e0775E);
        (d[5], m[5]) = (4663, 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7);
        (d[6], m[6]) = (ARC, 0x7f50C5776722630a0024fAE05fDe8b47571D7B39);
        (d[7], m[7]) = (BASE, 0xeA87ae93Fa0019a82A727bfd3eBd1cFCa8f64f1D);
        (d[8], m[8]) = (42161, 0x979Ca5202784112f4738403dBec5D0F3B9daabB9);
        (d[9], m[9]) = (43114, 0xFf06aFcaABaDDd1fb08371f9ccA15D73D51FeBD6);
    }

    /// The hub at its usual address (the deterministic deployer, the same init code): on HyperEVM too, where it serves
    /// nothing but computes every served chain's router exactly as there.
    function _hub() internal returns (UniWarpHub h) {
        (uint32[] memory d, address[] memory m) = _cfg();
        bytes memory init = abi.encodePacked(type(UniWarpHub).creationCode, abi.encode(d, m, keccak256(collateralCode), keccak256(syntheticCode)));
        address predicted = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), DETERMINISTIC_DEPLOYER, HUB_SALT, keccak256(init))))));
        if (predicted.code.length == 0) {
            (bool ok,) = DETERMINISTIC_DEPLOYER.call(abi.encodePacked(HUB_SALT, init));
            require(ok && predicted.code.length != 0, "hub deploy");
        }
        return UniWarpHub(predicted);
    }

    function _member(UniWarpHub hub) internal returns (UniWarpMember m) {
        bytes32 salt = keccak256("unipad.warpmember.v1");
        bytes memory init = abi.encodePacked(type(UniWarpMember).creationCode, abi.encode(address(hub), HY_MAILBOX));
        address predicted = address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), DETERMINISTIC_DEPLOYER, salt, keccak256(init))))));
        if (predicted.code.length == 0) {
            (bool ok,) = DETERMINISTIC_DEPLOYER.call(abi.encodePacked(salt, init));
            require(ok && predicted.code.length != 0, "member deploy");
        }
        return UniWarpMember(predicted);
    }

    /// A deep copy (memory structs assigned with `=` alias each other).
    function _copy(UniWarpHub.RouteSpec memory s) internal pure returns (UniWarpHub.RouteSpec memory) {
        return abi.decode(abi.encode(s), (UniWarpHub.RouteSpec));
    }

    function _b32(address a) internal pure returns (bytes32) {
        return bytes32(uint256(uint160(a)));
    }

    /// Arc home + Base + Solana + the HyperEVM member, its router named from the member contract (salt ignores it).
    function _spec(UniWarpMember mem) internal view returns (UniWarpHub.RouteSpec memory s) {
        s.home = ARC;
        s.homeToken = _b32(ARC_TOKEN);
        s.deployer = address(this);
        s.name = IERC20Metadata(ARC_TOKEN).name();
        s.symbol = IERC20Metadata(ARC_TOKEN).symbol();
        s.decimals = IERC20Metadata(ARC_TOKEN).decimals();
        s.evm = new uint32[](2);
        (s.evm[0], s.evm[1]) = (ARC, BASE);
        s.ext = new UniWarpHub.Remote[](2);
        s.ext[0] = UniWarpHub.Remote({domain: HYPEREVM, router: bytes32(0), gas: 120_000});
        s.ext[1] = UniWarpHub.Remote({domain: SOLANA, router: keccak256("a solana warp program id"), gas: 300_000});
        if (address(mem) != address(0)) s.ext[0].router = _b32(mem.memberAddress(syntheticCode, s));
    }

    function test_arcToHyperEvm_roundTrip_withDerivedPeers() public {
        uint256 amount = 1_500e18;
        // ── HyperEVM first: the member contract and the router address the spec names ──
        _sel(hyFork);
        UniWarpHub hh = _hub();
        assertFalse(hh.serves(HYPEREVM), "HyperEVM is not a hub chain");
        UniWarpMember mem = _member(hh);
        // (the spec's metadata comes from Arc: read it there, build the spec, then name the member)
        _sel(arcFork);
        UniWarpHub.RouteSpec memory s0 = _spec(UniWarpMember(address(0)));
        _sel(hyFork);
        s0.ext[0].router = _b32(mem.memberAddress(syntheticCode, s0));
        UniWarpHub.RouteSpec memory s = s0;
        address hyR = address(uint160(uint256(s.ext[0].router)));
        assertEq(hyR.code.length, 0);

        // ── Arc: the home router enrolls the HyperEVM member, locks on the way out ──
        _sel(arcFork);
        UniWarpHub ha = _hub();
        assertEq(address(ha), address(hh), "the same hub address on Arc and HyperEVM");
        address arcR = ha.deployRoute(collateralCode, syntheticCode, s);
        address baseR = ha.routerAddress(collateralCode, syntheticCode, BASE, s);
        assertEq(IMemberWarp(arcR).routers(HYPEREVM), _b32(hyR), "Arc enrolled the named member");
        assertEq(IMemberWarp(arcR).destinationGas(HYPEREVM), 120_000);
        deal(ARC_TOKEN, user, amount);
        vm.deal(user, 10 ether);
        uint256 fee = IMemberWarp(arcR).quoteGasPayment(HYPEREVM);
        emit log_named_uint("Arc->HyperEVM interchain gas (USDC wei)", fee);
        assertGt(fee, 0, "Arc's hook prices delivery to HyperEVM");
        vm.startPrank(user);
        IERC20(ARC_TOKEN).approve(arcR, amount);
        IMemberWarp(arcR).transferRemote{value: fee}(HYPEREVM, _b32(user), amount);
        vm.stopPrank();
        assertEq(IERC20(ARC_TOKEN).balanceOf(arcR), amount, "locked on Arc");

        // ── HyperEVM: the member, peers derived from the spec, ownerless ──
        _sel(hyFork);
        uint256 g0 = gasleft();
        assertEq(mem.deployMember(collateralCode, syntheticCode, s), hyR);
        emit log_named_uint("deployMember gas (4 members)", g0 - gasleft());
        assertEq(IMemberWarp(hyR).owner(), address(0), "ownerless");
        assertEq(IMemberWarp(hyR).routers(ARC), _b32(arcR), "home router derived by the hub here");
        assertEq(IMemberWarp(hyR).routers(BASE), _b32(baseR));
        assertEq(IMemberWarp(hyR).routers(SOLANA), s.ext[1].router);
        assertEq(IMemberWarp(hyR).destinationGas(ARC), hh.GAS_TO_HOME());
        assertEq(IMemberWarp(hyR).domains().length, 3);
        assertEq(IERC20Metadata(hyR).symbol(), s.symbol);
        assertEq(IERC20Metadata(hyR).decimals(), s.decimals);
        vm.expectRevert();
        IMemberWarp(hyR).enrollRemoteRouter(ARC, _b32(user)); // nobody adds a member afterwards
        vm.expectRevert(abi.encodeWithSelector(UniWarpMember.AlreadyDeployed.selector, hyR));
        mem.deployMember(collateralCode, syntheticCode, s);
        // Arc's message arrives: minted 1:1
        vm.prank(HY_MAILBOX);
        IMemberWarp(hyR).handle(ARC, _b32(arcR), abi.encodePacked(_b32(user), amount));
        assertEq(IERC20(hyR).balanceOf(user), amount, "minted on HyperEVM");
        assertEq(IERC20(hyR).totalSupply(), amount, "HyperEVM supply = Arc's locked");
        vm.prank(HY_MAILBOX);
        vm.expectRevert(); // only enrolled routers
        IMemberWarp(hyR).handle(ARC, _b32(address(0xBAD)), abi.encodePacked(_b32(user), amount));
        // back: burn here
        vm.deal(user, 1 ether);
        fee = IMemberWarp(hyR).quoteGasPayment(ARC);
        emit log_named_uint("HyperEVM->Arc interchain gas (HYPE wei)", fee);
        assertGt(fee, 0, "HyperEVM's hook prices delivery to Arc");
        vm.prank(user);
        IMemberWarp(hyR).transferRemote{value: fee}(ARC, _b32(user), amount);
        assertEq(IERC20(hyR).totalSupply(), 0, "burned on HyperEVM");

        // ── Arc: released ──
        _sel(arcFork);
        vm.prank(ha.mailboxOf(ARC));
        IMemberWarp(arcR).handle(HYPEREVM, _b32(hyR), abi.encodePacked(_b32(user), amount));
        assertEq(IERC20(ARC_TOKEN).balanceOf(user), amount, "released on Arc");
        assertEq(IERC20(ARC_TOKEN).balanceOf(arcR), 0);
    }

    /// The member can't be deployed with a peer of anyone's choosing, under a router the spec doesn't name, or for a
    /// route it isn't in.
    function test_refusesForgedSpecs() public {
        _sel(arcFork);
        UniWarpHub.RouteSpec memory s = _spec(UniWarpMember(address(0)));
        _sel(hyFork);
        UniWarpHub hh = _hub();
        UniWarpMember mem = _member(hh);
        address hyR = mem.memberAddress(syntheticCode, s);
        // the spec names some other router for HyperEVM
        s.ext[0].router = _b32(address(0xDEAD));
        vm.expectRevert(abi.encodeWithSelector(UniWarpMember.WrongRouter.selector, address(0xDEAD), hyR));
        mem.deployMember(collateralCode, syntheticCode, s);
        // (the salt ignores the named router, so the address is the same whatever it names)
        assertEq(mem.memberAddress(syntheticCode, s), hyR);
        // a route without HyperEVM
        UniWarpHub.RouteSpec memory t = _copy(s);
        UniWarpHub.Remote[] memory one = new UniWarpHub.Remote[](1);
        one[0] = s.ext[1];
        t.ext = one;
        vm.expectRevert(UniWarpMember.NotAMember.selector);
        mem.deployMember(collateralCode, syntheticCode, t);
        // other code than Hyperlane's pinned synthetic
        s.ext[0].router = _b32(hyR);
        vm.expectRevert(UniWarpHub.WrongCode.selector);
        mem.deployMember(collateralCode, abi.encodePacked(syntheticCode, hex"00"), s);
        // a different peer for Arc: the route's Arc router is derived, so a spec with another deployer (another route)
        // lands at another address and enrolls that route's Arc router, never the original's
        UniWarpHub.RouteSpec memory u = _copy(s);
        u.deployer = address(0xBEEF);
        address other = mem.memberAddress(syntheticCode, u);
        assertTrue(other != hyR, "another route, another member");
        u.ext[0].router = _b32(other);
        address uR = mem.deployMember(collateralCode, syntheticCode, u);
        assertEq(IMemberWarp(uR).routers(ARC), _b32(hh.routerAddress(collateralCode, syntheticCode, ARC, u)));
        assertTrue(IMemberWarp(uR).routers(ARC) != _b32(hh.routerAddress(collateralCode, syntheticCode, ARC, s)), "never the original route's Arc router");
    }

    /// A fixed vector for the app's local computation (web/lib/multichain/core.ts memberRouterAddress, pinned in
    /// web/scripts/multichain.test.mjs): the member contract's address on HyperEVM and the router it names.
    function test_memberAddressVector() public {
        _sel(hyFork);
        UniWarpHub hh = _hub();
        UniWarpMember mem = _member(hh);
        UniWarpHub.RouteSpec memory s;
        s.home = ARC;
        s.homeToken = _b32(ARC_TOKEN);
        s.deployer = address(0x1234);
        s.name = "Vector";
        s.symbol = "VEC";
        s.decimals = 18;
        s.evm = new uint32[](2);
        (s.evm[0], s.evm[1]) = (ARC, BASE);
        s.ext = new UniWarpHub.Remote[](2);
        s.ext[0] = UniWarpHub.Remote({domain: HYPEREVM, router: bytes32(0), gas: 120_000});
        s.ext[1] = UniWarpHub.Remote({domain: SOLANA, router: keccak256("a solana warp program id"), gas: 300_000});
        emit log_named_address("hub", address(hh));
        emit log_named_address("member contract", address(mem));
        emit log_named_address("member router", mem.memberAddress(syntheticCode, s));
        emit log_named_bytes32("solana router", s.ext[1].router);
    }
}
