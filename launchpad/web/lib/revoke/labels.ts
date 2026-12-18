// Who a spender is, and what the quick check looks at. Pure data: no network.
//
// A label is only ever a hint beside the full address. "known" means a widely used protocol contract at its published
// address, NOT that the approval is safe to keep: any approval can be used if that contract or its owner is abused.
import { PERMIT2 } from "@/lib/revoke/discover";

export type SpenderTone = "unipad" | "known" | "danger";
export interface SpenderLabel { name: string; tone: SpenderTone }

/** Deployed at the same address on every chain they exist on. */
const EVERYWHERE: Record<string, string> = {
  [PERMIT2.toLowerCase()]: "Permit2 (Uniswap)",
  "0x1111111254eeb25477b68fb85ed929f73a960582": "1inch router v5",
  "0x111111125421ca6dc452d289314280a0f8842a65": "1inch router v6",
  "0x0000000000001ff3684f28c67538d4d072c22734": "0x AllowanceHolder",
  "0xc92e8bdf79f0507f65a392b0ab4667716bfe0110": "CoW Protocol",
  "0x1231deb6f5749ef6ce6943a275a1d3e7486f4eae": "LI.FI bridge",
  "0x6a000f20005980200259b80c5102003040001068": "ParaSwap v6",
  "0x6131b5fae19ea4f9d964eac0408e4408b66337b5": "KyberSwap router",
  "0x1e0049783f008a0085193e00003d00cd54003c71": "OpenSea",
  "0x28b5a0e9c621a5badaa536219b3a228c8168cf5d": "Circle CCTP bridge",
};
/** Published per-chain addresses (chain id → address → name). */
const ON_CHAIN: Record<number, Record<string, string>> = {
  1: {
    "0x7a250d5630b4cf539739df2c5dacb4c659f2488d": "Uniswap v2 router",
    "0xe592427a0aece92de3edee1f18e0157c05861564": "Uniswap v3 router",
    "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45": "Uniswap router 02",
    "0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad": "Uniswap Universal Router",
    "0x66a9893cc07d91d95644aedd05d03f95e1dba8af": "Uniswap Universal Router (v4)",
    "0xc36442b4a4522e871399cd717abdd847ab11fe88": "Uniswap v3 positions",
    "0xdef1c0ded9bec7f1a1670819833240f027b25eff": "0x exchange",
    "0x216b4b4ba9f3e719726886d34a177484278bfcae": "ParaSwap v5",
    "0xd9e1ce17f2641f24ae83637ab66a2cca9c378b9f": "SushiSwap router",
    "0x87870bca3f3fd6335c3f4ce8392d69350b4fa4e2": "Aave v3",
    "0x00000000000111abe46ff893f3b2fdf1f759a8a8": "Blur",
    "0x13f4ea83d0bd40e75c8222255bc855a974568dd4": "PancakeSwap router",
  },
  8453: {
    "0x3fc91a3afd70395cd496c647d5a6cc9d4b2b7fad": "Uniswap Universal Router",
    "0x6ff5693b99212da76ad316178a184ab56d299b43": "Uniswap Universal Router (v4)",
    "0x2626664c2603336e57b271c5c0b26f421741e481": "Uniswap router 02",
    "0x03a520b32c04bf3beef7beb72e919cf822ed34f1": "Uniswap v3 positions",
    "0xcf77a3ba9a5ca399b7c97c74d54e5b1beb874e43": "Aerodrome router",
    "0xdef1c0ded9bec7f1a1670819833240f027b25eff": "0x exchange",
    "0x19ceead7105607cd444f5ad10dd51356436095a1": "Odos router",
    "0xa238dd80c259a72e81d7e4664a9801593f98d1c5": "Aave v3",
  },
  56: {
    "0x10ed43c718714eb63d5aa57b78b54704e256024e": "PancakeSwap v2 router",
    "0x13f4ea83d0bd40e75c8222255bc855a974568dd4": "PancakeSwap router",
    "0x1b81d678ffb9c0263b24a97847620c99d213eb14": "PancakeSwap v3 router",
    "0x1a0a18ac4becddbd6389559687d1a73d8927e416": "PancakeSwap Universal Router",
    "0x4dae2f939acf50408e13d58534ff8c2776d45265": "Uniswap Universal Router",
    "0xdef1c0ded9bec7f1a1670819833240f027b25eff": "0x exchange",
    "0x216b4b4ba9f3e719726886d34a177484278bfcae": "ParaSwap v5",
    "0x89b8aa89fdd0507a99d334cbe3c808fafc7d850e": "Odos router",
  },
  10: { "0xe592427a0aece92de3edee1f18e0157c05861564": "Uniswap v3 router", "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45": "Uniswap router 02", "0xc36442b4a4522e871399cd717abdd847ab11fe88": "Uniswap v3 positions", "0x794a61358d6845594f94dc1db02a252b5b4814ad": "Aave v3" },
  137: { "0xe592427a0aece92de3edee1f18e0157c05861564": "Uniswap v3 router", "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45": "Uniswap router 02", "0xc36442b4a4522e871399cd717abdd847ab11fe88": "Uniswap v3 positions", "0x794a61358d6845594f94dc1db02a252b5b4814ad": "Aave v3", "0xdef1c0ded9bec7f1a1670819833240f027b25eff": "0x exchange" },
  42161: { "0xe592427a0aece92de3edee1f18e0157c05861564": "Uniswap v3 router", "0x68b3465833fb72a70ecdf485e0e4c7bd8665fc45": "Uniswap router 02", "0xc36442b4a4522e871399cd717abdd847ab11fe88": "Uniswap v3 positions", "0x794a61358d6845594f94dc1db02a252b5b4814ad": "Aave v3", "0xdef1c0ded9bec7f1a1670819833240f027b25eff": "0x exchange" },
  43114: { "0x794a61358d6845594f94dc1db02a252b5b4814ad": "Aave v3", "0xdef1c0ded9bec7f1a1670819833240f027b25eff": "0x exchange" },
};

/** The label for a spender. `own` = this deployment's contracts on that chain, `danger` = addresses known to take
 *  funds; both are passed in so this file stays pure. Danger wins over everything. */
export function spenderLabel(chainId: number, spender: string, extra: { own?: ReadonlyMap<string, string>; danger?: ReadonlyMap<string, string> } = {}): SpenderLabel | null {
  const a = spender.toLowerCase();
  const bad = extra.danger?.get(a);
  if (bad) return { name: bad, tone: "danger" };
  const mine = extra.own?.get(a);
  if (mine) return { name: mine, tone: "unipad" };
  const name = ON_CHAIN[chainId]?.[a] ?? EVERYWHERE[a];
  return name ? { name, tone: "known" } : null;
}

/** The well-known spenders on a chain: what the quick check tests each token against. */
export function knownSpenders(chainId: number, own?: ReadonlyMap<string, string>): string[] {
  return [...new Set([...Object.keys(EVERYWHERE), ...Object.keys(ON_CHAIN[chainId] ?? {}), ...(own ? [...own.keys()] : [])])];
}

/** Popular tokens on chains that cannot be scanned from logs, for the quick check (the chain's own USDC is added by
 *  the caller). A quick check finds real approvals but is NOT a scan: it only sees these tokens, and any the visitor
 *  adds, against the well-known spenders. */
export const QUICK_TOKENS: Readonly<Record<number, readonly string[]>> = {
  8453: [
    "0x833589fcd6edb6e08f4c7c32d4f71b54bda02913", "0x4200000000000000000000000000000000000006", "0xd9aaec86b65d86f6a7b5b1b0c42ffa531710b6ca",
    "0x50c5725949a6f0c72e6c4a641f24049a917db0cb", "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", "0x2ae3f1ec7f1f5012cfeab0185bfc7aa3cf0dec22",
    "0x940181a94a35a4569e4529a3cdfb74e38fd98631", "0xfde4c96c8593536e31f229ea8f37b2ada2699bb2", "0x4ed4e862860bed51a9570b96d89af5e1b0efefed",
  ],
  56: [
    "0x55d398326f99059ff775485246999027b3197955", "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
    "0xe9e7cea3dedca5984780bafc599bd69add087d56", "0x0e09fabb73bd3ade0a17ecc321fd13a19e81ce82", "0x2170ed0880ac9a755fd29b2688956bd959f933f8",
    "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c", "0x1af3f329e8be154074d8769d1ffa4ee058b1dbc3", "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409",
  ],
  143: ["0x3bd359c1119da7da1d913d1c4d2b7c461115433a"],
  480: ["0x4200000000000000000000000000000000000006", "0x2cfc85d8e48f8eab294be644d9e25c3030863003"],
  1329: ["0xe30fedd158a2e3b13e9badaeabafc5516e95e8c7"],
  25: ["0x5c7f8a570d578ed84e63fdfa7b1ee72deae1ae23"],
  50: ["0x951857744785e80e2de051c32ee7b25f9c458c42"],
};
