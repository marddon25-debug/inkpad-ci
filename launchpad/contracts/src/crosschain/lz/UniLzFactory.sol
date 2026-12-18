// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";
import {ILayerZeroEndpointV2} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/ILayerZeroEndpointV2.sol";
import {SetConfigParam} from "@layerzerolabs/lz-evm-protocol-v2/contracts/interfaces/IMessageLibManager.sol";
import {UlnConfig} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/uln/UlnBase.sol";
import {ExecutorConfig} from "@layerzerolabs/lz-evm-messagelib-v2/contracts/SendLibBase.sol";
import {OptionsBuilder} from "@layerzerolabs/oapp-evm/contracts/oapp/libs/OptionsBuilder.sol";
import {EnforcedOptionParam} from "@layerzerolabs/oapp-evm/contracts/oapp/interfaces/IOAppOptionsType3.sol";
import {SSTORE2} from "solmate/src/utils/SSTORE2.sol";
import {UniLzChains} from "./UniLzChains.sol";
import {IUniLzParams, UniLzOFT, UniLzAdapter} from "./UniLzTokens.sol";

interface IUniLzRoute {
    function setPeer(uint32 eid, bytes32 peer) external;
    function setEnforcedOptions(EnforcedOptionParam[] calldata options) external;
    function setDelegate(address delegate) external;
    function renounceOwnership() external;
}

/// @title UniLzFactory - one UniPad token on several chains over LayerZero V2, with NO owner anywhere
/// @notice The LayerZero sibling of UniWarpHub (Hyperlane). A token chooses ONE of the two at launch, never both (the web
/// refuses the second; see web/lib/multichain/lz.ts `bridgeConflict`).
///
/// A ROUTE IS ITS SPEC: home chain, home token (or none for a native LayerZero launch), creator, metadata, the chains,
/// and the per-lane rate limit. Every route contract is a CREATE2 child of this factory salted with keccak(abi.encode(
/// spec)), and the factory has the same address on every chain (deployed through the deterministic deployer, no
/// constructor arguments, every chain constant in its code), so each chain's contract can name every other member before
/// it exists. In ONE call per chain the factory then:
///   1. sets a peer for every other member;
///   2. PINS the send and receive library (SendUln302 / ReceiveUln302) for every lane, so LayerZero changing a default
///      can never change this route;
///   3. sets the ULN config: required DVNs = LayerZero Labs + Twinstake (2 of 2, optional explicitly NONE, Canary never),
///      block confirmations per chain, and the executor;
///   4. sets enforced options (the gas an arriving message gets);
///   5. sets the endpoint delegate to address(0) and renounces ownership.
/// After that nobody (UniPad included) can add a peer, change a DVN, a library, a limit, or mint.
///
/// Who may create what: the HOME side only by the spec's `creator` (part of the salt, so nobody can take a creator's
/// route first). Any other chain's side by anyone: it can only ever trust the home contract this factory computes for
/// that spec, which only the creator can bring into existence. A squatter's spec (other creator, other limit, other
/// chains) is a different salt at different addresses that the creator's route never trusts.
///
/// Two modes:
///   ADAPTER (homeToken != 0): the token exists (a UniPad launch). Home = UniLzAdapter (lock, balance-delta credit so a
///     pad v3 tax token never leaves the lock short); others = UniLzOFT with zero supply.
///   NATIVE (homeToken == 0): a new launch that is a LayerZero OFT from block one. UniLzOFT everywhere, at ONE address on
///     every chain; the home one mints `supply` to the creator in its constructor, once.
/// Either way total supply across chains is constant (lock + burn/mint, 1:1 on the 6-decimal shared grid).
contract UniLzFactory is IUniLzParams {
    struct Spec {
        uint256 homeChainId;
        address homeToken; // 0 = native LayerZero launch
        address creator; // the only address that may create the HOME side
        string name;
        string symbol;
        uint256 supply; // native launch only (0 in adapter mode)
        uint256[] chains; // chain ids, strictly ascending, home among them, each served by this factory
        uint256 limit; // outbound cap per lane per window, local decimals (inbound cap is 2x)
        uint256 window; // seconds
    }

    uint256 public constant MIN_WINDOW = 1 hours;
    uint256 public constant MAX_WINDOW = 7 days;
    /// Gas an arriving transfer gets: unlocking runs the real token's transfer (a tax token does its bookkeeping there);
    /// minting is a plain ERC20 mint. Both include the inbound rate-limit write.
    uint128 public constant GAS_TO_ADAPTER = 300_000;
    uint128 public constant GAS_TO_OFT = 200_000;
    uint32 public constant MAX_MESSAGE_SIZE = 10_000;
    uint32 internal constant CONFIG_EXECUTOR = 1;
    uint32 internal constant CONFIG_ULN = 2;
    uint8 internal constant NIL_DVN_COUNT = type(uint8).max;

    bytes32 public immutable ADAPTER_HASH;
    bytes32 public immutable OFT_HASH;
    address public immutable ADAPTER_CODE;
    address public immutable OFT_CODE;

    // creation parameters, set only for the duration of one CREATE2
    address public pToken;
    string public pName;
    string public pSymbol;
    address public pEndpoint;
    uint256 public pSupply;
    address public pMintTo;
    uint256 public pLimit;
    uint256 public pWindow;

    /// Registry: what this chain's factory created. `routesOf(key)`: key = the home token (adapter mode) or the OFT's own
    /// address (native mode) - the same key on every chain. The `RouteCreated` log at `createdAt[salt]` carries the spec.
    mapping(address key => bytes32[]) internal _routes;
    /// The same, per creator: what the web reads (the token creator's and the platform owner's lists), so routes that
    /// strangers record under their own name can never push the canonical one out of view.
    mapping(address key => mapping(address creator => bytes32[])) internal _routesBy;
    mapping(bytes32 salt => address) public oappOf;
    mapping(address oapp => bytes32) public saltOfOApp;
    mapping(bytes32 salt => uint256) public createdAt;

    event RouteCreated(address indexed key, bytes32 indexed salt, address indexed oapp, bool home, Spec spec);

    error BadSpec(string why);
    error NotServed(uint256 chainId);
    error NotCreator();
    error WrongMetadata();
    error Busy();
    error Exists(address oapp);
    error CreateFailed();

    constructor() {
        bytes memory a = type(UniLzAdapter).creationCode;
        bytes memory o = type(UniLzOFT).creationCode;
        (ADAPTER_HASH, OFT_HASH) = (keccak256(a), keccak256(o));
        (ADAPTER_CODE, OFT_CODE) = (SSTORE2.write(a), SSTORE2.write(o));
    }

    // ───────────────────────────── reads ─────────────────────────────

    function chainCount() external pure returns (uint256) {
        return UniLzChains.COUNT;
    }

    function chainAt(uint256 i) external pure returns (UniLzChains.Chain memory) {
        return UniLzChains.at(i);
    }

    function routesOf(address key) external view returns (bytes32[] memory) {
        return _routes[key];
    }

    function routesBy(address key, address creator) external view returns (bytes32[] memory) {
        return _routesBy[key][creator];
    }

    function saltOf(Spec calldata spec) public pure returns (bytes32) {
        return keccak256(abi.encode(spec));
    }

    function adapterOf(bytes32 salt) public view returns (address) {
        return _at(salt, ADAPTER_HASH);
    }

    function oftOf(bytes32 salt) public view returns (address) {
        return _at(salt, OFT_HASH);
    }

    /// The route contract on `chainId` for `spec` (same answer on every chain).
    function routeAddress(Spec calldata spec, uint256 chainId) public view returns (address) {
        bytes32 salt = saltOf(spec);
        return chainId == spec.homeChainId && spec.homeToken != address(0) ? adapterOf(salt) : oftOf(salt);
    }

    /// Reverts unless `spec` is well formed and every chain of it is served here.
    function checkSpec(Spec calldata spec) public pure {
        uint256 n = spec.chains.length;
        if (n < 2 || n > UniLzChains.COUNT) revert BadSpec("chains");
        if (spec.creator == address(0)) revert BadSpec("creator");
        if (bytes(spec.name).length == 0 || bytes(spec.symbol).length == 0) revert BadSpec("metadata");
        if (spec.window < MIN_WINDOW || spec.window > MAX_WINDOW) revert BadSpec("window");
        if (spec.limit == 0 || spec.limit > type(uint128).max) revert BadSpec("limit");
        if (spec.homeToken == address(0)) {
            // a native launch: supply must fit LayerZero's uint64 shared-decimal amount (one message can carry it all)
            if (spec.supply == 0 || spec.supply > uint256(type(uint64).max) * 1e12) revert BadSpec("supply");
        } else if (spec.supply != 0) {
            revert BadSpec("supply");
        }
        bool homeSeen;
        for (uint256 i; i < n; ++i) {
            uint256 c = spec.chains[i];
            if (i > 0 && c <= spec.chains[i - 1]) revert BadSpec("order");
            (bool ok,) = UniLzChains.find(c);
            if (!ok) revert NotServed(c);
            if (c == spec.homeChainId) homeSeen = true;
        }
        if (!homeSeen) revert BadSpec("home");
    }

    // ───────────────────────────── create ─────────────────────────────

    /// Create THIS chain's side of the route, wire every lane, pin the security config and give up every key - one call.
    function create(Spec calldata spec) external returns (address oapp) {
        if (pEndpoint != address(0)) revert Busy();
        checkSpec(spec);
        (bool ok, UniLzChains.Chain memory here) = UniLzChains.find(block.chainid);
        if (!ok || !_member(spec, block.chainid)) revert NotServed(block.chainid);
        bool home = block.chainid == spec.homeChainId;
        bool adapter = home && spec.homeToken != address(0);
        if (home && msg.sender != spec.creator) revert NotCreator();
        if (adapter) {
            IERC20Metadata t = IERC20Metadata(spec.homeToken);
            if (spec.homeToken.code.length == 0) revert BadSpec("token");
            if (
                t.decimals() != 18 || keccak256(bytes(t.name())) != keccak256(bytes(spec.name))
                    || keccak256(bytes(t.symbol())) != keccak256(bytes(spec.symbol))
            ) revert WrongMetadata();
        }

        bytes32 salt = saltOf(spec);
        address predicted = adapter ? adapterOf(salt) : oftOf(salt);
        if (predicted.code.length != 0) revert Exists(predicted);

        pToken = spec.homeToken;
        pName = spec.name;
        pSymbol = spec.symbol;
        pEndpoint = here.endpoint;
        pLimit = spec.limit;
        pWindow = spec.window;
        if (home && !adapter) (pSupply, pMintTo) = (spec.supply, spec.creator);
        bytes memory code = SSTORE2.read(adapter ? ADAPTER_CODE : OFT_CODE);
        assembly ("memory-safe") {
            oapp := create2(0, add(code, 0x20), mload(code), salt)
        }
        if (oapp == address(0) || oapp != predicted) revert CreateFailed();
        delete pToken;
        delete pName;
        delete pSymbol;
        delete pEndpoint;
        delete pSupply;
        delete pMintTo;
        delete pLimit;
        delete pWindow;

        _wire(oapp, salt, spec, here);

        address key = spec.homeToken != address(0) ? spec.homeToken : oftOf(salt);
        _routes[key].push(salt);
        _routesBy[key][spec.creator].push(salt);
        oappOf[salt] = oapp;
        saltOfOApp[oapp] = salt;
        createdAt[salt] = block.number;
        emit RouteCreated(key, salt, oapp, home, spec);
    }

    // ───────────────────────────── internals ─────────────────────────────

    struct Cfg {
        SetConfigParam[] send;
        SetConfigParam[] recv;
        EnforcedOptionParam[] opts;
        address[] dvns;
    }

    function _wire(address oapp, bytes32 salt, Spec calldata spec, UniLzChains.Chain memory here) private {
        uint256 m = spec.chains.length - 1;
        Cfg memory c = Cfg(new SetConfigParam[](2 * m), new SetConfigParam[](m), new EnforcedOptionParam[](2 * m), new address[](2));
        (c.dvns[0], c.dvns[1]) = here.dvnLzLabs < here.dvnTwinstake
            ? (here.dvnLzLabs, here.dvnTwinstake)
            : (here.dvnTwinstake, here.dvnLzLabs);
        uint256 k;
        for (uint256 i; i < spec.chains.length; ++i) {
            if (spec.chains[i] == block.chainid) continue;
            _lane(oapp, salt, spec, here, spec.chains[i], c, k++);
        }
        ILayerZeroEndpointV2 ep = ILayerZeroEndpointV2(here.endpoint);
        ep.setConfig(oapp, here.sendLib, c.send);
        ep.setConfig(oapp, here.receiveLib, c.recv);
        IUniLzRoute(oapp).setEnforcedOptions(c.opts);
        IUniLzRoute(oapp).setDelegate(address(0));
        IUniLzRoute(oapp).renounceOwnership();
    }

    function _lane(
        address oapp,
        bytes32 salt,
        Spec calldata spec,
        UniLzChains.Chain memory here,
        uint256 cid,
        Cfg memory c,
        uint256 k
    ) private {
        (, UniLzChains.Chain memory d) = UniLzChains.find(cid);
        bool toAdapter = cid == spec.homeChainId && spec.homeToken != address(0);
        IUniLzRoute(oapp).setPeer(d.eid, bytes32(uint256(uint160(toAdapter ? adapterOf(salt) : oftOf(salt)))));
        ILayerZeroEndpointV2(here.endpoint).setSendLibrary(oapp, d.eid, here.sendLib);
        ILayerZeroEndpointV2(here.endpoint).setReceiveLibrary(oapp, d.eid, here.receiveLib, 0);
        c.send[2 * k] = SetConfigParam(d.eid, CONFIG_EXECUTOR, abi.encode(ExecutorConfig(MAX_MESSAGE_SIZE, here.executor)));
        // outgoing: wait for THIS chain's confirmations; incoming: the SOURCE chain's
        c.send[2 * k + 1] = SetConfigParam(d.eid, CONFIG_ULN, abi.encode(_uln(here.confirmations, c.dvns)));
        c.recv[k] = SetConfigParam(d.eid, CONFIG_ULN, abi.encode(_uln(d.confirmations, c.dvns)));
        bytes memory o = OptionsBuilder.addExecutorLzReceiveOption(OptionsBuilder.newOptions(), toAdapter ? GAS_TO_ADAPTER : GAS_TO_OFT, 0);
        c.opts[2 * k] = EnforcedOptionParam(d.eid, 1, o); // SEND
        c.opts[2 * k + 1] = EnforcedOptionParam(d.eid, 2, o); // SEND_AND_CALL
    }

    function _uln(uint64 confirmations, address[] memory dvns) private pure returns (UlnConfig memory) {
        // optional DVNs explicitly NONE (not DEFAULT), so a later default change cannot add or require anything
        return UlnConfig(confirmations, 2, NIL_DVN_COUNT, 0, dvns, new address[](0));
    }

    function _member(Spec calldata spec, uint256 chainId) private pure returns (bool) {
        for (uint256 i; i < spec.chains.length; ++i) if (spec.chains[i] == chainId) return true;
        return false;
    }

    function _at(bytes32 salt, bytes32 codeHash) private view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), salt, codeHash)))));
    }
}
