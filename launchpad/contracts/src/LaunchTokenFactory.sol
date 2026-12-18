// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {LaunchToken} from "./LaunchToken.sol";

/// @title LaunchTokenFactory
/// @notice Deploys `LaunchToken`s on behalf of an orchestrator that must not embed the
/// token's bytecode itself.
///
/// WHY THIS EXISTS - two concrete reasons, both load-bearing:
///
/// 1. COMPILATION UNITS. `src/v4/**` is pinned (foundry.toml) to cancun + via_ir +
///    optimizer_runs 44444444, because that is what v4-core requires. An importing
///    contract and its imports are ONE compilation unit, so if V4Launcher imported
///    LaunchToken directly, LaunchToken would be compiled a SECOND time under those
///    settings - and the duplicate would take over `out/LaunchToken.sol/LaunchToken.json`
///    (verified: it becomes cancun/44444444 bytecode). That is the artifact the web app
///    verifies the ALREADY-DEPLOYED v3 tokens against, so the v3 verification would break.
///    Calling this factory through an interface keeps the two worlds in separate units.
///
/// 2. THE `setPair` GUARANTEE. LaunchToken's transfer tax only exists once `setPair` is
///    called, and only its `launchpad` (= its deployer, `msg.sender` in the constructor)
///    may call it. Deploying through this factory makes the FACTORY the launchpad - and
///    this factory exposes no `setPair`, no `setExempt`, no `setDistributor`. So a v4
///    launch's token can never become fee-on-transfer: not by policy, but because no
///    contract on earth holds the key. The hook does all the taxing instead.
///
/// Permissionless on purpose: it only ever produces plain ERC-20s and hands the entire
/// supply to its caller, so there is nothing to gate. Salts are namespaced per caller
/// (`keccak256(msg.sender, salt)`) so no one can squat the address another orchestrator
/// is about to deploy to.
contract LaunchTokenFactory {
    event TokenCreated(address indexed token, address indexed creator, address indexed by);

    /// @notice Deploy a LaunchToken and forward the whole supply to the caller.
    /// @param salt caller-scoped CREATE2 salt. A caller whose launch is griefed by someone
    ///        pre-initializing the pool for the predicted address simply retries with a
    ///        different salt and lands on a different token address.
    function create(
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        uint256 supply,
        address creator,
        uint16 baseTaxBps,
        uint16 launchTaxBps,
        uint32 launchTaxDuration,
        address treasury,
        bytes32 salt
    ) external returns (address token) {
        LaunchToken t = new LaunchToken{salt: keccak256(abi.encode(msg.sender, salt))}(
            name_, symbol_, supply, creator, metadataURI_, baseTaxBps, launchTaxBps, launchTaxDuration, treasury
        );
        // The constructor mints to the deployer (this factory); the orchestrator needs it.
        require(t.transfer(msg.sender, supply), "factory: transfer failed");
        token = address(t);
        emit TokenCreated(token, creator, msg.sender);
    }

    /// @notice The address `create` would deploy to, so a caller can check for a squatter
    /// (or a griefer's pre-initialized pool) before spending gas.
    function predict(
        address caller,
        bytes32 salt,
        string calldata name_,
        string calldata symbol_,
        string calldata metadataURI_,
        uint256 supply,
        address creator,
        uint16 baseTaxBps,
        uint16 launchTaxBps,
        uint32 launchTaxDuration,
        address treasury
    ) external view returns (address) {
        bytes32 initCodeHash = keccak256(
            abi.encodePacked(
                type(LaunchToken).creationCode,
                abi.encode(
                    name_, symbol_, supply, creator, metadataURI_, baseTaxBps, launchTaxBps, launchTaxDuration, treasury
                )
            )
        );
        return address(
            uint160(
                uint256(
                    keccak256(
                        abi.encodePacked(bytes1(0xFF), address(this), keccak256(abi.encode(caller, salt)), initCodeHash)
                    )
                )
            )
        );
    }
}
