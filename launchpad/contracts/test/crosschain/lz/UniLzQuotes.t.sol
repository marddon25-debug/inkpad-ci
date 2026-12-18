// SPDX-License-Identifier: MIT
pragma solidity ^0.8.22;

import {console2} from "forge-std/Test.sol";
import {SendParam, MessagingFee} from "@layerzerolabs/oft-evm/contracts/interfaces/IOFT.sol";
import {UniLzFactory} from "../../../src/crosschain/lz/UniLzFactory.sol";
import {UniLzChains} from "../../../src/crosschain/lz/UniLzChains.sol";
import {LzHarness} from "./LzHarness.sol";

interface IQuote {
    function quoteSend(SendParam calldata p, bool payInLz) external view returns (MessagingFee memory);
}

/// quoteSend on every lane, against LayerZero's live contracts (forks of each chain at its latest block): the factory and
/// a route are created on each fork, then each side quotes a transfer to every other member with the route's pinned DVNs
/// (LayerZero Labs + Twinstake) and executor. web/scripts/lz-quote-usd.mjs turns the "QUOTE" lines into USD.
///   forge test --match-path 'test/crosschain/lz/UniLzQuotes.t.sol' -vv            (Arc, Base, BNB Chain)
///   LZ_QUOTE_ALL=1 forge test --match-path 'test/crosschain/lz/UniLzQuotes.t.sol' -vv   (+ Robinhood, Monad, HyperEVM)
contract UniLzQuotesTest is LzHarness {
    function _rpc(uint256 chainId) internal view returns (string memory) {
        if (chainId == 5042) return vm.envOr("ARC_FORK_RPC", string("https://arc.drpc.org"));
        if (chainId == 8453) return vm.envOr("BASE_FORK_RPC", string("https://mainnet.base.org"));
        if (chainId == 56) return vm.envOr("BSC_FORK_RPC", string("https://bsc-dataseed.bnbchain.org"));
        if (chainId == 4663) return vm.envOr("RH_FORK_RPC", string("https://rpc.mainnet.chain.robinhood.com"));
        if (chainId == 143) return vm.envOr("MONAD_FORK_RPC", string("https://rpc.monad.xyz"));
        return vm.envOr("HYPEREVM_FORK_RPC", string("https://rpc.hypurrscan.io"));
    }

    function test_quoteEveryLane() public {
        bool all = vm.envOr("LZ_QUOTE_ALL", false);
        uint256 n = all ? 6 : 3;
        uint256[] memory ids = new uint256[](n);
        if (all) (ids[0], ids[1], ids[2], ids[3], ids[4], ids[5]) = (56, 143, 999, 4663, 5042, 8453);
        else (ids[0], ids[1], ids[2]) = (56, 5042, 8453);
        // native-mode spec: the same OFT on every chain; Arc home
        UniLzFactory.Spec memory sp = UniLzFactory.Spec(5042, address(0), address(this), "Quote", "QTE", 1e27, ids, 1e26, 1 hours);
        for (uint256 i; i < n; ++i) {
            vm.createSelectFork(_rpc(ids[i]));
            UniLzFactory f = deployFactory();
            address oapp = f.create(sp);
            (, UniLzChains.Chain memory here) = _find(ids[i]);
            for (uint256 j; j < n; ++j) {
                if (j == i) continue;
                (, UniLzChains.Chain memory d) = _find(ids[j]);
                MessagingFee memory fee =
                    IQuote(oapp).quoteSend(SendParam(d.eid, bytes32(uint256(uint160(address(this)))), 1e18, 0, "", "", ""), false);
                assertGt(fee.nativeFee, 0);
                console2.log(string.concat("QUOTE ", vm.toString(here.chainId), " ", vm.toString(d.chainId), " ", vm.toString(fee.nativeFee)));
            }
        }
    }

    function _find(uint256 id) internal pure returns (bool, UniLzChains.Chain memory) {
        return UniLzChains.find(id);
    }
}
