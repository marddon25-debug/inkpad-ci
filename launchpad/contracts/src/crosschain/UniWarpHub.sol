// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// Hyperlane v12 token-router surface this hub drives (HypERC20Collateral / HypERC20, npm package hyperlane-xyz/core 12.2.0).
interface IHubRouter {
    function enrollRemoteRouters(uint32[] calldata domains, bytes32[] calldata routers) external;
    function setDestinationGas(uint32 domain, uint256 gas) external;
    function renounceOwnership() external;
}

interface IHubCollateral is IHubRouter {
    function initialize(address hook, address ism, address owner) external;
}

interface IHubSynthetic is IHubRouter {
    function initialize(uint256 totalSupply, string calldata name, string calldata symbol, address hook, address ism, address owner)
        external;
}

/// @title UniWarpHub - one UniPad token on two or more chains, any of them its home
/// @notice The generalisation of UniWarpFactory (Arc home, Arc + Robinhood + BNB only). A token launched on its HOME
/// chain is locked 1:1 in a Hyperlane collateral router there; every other chain of its route gets a Hyperlane
/// synthetic that is minted on arrival and burned on departure. Total supply across every chain never changes: what
/// exists off the home chain is exactly what is locked on it.
///
/// A ROUTE IS ITS SPEC. `RouteSpec` names the home chain and token, the metadata every copy carries, the EVM chains of
/// the route (each one this hub serves) and any non-EVM members (Solana, Starknet: routers whose addresses the caller
/// supplies, with the gas their delivery needs). The router on each EVM chain is a CREATE2 child of this hub salted
/// with keccak(abi.encode(spec)), and the hub has the same address on every chain, so each chain's router can enroll
/// every other member in the transaction that deploys it - and then RENOUNCES ownership. Nobody (UniPad included) can
/// add a route member, change the security module or hook, or move collateral afterwards.
///
/// A different spec is a different route at different addresses. The HOME router can only be deployed by the spec's
/// `deployer` (which is part of the salt, so nobody can take a creator's route first); every other member can be
/// deployed by anyone. A spec with the wrong metadata reverts on the home chain, and a spec nobody's home router
/// enrolled is inert (its synthetics can never be minted). The app treats as canonical the route whose `deployer` is
/// the token's creator.
///
/// Supply equality (off-home supply == locked on home) holds for home tokens that move exactly the amount sent: a
/// token taking a fee on plain transfers, or rebasing, locks less than the remote mints. The app only offers routes
/// for UniPad launch tokens, which tax pool trades only.
///
/// THE CODE IS PINNED. The routers are Hyperlane's own audited, published bytecode (12.2.0, solc 0.8.33, cancun), passed
/// in as calldata and checked against the hashes fixed at construction.
contract UniWarpHub {
    struct Remote {
        uint32 domain; // a Hyperlane domain this hub does not serve (Solana 1399811149, Starknet 358974494)
        bytes32 router; // that chain's router for this token (Solana program id / Starknet contract address)
        uint256 gas; // destination gas the origin's hook is paid for delivery there
    }

    struct RouteSpec {
        uint32 home; // the domain where the token is native and its collateral lives
        bytes32 homeToken; // the token on its home chain (an EVM address left-padded when home is an EVM chain)
        address deployer; // the only address that may deploy the HOME router (the token's creator); remotes: anyone
        string name;
        string symbol;
        uint8 decimals;
        uint32[] evm; // the route's chains this hub serves, strictly ascending (includes home when home is EVM)
        Remote[] ext; // the route's other members, strictly ascending by domain (includes home when it is not EVM)
    }

    /// Every domain this hub serves, ascending, and each one's Hyperlane Mailbox (same index).
    uint32[] internal _domains;
    address[] internal _mailboxes;

    bytes32 public immutable COLLATERAL_CODE_HASH;
    bytes32 public immutable SYNTHETIC_CODE_HASH;

    /// Arriving on an EVM home releases a launch token (whose transfer may sync dividend shares): the heavier leg.
    uint256 public constant GAS_TO_HOME = 250_000;
    /// Arriving on any other EVM member mints a plain ERC-20.
    uint256 public constant GAS_TO_REMOTE = 120_000;
    uint256 public constant MIN_EXT_GAS = 20_000;
    uint256 public constant MAX_EXT_GAS = 2_000_000;
    uint256 public constant MAX_MEMBERS = 16;

    /// What this chain knows about the routes deployed through it: enough for any page to rebuild a token's route from
    /// the chain alone (read `routesOf`, then the `RouteDeployed` log at `deployedAt[salt]` carries the full spec).
    mapping(bytes32 homeToken => bytes32[] salts) internal _routes;
    mapping(address router => bytes32 salt) public saltOfRouter;
    mapping(bytes32 salt => address router) public routerOfSalt;
    mapping(bytes32 salt => address deployer) public deployerOf;
    mapping(bytes32 salt => uint256 blockNumber) public deployedAt;

    event RouteDeployed(bytes32 indexed homeToken, bytes32 indexed salt, address indexed deployer, address router, RouteSpec spec);

    error BadConfig();
    error BadSpec(string why);
    error NotARouteChain(uint256 chainId);
    error NotDeployer();
    error WrongCode();
    error WrongMetadata();
    error AlreadyDeployed(address router);
    error DeployFailed();

    constructor(uint32[] memory domains_, address[] memory mailboxes_, bytes32 collateralCodeHash, bytes32 syntheticCodeHash) {
        uint256 n = domains_.length;
        if (n < 2 || n != mailboxes_.length || n > 64) revert BadConfig();
        for (uint256 i; i < n; ++i) {
            if (domains_[i] == 0 || mailboxes_[i] == address(0)) revert BadConfig();
            if (i > 0 && domains_[i] <= domains_[i - 1]) revert BadConfig();
        }
        if (collateralCodeHash == bytes32(0) || syntheticCodeHash == bytes32(0)) revert BadConfig();
        _domains = domains_;
        _mailboxes = mailboxes_;
        COLLATERAL_CODE_HASH = collateralCodeHash;
        SYNTHETIC_CODE_HASH = syntheticCodeHash;
    }

    // ───────────────────────────── config ─────────────────────────────

    function domains() external view returns (uint32[] memory) {
        return _domains;
    }

    function mailboxes() external view returns (address[] memory) {
        return _mailboxes;
    }

    /// Every route this chain's hub deployed for `homeToken`, oldest first.
    function routesOf(bytes32 homeToken) external view returns (bytes32[] memory) {
        return _routes[homeToken];
    }

    function serves(uint32 domain) public view returns (bool) {
        return _indexOf(domain) != type(uint256).max;
    }

    function mailboxOf(uint32 domain) public view returns (address) {
        uint256 i = _indexOf(domain);
        if (i == type(uint256).max) revert NotARouteChain(domain);
        return _mailboxes[i];
    }

    // ───────────────────────────── identity + addresses ─────────────────────────────

    function saltOf(RouteSpec calldata spec) public pure returns (bytes32) {
        return keccak256(abi.encode(spec));
    }

    /// Reverts unless `spec` is well formed: 2..16 members, home among them, the EVM list ascending and served here,
    /// the non-EVM list ascending, served nowhere here, with a router and a sane gas each.
    function checkSpec(RouteSpec calldata spec) public view {
        uint256 ne = spec.evm.length;
        uint256 nx = spec.ext.length;
        if (ne == 0) revert BadSpec("no evm member");
        if (ne + nx < 2 || ne + nx > MAX_MEMBERS) revert BadSpec("members");
        if (spec.homeToken == bytes32(0)) revert BadSpec("home token");
        if (spec.deployer == address(0)) revert BadSpec("deployer");
        if (bytes(spec.name).length == 0 || bytes(spec.symbol).length == 0) revert BadSpec("metadata");
        bool homeSeen;
        for (uint256 i; i < ne; ++i) {
            uint32 d = spec.evm[i];
            if (i > 0 && d <= spec.evm[i - 1]) revert BadSpec("evm order");
            if (!serves(d)) revert NotARouteChain(d);
            if (d == spec.home) homeSeen = true;
        }
        if (homeSeen && uint256(spec.homeToken) >> 160 != 0) revert BadSpec("home token");
        for (uint256 i; i < nx; ++i) {
            Remote calldata r = spec.ext[i];
            if (i > 0 && r.domain <= spec.ext[i - 1].domain) revert BadSpec("ext order");
            if (r.domain == 0 || serves(r.domain)) revert BadSpec("ext domain");
            if (r.router == bytes32(0)) revert BadSpec("ext router");
            if (r.gas < MIN_EXT_GAS || r.gas > MAX_EXT_GAS) revert BadSpec("ext gas");
            if (r.domain == spec.home) homeSeen = true;
        }
        if (!homeSeen) revert BadSpec("home not a member");
    }

    /// The full init code of `domain`'s router: Hyperlane's creation code + its constructor arguments.
    /// Home: HypERC20Collateral(token, scaleNum 1, scaleDen 1, mailbox). Elsewhere: HypERC20(decimals, 1, 1, mailbox).
    function initCodeOf(bytes calldata code, uint32 domain, RouteSpec calldata spec) public view returns (bytes memory) {
        address mailbox = mailboxOf(domain);
        return domain == spec.home
            ? abi.encodePacked(code, abi.encode(address(uint160(uint256(spec.homeToken))), uint256(1), uint256(1), mailbox))
            : abi.encodePacked(code, abi.encode(spec.decimals, uint256(1), uint256(1), mailbox));
    }

    /// Where `domain`'s router for this route is (or will be) - the same answer on every chain this hub serves.
    function routerAddress(bytes calldata collateralCode, bytes calldata syntheticCode, uint32 domain, RouteSpec calldata spec)
        public
        view
        returns (address)
    {
        _checkCode(collateralCode, syntheticCode);
        checkSpec(spec);
        return _routerOf(collateralCode, syntheticCode, domain, spec, saltOf(spec));
    }

    // ───────────────────────────── deploy ─────────────────────────────

    /// Deploy THIS chain's router for the route, enroll every other member and give up ownership - one call. On the
    /// home chain the metadata must be the token's own (read here).
    function deployRoute(bytes calldata collateralCode, bytes calldata syntheticCode, RouteSpec calldata spec)
        external
        returns (address router)
    {
        _checkCode(collateralCode, syntheticCode);
        checkSpec(spec);
        if (block.chainid > type(uint32).max) revert NotARouteChain(block.chainid);
        uint32 here = uint32(block.chainid);
        if (!_inEvm(spec, here)) revert NotARouteChain(block.chainid);
        if (here == spec.home) {
            if (msg.sender != spec.deployer) revert NotDeployer();
            IERC20Metadata t = IERC20Metadata(address(uint160(uint256(spec.homeToken))));
            if (
                keccak256(bytes(t.name())) != keccak256(bytes(spec.name)) || keccak256(bytes(t.symbol())) != keccak256(bytes(spec.symbol))
                    || t.decimals() != spec.decimals
            ) revert WrongMetadata();
        }

        bytes32 salt = saltOf(spec);
        bytes memory init = initCodeOf(here == spec.home ? collateralCode : syntheticCode, here, spec);
        address predicted = _create2Address(salt, keccak256(init));
        if (predicted.code.length != 0) revert AlreadyDeployed(predicted);
        assembly ("memory-safe") {
            router := create2(0, add(init, 0x20), mload(init), salt)
        }
        if (router == address(0) || router != predicted) revert DeployFailed();

        // hook / ISM address(0) = the chain's Mailbox defaults. This hub owns the router only until the end of this call.
        if (here == spec.home) IHubCollateral(router).initialize(address(0), address(0), address(this));
        else IHubSynthetic(router).initialize(0, spec.name, spec.symbol, address(0), address(0), address(this));

        uint256 n = spec.evm.length + spec.ext.length - 1;
        uint32[] memory remote = new uint32[](n);
        bytes32[] memory routers = new bytes32[](n);
        uint256[] memory gas = new uint256[](n);
        uint256 k;
        for (uint256 i; i < spec.evm.length; ++i) {
            uint32 d = spec.evm[i];
            if (d == here) continue;
            remote[k] = d;
            routers[k] = bytes32(uint256(uint160(_routerOf(collateralCode, syntheticCode, d, spec, salt))));
            gas[k] = d == spec.home ? GAS_TO_HOME : GAS_TO_REMOTE;
            ++k;
        }
        for (uint256 i; i < spec.ext.length; ++i) {
            remote[k] = spec.ext[i].domain;
            routers[k] = spec.ext[i].router;
            gas[k] = spec.ext[i].gas;
            ++k;
        }
        // enroll first: Hyperlane v12 refuses a destination gas for a domain with no router enrolled
        IHubRouter(router).enrollRemoteRouters(remote, routers);
        for (uint256 j; j < n; ++j) IHubRouter(router).setDestinationGas(remote[j], gas[j]);
        IHubRouter(router).renounceOwnership();
        _routes[spec.homeToken].push(salt);
        saltOfRouter[router] = salt;
        routerOfSalt[salt] = router;
        deployerOf[salt] = msg.sender;
        deployedAt[salt] = block.number;
        emit RouteDeployed(spec.homeToken, salt, msg.sender, router, spec);
    }

    // ───────────────────────────── internals ─────────────────────────────

    function _checkCode(bytes calldata collateralCode, bytes calldata syntheticCode) internal view {
        if (keccak256(collateralCode) != COLLATERAL_CODE_HASH || keccak256(syntheticCode) != SYNTHETIC_CODE_HASH) revert WrongCode();
    }

    function _routerOf(bytes calldata collateralCode, bytes calldata syntheticCode, uint32 domain, RouteSpec calldata spec, bytes32 salt)
        internal
        view
        returns (address)
    {
        if (!_inEvm(spec, domain)) revert NotARouteChain(domain);
        bytes memory init = initCodeOf(domain == spec.home ? collateralCode : syntheticCode, domain, spec);
        return _create2Address(salt, keccak256(init));
    }

    function _inEvm(RouteSpec calldata spec, uint32 domain) internal pure returns (bool) {
        for (uint256 i; i < spec.evm.length; ++i) if (spec.evm[i] == domain) return true;
        return false;
    }

    function _indexOf(uint32 domain) internal view returns (uint256) {
        uint256 lo;
        uint256 hi = _domains.length;
        while (lo < hi) {
            uint256 mid = (lo + hi) >> 1;
            uint32 d = _domains[mid];
            if (d == domain) return mid;
            if (d < domain) lo = mid + 1;
            else hi = mid;
        }
        return type(uint256).max;
    }

    function _create2Address(bytes32 salt, bytes32 initHash) internal view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initHash)))));
    }
}
