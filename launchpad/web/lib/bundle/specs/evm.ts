// The EVM chains' bundle specs (pure). UniPad launches trade on the pad's own route (lib/client/bundle/padRoute.ts); any
// other token on these chains trades through the KyberSwap aggregator (every DEX and pad pool it indexes), each bundle wallet its own transaction; gas and the quote are the chain's native coin.
import { getAddress } from "viem";
import { isEvmAddress, type ChainSpec } from "@/lib/bundle/adapter";

/** chain key (lib/chains.ts) → KyberSwap's chain slug. */
export const KYBER_SLUG: Record<string, string> = { robinhood: "robinhood", "base-mainnet": "base", "bsc-mainnet": "bsc", "monad-mainnet": "monad" };

function evmSpec(chain: string, label: string, explorer: string, gas: string, notes: string[] = []): ChainSpec {
  return {
    chain, family: "evm", label,
    limits: {
      maxWallets: 300, gasSymbol: gas, quoteSymbol: gas, quoteDecimals: 18, sameBlockLikely: true,
      notes: [
        `Buys spend ${gas} and sells return ${gas}; every wallet keeps a little ${gas} for its own gas.`,
        "UniPad launches trade on the launchpad's own route (its curve, router or pool); any other token with a pool KyberSwap routes (Uniswap v2/v3/v4 and forks) can be bundled through KyberSwap.",
        ...notes,
      ],
    },
    detect: isEvmAddress,
    normalize: (a) => getAddress(a),
    explorerTx: (h) => `${explorer}/tx/${h}`,
    explorerAddress: (a) => `${explorer}/address/${a}`,
  };
}

export const robinhoodSpec = evmSpec("robinhood", "Robinhood Chain", "https://robinhoodchain.blockscout.com", "ETH");
export const baseSpec = evmSpec("base-mainnet", "Base", "https://basescan.org", "ETH");
export const bscSpec = evmSpec("bsc-mainnet", "BNB Chain", "https://bscscan.com", "BNB", ["A first sell from a wallet also sends one approval transaction."]);
export const monadSpec = evmSpec("monad-mainnet", "Monad", "https://monadscan.com", "MON");
export const EVM_SPECS = [robinhoodSpec, baseSpec, bscSpec, monadSpec];
