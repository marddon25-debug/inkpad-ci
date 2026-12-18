// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

/// Hyperlane v12 token-router surface this factory drives (HypERC20Collateral / HypERC20, npm package hyperlane-xyz/core 12.2.0).
interface IHypRouter {
    function enrollRemoteRouters(uint32[] calldata domains, bytes32[] calldata routers) external;
    function setDestinationGas(uint32 domain, uint256 gas) external;
    function renounceOwnership() external;
    function owner() external view returns (address);
}

interface IHypCollateral is IHypRouter {
    function initialize(address hook, address ism, address owner) external;
}

interface IHypSynthetic is IHypRouter {
    function initialize(uint256 totalSupply, string calldata name, string calldata symbol, address hook, address ism, address owner)
        external;
}

/// @title UniWarpFactory - one UniPad token, natively transferable between Arc, Robinhood Chain and BNB Chain
/// @notice A token launched on Arc (its HOME) stays locked in a Hyperlane collateral router on Arc; Robinhood Chain and
/// BNB Chain each get a Hyperlane synthetic (mint on arrival, burn on departure). Total supply across the three never
/// changes: what is minted remotely is exactly what is locked on Arc.
///
/// ONE CALL PER CHAIN, NO OWNER LEFT BEHIND. This factory sits at the SAME address on every chain (deployed through the
/// deterministic CREATE2 deployer with the same constructor arguments), and every router it makes is a CREATE2 child
/// whose address is a pure function of (this factory, the token's identity, the chain's mailbox). So the factory on
/// each chain can compute where the other two chains' routers are - or will be - and enroll them in the same
/// transaction that deploys its own. It then RENOUNCES ownership of the router: nobody (UniPad included) can enroll a
/// fake remote router, change the security module or hook, or move collateral afterwards. The routes are what they
/// are on day one, for good. Security is Hyperlane's mailbox defaults (default ISM + default hook) on each chain.
///
/// THE CODE IS PINNED. The routers are Hyperlane's own audited, published bytecode (the 12.2.0 release, solc 0.8.33,
/// cancun), passed in as calldata - too large to embed here - and checked against the hashes fixed at construction.
/// Anyone can call `deployRoute`; a call with any other bytecode reverts, and a call with the wrong name or symbol on
/// a remote chain lands at an address no other chain ever enrolls (the identity is in the salt), so it is inert.
contract UniWarpFactory {
    /// Arc mainnet: where every route's collateral lives.
    uint32 public immutable HOME;
    /// The three chains of every route: HOME first.
    uint32 public immutable D0;
    uint32 public immutable D1;
    uint32 public immutable D2;
    /// Each chain's Hyperlane Mailbox (same index as the domain).
    address public immutable M0;
    address public immutable M1;
    address public immutable M2;

    bytes32 public immutable COLLATERAL_CODE_HASH;
    bytes32 public immutable SYNTHETIC_CODE_HASH;

    /// Gas the relayer is paid to deliver a transfer: arriving on HOME releases a LaunchToken (its transfer also syncs
    /// dividend shares, so it is the heavier leg); arriving elsewhere mints a plain ERC-20.
    uint256 public constant GAS_TO_HOME = 250_000;
    uint256 public constant GAS_TO_REMOTE = 120_000;

    event RouteDeployed(address indexed homeToken, uint32 indexed domain, address router, bytes32 salt);

    error BadConfig();
    error NotARouteChain(uint256 chainId);
    error WrongCode();
    error WrongMetadata();
    error AlreadyDeployed(address router);
    error DeployFailed();

    constructor(uint32[3] memory domains, address[3] memory mailboxes, bytes32 collateralCodeHash, bytes32 syntheticCodeHash) {
        if (domains[0] == 0 || domains[0] == domains[1] || domains[0] == domains[2] || domains[1] == domains[2]) revert BadConfig();
        for (uint256 i; i < 3; ++i) if (mailboxes[i] == address(0)) revert BadConfig();
        if (collateralCodeHash == bytes32(0) || syntheticCodeHash == bytes32(0)) revert BadConfig();
        HOME = domains[0];
        (D0, D1, D2) = (domains[0], domains[1], domains[2]);
        (M0, M1, M2) = (mailboxes[0], mailboxes[1], mailboxes[2]);
        COLLATERAL_CODE_HASH = collateralCodeHash;
        SYNTHETIC_CODE_HASH = syntheticCodeHash;
    }

    // ───────────────────────────── identity + addresses ─────────────────────────────

    function domains() public view returns (uint32[3] memory) {
        return [D0, D1, D2];
    }

    function mailboxOf(uint32 domain) public view returns (address) {
        if (domain == D0) return M0;
        if (domain == D1) return M1;
        if (domain == D2) return M2;
        revert NotARouteChain(domain);
    }

    /// The route's identity: the HOME token and the metadata every copy carries. Part of every router's salt.
    function saltOf(address homeToken, string memory name, string memory symbol, uint8 decimals) public pure returns (bytes32) {
        return keccak256(abi.encode(homeToken, name, symbol, decimals));
    }

    /// The full init code of `domain`'s router for this token: Hyperlane's creation code + its constructor arguments.
    /// HOME: HypERC20Collateral(token, scaleNum 1, scaleDen 1, mailbox). Elsewhere: HypERC20(decimals, 1, 1, mailbox).
    function initCodeOf(bytes calldata code, uint32 domain, address homeToken, uint8 decimals) public view returns (bytes memory) {
        address mailbox = mailboxOf(domain);
        return domain == HOME
            ? abi.encodePacked(code, abi.encode(homeToken, uint256(1), uint256(1), mailbox))
            : abi.encodePacked(code, abi.encode(decimals, uint256(1), uint256(1), mailbox));
    }

    /// Where `domain`'s router for this token is (or will be). Valid on every chain, because this factory has the same
    /// address everywhere and the init code depends only on the token's identity and that chain's mailbox.
    function routerAddress(
        bytes calldata collateralCode,
        bytes calldata syntheticCode,
        uint32 domain,
        address homeToken,
        string calldata name,
        string calldata symbol,
        uint8 decimals
    ) public view returns (address) {
        if (keccak256(collateralCode) != COLLATERAL_CODE_HASH || keccak256(syntheticCode) != SYNTHETIC_CODE_HASH) revert WrongCode();
        bytes memory init = initCodeOf(domain == HOME ? collateralCode : syntheticCode, domain, homeToken, decimals);
        return _create2Address(saltOf(homeToken, name, symbol, decimals), keccak256(init));
    }

    // ───────────────────────────── deploy ─────────────────────────────

    /// Deploy THIS chain's router for `homeToken`, wire it to the other two chains' routers and give up ownership - one
    /// call. On HOME the metadata must be the token's own (read here); elsewhere it is taken as given, and a wrong one
    /// produces a router at an address the real route never enrolls.
    function deployRoute(
        bytes calldata collateralCode,
        bytes calldata syntheticCode,
        address homeToken,
        string calldata name,
        string calldata symbol,
        uint8 decimals
    ) external returns (address router) {
        if (keccak256(collateralCode) != COLLATERAL_CODE_HASH || keccak256(syntheticCode) != SYNTHETIC_CODE_HASH) revert WrongCode();
        uint32 here = uint32(block.chainid);
        if (block.chainid > type(uint32).max || (here != D0 && here != D1 && here != D2)) revert NotARouteChain(block.chainid);
        if (here == HOME) {
            IERC20Metadata t = IERC20Metadata(homeToken);
            if (
                keccak256(bytes(t.name())) != keccak256(bytes(name)) || keccak256(bytes(t.symbol())) != keccak256(bytes(symbol))
                    || t.decimals() != decimals
            ) revert WrongMetadata();
        }

        bytes32 salt = saltOf(homeToken, name, symbol, decimals);
        bytes memory init = initCodeOf(here == HOME ? collateralCode : syntheticCode, here, homeToken, decimals);
        address predicted = _create2Address(salt, keccak256(init));
        if (predicted.code.length != 0) revert AlreadyDeployed(predicted);
        assembly ("memory-safe") {
            router := create2(0, add(init, 0x20), mload(init), salt)
        }
        if (router == address(0) || router != predicted) revert DeployFailed();

        // hook / ISM address(0) = the chain's Mailbox defaults. This factory owns the router only until the end of
        // this call.
        if (here == HOME) IHypCollateral(router).initialize(address(0), address(0), address(this));
        else IHypSynthetic(router).initialize(0, name, symbol, address(0), address(0), address(this));

        uint32[] memory remote = new uint32[](2);
        bytes32[] memory routers = new bytes32[](2);
        uint256 n;
        uint32[3] memory ds = domains();
        for (uint256 i; i < 3; ++i) {
            if (ds[i] == here) continue;
            remote[n] = ds[i];
            bytes memory rInit = initCodeOf(ds[i] == HOME ? collateralCode : syntheticCode, ds[i], homeToken, decimals);
            routers[n] = bytes32(uint256(uint160(_create2Address(salt, keccak256(rInit)))));
            ++n;
        }
        // enroll first: Hyperlane v12 refuses a destination gas for a domain with no router enrolled
        IHypRouter(router).enrollRemoteRouters(remote, routers);
        for (uint256 j; j < 2; ++j) IHypRouter(router).setDestinationGas(remote[j], remote[j] == HOME ? GAS_TO_HOME : GAS_TO_REMOTE);
        IHypRouter(router).renounceOwnership();
        emit RouteDeployed(homeToken, here, router, salt);
    }

    function _create2Address(bytes32 salt, bytes32 initHash) internal view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, initHash)))));
    }
}
