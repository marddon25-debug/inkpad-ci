// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

/// @title UniLzChains - the LayerZero V2 chains the UniPad LayerZero route serves, as constants
/// @notice SOURCE: metadata.layerzero-api.com/v1/metadata/deployments (downloaded 2026-11-11):
///   deployments[version 2, stage mainnet] -> endpointV2 / sendUln302 / receiveUln302 / executor;
///   dvns map -> canonicalName "LayerZero Labs" and "Twinstake" (id "nethermind"), non-deprecated, NOT lzReadCompatible.
/// Re-verified on chain 2026-11-12 by web/scripts/lz-verify-chain.mjs --all: code at every address, endpoint eid(),
/// both libraries registered, and both DVNs + the executor quote every one of the 30 lanes between these chains.
/// Canary is never used. Confirmations = the ones LayerZero's own default configs use for each chain on its real lanes.
/// web/lib/multichain/lzChains.ts carries the same table; web/scripts/lz.test.mjs checks the two agree.
library UniLzChains {
    struct Chain {
        uint256 chainId;
        uint32 eid;
        address endpoint;
        address sendLib; // SendUln302
        address receiveLib; // ReceiveUln302
        address executor;
        address dvnLzLabs;
        address dvnTwinstake;
        uint64 confirmations; // block confirmations a message leaving THIS chain waits for
    }

    uint256 internal constant COUNT = 6;

    function at(uint256 i) internal pure returns (Chain memory) {
        if (i == 0) {
            return Chain(56, 30102, 0x1a44076050125825900e736c501f859c50fE728c, 0x9F8C645f2D0b2159767Bd6E0839DE4BE49e823DE,
                0xB217266c3A98C8B2709Ee26836C98cf12f6cCEC1, 0x3ebD570ed38B1b3b4BC886999fcF507e9D584859,
                0xfD6865c841c2d64565562fCc7e05e619A30615f0, 0x31F748a368a893Bdb5aBB67ec95F232507601A73, 20); // BNB Chain
        }
        if (i == 1) {
            return Chain(143, 30390, 0x6F475642a6e85809B1c36Fa62763669b1b48DD5B, 0xC39161c743D0307EB9BCc9FEF03eeb9Dc4802de7,
                0xe1844c5D63a9543023008D332Bd3d2e6f1FE1043, 0x4208D6E27538189bB48E603D6123A94b8Abe0A0b,
                0x282b3386571f7f794450d5789911a9804FA346b4, 0xaCDe1f22EEAb249d3ca6Ba8805C8fEe9f52a16e7, 4); // Monad
        }
        if (i == 2) {
            return Chain(999, 30367, 0x3A73033C0b1407574C76BdBAc67f126f6b4a9AA9, 0xfd76d9CB0Bac839725aB79127E7411fe71b1e3CA,
                0x7cacBe439EaD55fa1c22790330b12835c6884a91, 0x41Bdb4aa4A63a5b2Efc531858d3118392B1A1C3d,
                0xc097ab8CD7b053326DFe9fB3E3a31a0CCe3B526f, 0x8E49eF1DfAe17e547CA0E7526FfDA81FbaCA810A, 1); // HyperEVM
        }
        if (i == 3) {
            return Chain(4663, 30416, 0x6F475642a6e85809B1c36Fa62763669b1b48DD5B, 0xC39161c743D0307EB9BCc9FEF03eeb9Dc4802de7,
                0xe1844c5D63a9543023008D332Bd3d2e6f1FE1043, 0x4208D6E27538189bB48E603D6123A94b8Abe0A0b,
                0xd01ae6905d48315f7bE10C7330aeCF8360Ef5b12, 0x0Ffe02DF012299A370D5dd69298A5826EAcaFdF8, 5); // Robinhood Chain
        }
        if (i == 4) {
            return Chain(5042, 30417, 0x6F475642a6e85809B1c36Fa62763669b1b48DD5B, 0xC39161c743D0307EB9BCc9FEF03eeb9Dc4802de7,
                0xe1844c5D63a9543023008D332Bd3d2e6f1FE1043, 0x4208D6E27538189bB48E603D6123A94b8Abe0A0b,
                0xa2447e5B58D357c49Bf74B50B14421e6A100e525, 0x9E0E95Ede70F680f74480b510FF9f45C70e3da80, 5); // Arc
        }
        if (i == 5) {
            return Chain(8453, 30184, 0x1a44076050125825900e736c501f859c50fE728c, 0xB5320B0B3a13cC860893E2Bd79FCd7e13484Dda2,
                0xc70AB6f32772f59fBfc23889Caf4Ba3376C84bAf, 0x2CCA08ae69E0C44b18a57Ab2A87644234dAebaE4,
                0x9e059a54699a285714207b43B055483E78FAac25, 0xcd37CA043f8479064e10635020c65FfC005d36f6, 10); // Base
        }
        revert("UniLzChains: index");
    }

    function find(uint256 chainId) internal pure returns (bool ok, Chain memory c) {
        for (uint256 i; i < COUNT; ++i) {
            c = at(i);
            if (c.chainId == chainId) return (true, c);
        }
    }
}
