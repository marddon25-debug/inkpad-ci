// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {MirrorHub} from "../src/mirror/MirrorHub.sol";
import {MirrorHubBase} from "../src/mirror/MirrorHubBase.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";

/// Arc mainnet fork: the hub's Solana release message must pass the REAL CCIP router's fee quote
/// (the FeeQuoter validates SVM extra args) and send. Run: forge test --match-path test/MirrorArcFork.t.sol
/// with ARC_RPC_URL set (default https://rpc.mainnet.arc.io).
contract MirrorArcForkTest is Test {
    address constant ROUTER = 0xB79791184973589c38e114D43Eb8E4588C283A18; // CCIP directory, arc-mainnet
    uint64 constant SOLANA = 124615329519749607;

    function test_fork_real_router_quotes_and_sends_release() public {
        vm.createSelectFork(vm.envOr("ARC_RPC_URL", string("https://rpc.mainnet.arc.io")));
        address owner = makeAddr("owner");
        MirrorHub hub = new MirrorHub(ROUTER, SOLANA, owner, owner);
        // Real Solana keys don't matter to the fee quote; nonzero, distinct 32-byte values do.
        vm.startPrank(owner);
        hub.wireVault(keccak256("program"), keccak256("sender"), keccak256("state"), keccak256("auth"));
        address t = hub.listStock("Tesla xStock mirror", "TSLAx.m", 8,
            keccak256("mint"), keccak256("vaultAta"), keccak256("token22"), keccak256("cfg"));
        hub.setMintLimit(t, 100e8, 1e8);
        vm.stopPrank();
        uint256 fee = hub.quoteRedeem(t, 1e8, keccak256("dest"));
        console2.log("CCIP fee (native, 18dp USDC):", fee);
        assertGt(fee, 0);

        // Mint 1 share to alice as the router would, then redeem it for real against the router.
        address alice = makeAddr("alice");
        vm.prank(ROUTER);
        (bool ok,) = address(hub).call(abi.encodeWithSelector(MirrorHubBase.ccipReceive.selector, _mint(t, alice))); require(ok, "mint");
        vm.deal(alice, fee * 2);
        vm.prank(alice);
        bytes32 id = hub.redeem{value: fee * 2}(t, 1e8, keccak256("dest"));
        assertTrue(id != bytes32(0));
        assertEq(MirrorToken(t).balanceOf(alice), 0);
        assertEq(alice.balance, fee, "excess refunded");
        console2.logBytes32(id);
    }

    function _mint(address t, address to) internal view returns (Client_.Msg memory m) {
        t;
        m = Client_.Msg(bytes32(uint256(1)), SOLANA, abi.encodePacked(keccak256("sender")),
            abi.encode(uint8(1), keccak256("mint"), to, uint256(1e8), uint64(1)), new Client_.Tok[](0));
    }
}

library Client_ {
    struct Tok { address token; uint256 amount; }
    struct Msg { bytes32 messageId; uint64 sourceChainSelector; bytes sender; bytes data; Tok[] destTokenAmounts; }
}
