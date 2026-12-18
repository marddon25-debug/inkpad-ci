// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {UniWarpHub} from "./UniWarpHub.sol";

interface IMemberSynthetic {
    function initialize(uint256 totalSupply, string calldata name, string calldata symbol, address hook, address ism, address owner)
        external;
    function enrollRemoteRouters(uint32[] calldata domains, bytes32[] calldata routers) external;
    function setDestinationGas(uint32 domain, uint256 gas) external;
    function renounceOwnership() external;
}

/// @title UniWarpMember - a UniWarpHub route's member on an EVM chain the hub does not serve (HyperEVM first)
/// @notice The hub's address is fixed by its served-chain list, so a new EVM chain cannot join the list without moving the
/// hub everywhere. It joins a route the way Solana and Starknet do instead: as one of the spec's `ext` members, whose
/// router address the spec names. This contract is what makes that address trustworthy on an EVM chain:
///  - the router is Hyperlane's own HypERC20 (the pinned bytecode the hub checks), CREATE2-deployed by this contract with
///    a salt from the spec (`memberSalt`: the spec with this member's own entry zeroed), so its address follows from the
///    spec alone (`memberAddress`) and the spec can name it before it exists;
///  - every peer it enrolls is DERIVED from the spec: each EVM member's router is computed by the hub deployed on this
///    chain at its usual address (same code, same list, same address as on Arc), and each other `ext` member's router is
///    the one the spec names. Nobody can deploy the member with a peer of their choosing (a forged "home router" could
///    mint here, burn, and release the home chain's collateral);
///  - it then renounces ownership, in the same call. Nobody, UniPad included, can change a member afterwards.
/// Anyone may deploy a member. A member nobody's home router enrolled is inert (nothing can ever be minted on it).
contract UniWarpMember {
    UniWarpHub public immutable HUB;
    address public immutable MAILBOX;
    uint32 public immutable DOMAIN;

    mapping(bytes32 salt => address router) public routerOfSalt;
    mapping(bytes32 homeToken => bytes32[] salts) internal _routes;

    event MemberDeployed(bytes32 indexed homeToken, bytes32 indexed salt, address indexed router, address deployer);

    error BadConfig();
    error NotAMember();
    error ServedByHub();
    error HomeHere();
    error WrongRouter(address named, address predicted);
    error AlreadyDeployed(address router);
    error DeployFailed();

    /// `hub`: UniWarpHub at its usual address, deployed on this chain (anyone can, through the deterministic deployer).
    constructor(UniWarpHub hub, address mailbox) {
        if (address(hub).code.length == 0 || mailbox == address(0) || block.chainid > type(uint32).max) revert BadConfig();
        if (hub.serves(uint32(block.chainid))) revert ServedByHub();
        HUB = hub;
        MAILBOX = mailbox;
        DOMAIN = uint32(block.chainid);
    }

    /// Every member this contract deployed for `homeToken`, oldest first.
    function routesOf(bytes32 homeToken) external view returns (bytes32[] memory) {
        return _routes[homeToken];
    }

    /// The init code of this chain's router: HypERC20(decimals, scale 1/1, this chain's Mailbox).
    function initCodeOf(bytes calldata syntheticCode, UniWarpHub.RouteSpec calldata spec) public view returns (bytes memory) {
        return abi.encodePacked(syntheticCode, abi.encode(spec.decimals, uint256(1), uint256(1), MAILBOX));
    }

    /// This chain's CREATE2 salt for `spec`: the spec with this chain's own router entry zeroed (the spec names the
    /// member's address, which follows from the salt: hashing the address in would be circular).
    function memberSalt(UniWarpHub.RouteSpec calldata spec) public view returns (bytes32) {
        UniWarpHub.RouteSpec memory s = spec;
        for (uint256 i; i < s.ext.length; ++i) if (s.ext[i].domain == DOMAIN) s.ext[i].router = bytes32(0);
        return keccak256(abi.encode(keccak256("unipad.warpmember.v1"), s));
    }

    /// Where this chain's router for `spec` is (or will be). The spec's `ext` entry for this chain must name it.
    function memberAddress(bytes calldata syntheticCode, UniWarpHub.RouteSpec calldata spec) public view returns (address) {
        if (keccak256(syntheticCode) != HUB.SYNTHETIC_CODE_HASH()) revert UniWarpHub.WrongCode();
        bytes32 h = keccak256(initCodeOf(syntheticCode, spec));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), memberSalt(spec), h)))));
    }

    /// Deploy this chain's router for the route, enroll every other member (derived from the spec), give up ownership.
    function deployMember(bytes calldata collateralCode, bytes calldata syntheticCode, UniWarpHub.RouteSpec calldata spec)
        external
        returns (address router)
    {
        HUB.checkSpec(spec); // the hub's own rules: members, order, home, metadata, gas bounds
        if (spec.home == DOMAIN) revert HomeHere();
        uint256 self = type(uint256).max;
        for (uint256 i; i < spec.ext.length; ++i) if (spec.ext[i].domain == DOMAIN) self = i;
        if (self == type(uint256).max) revert NotAMember();
        address predicted = memberAddress(syntheticCode, spec);
        address named = address(uint160(uint256(spec.ext[self].router)));
        if (named != predicted || uint256(spec.ext[self].router) >> 160 != 0) revert WrongRouter(named, predicted);
        if (predicted.code.length != 0) revert AlreadyDeployed(predicted);

        bytes32 salt = memberSalt(spec);
        bytes memory init = initCodeOf(syntheticCode, spec);
        assembly ("memory-safe") {
            router := create2(0, add(init, 0x20), mload(init), salt)
        }
        if (router == address(0) || router != predicted) revert DeployFailed();
        // hook / ISM address(0) = this chain's Mailbox defaults; this contract owns the router only until the end of the call
        IMemberSynthetic(router).initialize(0, spec.name, spec.symbol, address(0), address(0), address(this));

        uint256 n = spec.evm.length + spec.ext.length - 1;
        uint32[] memory remote = new uint32[](n);
        bytes32[] memory routers = new bytes32[](n);
        uint256[] memory gas = new uint256[](n);
        uint256 k;
        for (uint256 i; i < spec.evm.length; ++i) {
            uint32 d = spec.evm[i];
            remote[k] = d;
            // the hub on this chain computes the router exactly as the hub on `d` deployed it (same address, list, code)
            routers[k] = bytes32(uint256(uint160(HUB.routerAddress(collateralCode, syntheticCode, d, spec))));
            gas[k] = d == spec.home ? HUB.GAS_TO_HOME() : HUB.GAS_TO_REMOTE();
            ++k;
        }
        for (uint256 i; i < spec.ext.length; ++i) {
            if (i == self) continue;
            remote[k] = spec.ext[i].domain;
            routers[k] = spec.ext[i].router;
            gas[k] = spec.ext[i].gas;
            ++k;
        }
        // enroll first: Hyperlane v12 refuses a destination gas for a domain with no router enrolled
        IMemberSynthetic(router).enrollRemoteRouters(remote, routers);
        for (uint256 j; j < n; ++j) IMemberSynthetic(router).setDestinationGas(remote[j], gas[j]);
        IMemberSynthetic(router).renounceOwnership();
        routerOfSalt[salt] = router;
        _routes[spec.homeToken].push(salt);
        emit MemberDeployed(spec.homeToken, salt, router, msg.sender);
    }
}
