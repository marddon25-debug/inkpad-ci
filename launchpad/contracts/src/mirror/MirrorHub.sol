// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Client} from "./ccip/Client.sol";
import {MirrorHubBase} from "./MirrorHubBase.sol";

/// @title MirrorHub
/// @notice Arc hub for mirrors whose reserve is the UniPad vault program on SOLANA (direct CCIP
///         lane). Shared behaviour (mint, multiplier sync, controls) is in MirrorHubBase.
///
///   RELEASE (Arc -> Solana)  abi.encodePacked(uint8 2, bytes32 mint, bytes32 destTokenAccount, uint64 amount, uint64 nonce)
///   with the vault's ccip_receive accounts in SVMExtraArgsV1 (the program re-checks every one).
contract MirrorHub is MirrorHubBase {
    /// @notice The vault program id (the RELEASE receiver) and its global accounts, in its
    ///         ccip_receive order: [state PDA, vault authority PDA]. Per-stock accounts in StockCfg.
    bytes32 public solanaProgram;
    bytes32 public solanaState;
    bytes32 public solanaVaultAuthority;
    uint32 public releaseComputeUnits = 200_000;

    struct StockCfg {
        bytes32 solMint;
        bytes32 vaultTokenAccount; // the vault authority's token account for solMint
        bytes32 tokenProgram; // Token or Token-2022 program owning solMint
        bytes32 mintCfg; // the vault's cfg PDA for solMint (holds its release limit)
        bool listed;
        bool paused;
    }

    mapping(address => StockCfg) internal _stock;

    event VaultWired(bytes32 program, bytes32 sender, bytes32 state, bytes32 vaultAuthority);

    constructor(address router_, uint64 solanaSelector_, address owner_, address guardian_)
        MirrorHubBase(router_, solanaSelector_, owner_, guardian_)
    {}

    /// @notice Kept for integrations that read it this way (the desk, the app).
    function stockOf(address token)
        external
        view
        returns (bytes32 solMint, bytes32 vaultTokenAccount, bytes32 tokenProgram, bool isListed, bool isPaused)
    {
        StockCfg memory c = _stock[token];
        return (c.solMint, c.vaultTokenAccount, c.tokenProgram, listed[token], stockPaused[token]);
    }

    function solanaSender() external view returns (bytes32) {
        return remoteSender;
    }

    function solanaSelector() external view returns (uint64) {
        return remoteSelector;
    }

    function _releaseMessage(address token, uint256 amount, bytes32 dest, uint64 nonce)
        internal
        view
        override
        returns (Client.EVM2AnyMessage memory)
    {
        StockCfg memory c = _stock[token];
        bytes32[] memory accounts = new bytes32[](7);
        accounts[0] = solanaState;
        accounts[1] = solanaVaultAuthority;
        accounts[2] = c.solMint;
        accounts[3] = c.vaultTokenAccount;
        accounts[4] = dest;
        accounts[5] = c.tokenProgram;
        accounts[6] = c.mintCfg;
        // the vault's token account, the destination, and the cfg (its release limit is spent)
        uint64 writable = (uint64(1) << 3) | (uint64(1) << 4) | (uint64(1) << 6);
        return Client.EVM2AnyMessage({
            receiver: abi.encode(solanaProgram),
            data: abi.encodePacked(KIND_RELEASE, c.solMint, dest, uint64(amount), nonce),
            tokenAmounts: new Client.EVMTokenAmount[](0),
            feeToken: address(0),
            extraArgs: Client._svmArgsToBytes(
                Client.SVMExtraArgsV1({
                    computeUnits: releaseComputeUnits,
                    accountIsWritableBitmap: writable,
                    allowOutOfOrderExecution: true,
                    tokenReceiver: bytes32(0),
                    accounts: accounts
                })
            )
        });
    }

    function _checkRelease(address, uint256 amount, bytes32) internal pure override {
        if (amount > type(uint64).max) revert AmountTooLarge(); // Solana token amounts are u64
    }

    /// @notice Burn and release on Solana to `destTokenAccount` (a token account for the stock's mint;
    ///         if it doesn't exist the release fails and stays retryable until it does).
    function redeem(address token, uint256 amount, bytes32 destTokenAccount) external payable returns (bytes32) {
        return _redeem(token, amount, destTokenAccount);
    }

    /// @notice Deploy and list the mirror of one Solana token.
    function listStock(
        string calldata name_,
        string calldata symbol_,
        uint8 decimals_,
        bytes32 solMint,
        bytes32 vaultTokenAccount,
        bytes32 tokenProgram,
        bytes32 mintCfg
    ) external onlyOwner returns (address token) {
        if (mintCfg == bytes32(0)) revert BadMessage();
        token = _list(name_, symbol_, decimals_, solMint);
        _stock[token] = StockCfg(solMint, vaultTokenAccount, tokenProgram, mintCfg, true, false);
    }

    /// @notice One-shot: once wired, the accepted sender can never change, so no key the owner holds
    ///         can ever become a minter.
    function wireVault(bytes32 program, bytes32 sender, bytes32 state, bytes32 vaultAuthority) external onlyOwner {
        if (program == bytes32(0) || state == bytes32(0) || vaultAuthority == bytes32(0)) revert BadMessage();
        _wireSender(sender);
        solanaProgram = program;
        solanaState = state;
        solanaVaultAuthority = vaultAuthority;
        emit VaultWired(program, sender, state, vaultAuthority);
    }

    function setReleaseComputeUnits(uint32 cu) external onlyOwner {
        releaseComputeUnits = cu;
    }
}
