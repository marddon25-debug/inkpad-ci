// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {CommunityTreasury} from "./CommunityTreasury.sol";

/// @title CommunityTreasuryFactory - clones one CommunityTreasury per opted-in launch and keeps the public
/// token -> treasury registry the token page reads. No owner, no admin: the implementation, the USDC address and the
/// launchers a treasury may bind to are fixed in the constructor. Never touches a launcher (the deployed AS / ASX /
/// Dyn launchers are not modified); the launch simply sends the creator's bundle allocation to the treasury address.
///
/// Two ways in, both by the launch's creator:
///  1. BEFORE the launch: `create(launcher, 0, ...)` -> pending treasury; pass its address as a `launchAndBundle`
///     recipient (bought at the seed price, premium-exempt); then `CommunityTreasury.bind(token)`.
///  2. AFTER the launch: `create(launcher, token, ...)` binds immediately; fund it by buying with `to = treasury`
///     (PadFeeRouter.v4Buy) or by `deposit`.
contract CommunityTreasuryFactory {
    address public immutable implementation;
    address public immutable usdc;
    mapping(address => bool) public isLauncher;
    address[] internal launchers;

    mapping(address => bool) public isTreasury;
    /// The ONE treasury bound to a token (first bind wins; a second treasury for the same token cannot bind).
    mapping(address => address) public treasuryOf;
    mapping(address => address[]) internal byCreator;
    address[] public allTreasuries;

    error BadLauncher();
    error Auth();
    error AlreadyRegistered();

    event TreasuryCreated(address indexed treasury, address indexed creator, address indexed launcher);
    event TreasuryBound(address indexed token, address indexed treasury);

    constructor(address usdc_, address[] memory launchers_) {
        if (usdc_ == address(0) || launchers_.length == 0) revert BadLauncher();
        implementation = address(new CommunityTreasury());
        usdc = usdc_;
        for (uint256 i; i < launchers_.length; ++i) {
            if (launchers_[i] == address(0)) revert BadLauncher();
            isLauncher[launchers_[i]] = true;
            launchers.push(launchers_[i]);
        }
    }

    function create(
        address launcher,
        address token,
        CommunityTreasury.Config calldata config,
        CommunityTreasury.Disclosure calldata disclosure,
        address[] calldata insiders
    ) external returns (address treasury) {
        if (!isLauncher[launcher]) revert BadLauncher();
        treasury = Clones.clone(implementation);
        isTreasury[treasury] = true;
        byCreator[msg.sender].push(treasury);
        allTreasuries.push(treasury);
        emit TreasuryCreated(treasury, msg.sender, launcher);
        CommunityTreasury(treasury).initialize(msg.sender, launcher, usdc, token, config, disclosure, insiders);
    }

    /// Called by a treasury of this factory when it binds.
    function onBind(address token) external {
        if (!isTreasury[msg.sender]) revert Auth();
        if (treasuryOf[token] != address(0)) revert AlreadyRegistered();
        treasuryOf[token] = msg.sender;
        emit TreasuryBound(token, msg.sender);
    }

    function treasuriesOf(address creator) external view returns (address[] memory) {
        return byCreator[creator];
    }

    function launcherList() external view returns (address[] memory) {
        return launchers;
    }

    function treasuryCount() external view returns (uint256) {
        return allTreasuries.length;
    }
}
