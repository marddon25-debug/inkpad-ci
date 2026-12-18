// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test, console2} from "forge-std/Test.sol";
import {MirrorVaultEvm} from "../src/mirror/MirrorVaultEvm.sol";
import {MirrorRelay} from "../src/mirror/MirrorRelay.sol";
import {MirrorHubEvm} from "../src/mirror/MirrorHubEvm.sol";
import {MirrorToken} from "../src/mirror/MirrorToken.sol";

/// Mainnet forks against the REAL CCIP routers on each hop of the Robinhood route: every message
/// the vault, the relay and the hub build must be accepted (fee-quoted and sent) by the real router.
/// Run: forge test --match-path test/MirrorRelayFork.t.sol  (RH_RPC_URL / BASE_RPC_URL / ARC_RPC_URL)
contract MirrorRelayForkTest is Test {
    uint64 constant RH = 6180753054346818345;
    uint64 constant BASE = 15971525489660198786;
    uint64 constant ARC = 6370580034781731079;
    address constant RH_ROUTER = 0x06fC836cf9839B1cd891C440A0a45242DA6Ae1c9;
    address constant BASE_ROUTER = 0x881e3A65B4d4a04dD529061dd0071cf975F58bCD;
    address constant ARC_ROUTER = 0xB79791184973589c38e114D43Eb8E4588C283A18;
    address constant RH_AAPL = 0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9; // Robinhood Stock Token (catalog)

    function test_fork_robinhood_vault_hop1_real_router() public {
        vm.createSelectFork(vm.envOr("RH_RPC_URL", string("https://rpc.mainnet.chain.robinhood.com")));
        address owner = makeAddr("owner");
        MirrorVaultEvm vault = new MirrorVaultEvm(RH_ROUTER, BASE, owner);
        vm.startPrank(owner);
        vault.wireRelay(makeAddr("relay"));
        vault.listToken(RH_AAPL, 0);
        vm.stopPrank();
        uint256 fee = vault.quoteDeposit(RH_AAPL, 1e18, makeAddr("arcUser"));
        console2.log("RH -> Base deposit fee (wei ETH):", fee);
        assertGt(fee, 0);
        // the real token's multiplier is readable and the sync message is accepted too
        uint256 sfee = vault.quoteSyncMultiplier(RH_AAPL);
        console2.log("RH -> Base multiplier sync fee (wei ETH):", sfee);
        address alice = makeAddr("alice");
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        bytes32 id = vault.syncMultiplier{value: sfee}(RH_AAPL);
        assertTrue(id != bytes32(0));
    }

    function test_fork_base_relay_hop2_real_router_both_ways() public {
        vm.createSelectFork(vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org")));
        address owner = makeAddr("owner");
        MirrorRelay relay = new MirrorRelay(BASE_ROUTER, RH, ARC, owner);
        vm.prank(owner);
        relay.wire(makeAddr("vault"), makeAddr("hub"));
        bytes memory mintMsg = abi.encode(uint8(1), bytes32(uint256(uint160(RH_AAPL))), makeAddr("arcUser"), uint256(1e18), uint64(0));
        (uint256 toHub, uint256 toVault) = relay.quoteForward(mintMsg);
        console2.log("Base -> Arc forward fee (wei ETH):", toHub);
        console2.log("Base -> RH forward fee (wei ETH):", toVault);
        assertGt(toHub, 0);
        assertGt(toVault, 0);
        // a real forward out of the float: deliver as the router would
        vm.deal(address(relay), 1 ether);
        vm.prank(BASE_ROUTER);
        (bool ok,) = address(relay).call(abi.encodeWithSelector(MirrorRelay.ccipReceive.selector, _msg(RH, makeAddr("vault"), mintMsg))); require(ok, "forward");
        assertEq(address(relay).balance, 1 ether - toHub);
    }

    function test_fork_arc_hub_release_real_router() public {
        vm.createSelectFork(vm.envOr("ARC_RPC_URL", string("https://arc.drpc.org")));
        address owner = makeAddr("owner");
        MirrorHubEvm hub = new MirrorHubEvm(ARC_ROUTER, BASE, owner, owner);
        vm.startPrank(owner);
        hub.wireRelay(makeAddr("relay"));
        address t = hub.listStock("Uni Apple", "UniAAPL", 18, RH_AAPL);
        hub.setMintLimit(t, 100e18, 1e18);
        vm.stopPrank();
        address alice = makeAddr("alice");
        vm.prank(ARC_ROUTER);
        (bool ok,) = address(hub).call(abi.encodeWithSelector(MirrorRelay.ccipReceive.selector, _msg(BASE, makeAddr("relay"), abi.encode(uint8(1), bytes32(uint256(uint160(RH_AAPL))), alice, uint256(50e18), uint64(0))))); require(ok, "mint");
        assertEq(MirrorToken(t).balanceOf(alice), 50e18);
        uint256 fee = hub.quoteRedeemTo(t, 50e18, alice);
        console2.log("Arc -> Base release fee (native USDC, 18dp):", fee);
        vm.deal(alice, fee);
        vm.prank(alice);
        hub.redeem{value: fee}(t, 50e18, alice); // 50 whole 18-dp tokens: past Solana's u64 cap, fine here
        assertEq(MirrorToken(t).totalSupply(), 0);
    }

    function _msg(uint64 source, address sender, bytes memory data) internal pure returns (Client_.Msg memory m) {
        m = Client_.Msg(keccak256(data), source, abi.encode(sender), data, new Client_.Tok[](0));
    }
}

library Client_ {
    struct Tok { address token; uint256 amount; }
    struct Msg { bytes32 messageId; uint64 sourceChainSelector; bytes sender; bytes data; Tok[] destTokenAmounts; }
}
