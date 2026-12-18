// Wallets that pay no UniPad fee on /tools bulk transfers: the platform owner's wallets (the fee wallets themselves,
// on EVM and Solana), plus any listed in NEXT_PUBLIC_FEE_FREE_WALLETS (comma separated). A run is free when the
// connected wallet (Solana or EVM) is one of them. Circle's and the networks' own fees still apply.
import { SOLARC_FEE_BPS } from "@/lib/solarc/plan";

const OWNER_WALLETS = [
  "0xa6274c9b22C127143B201294EDdc51C344444444", // owner EVM wallet (fee recipient on every chain)
  "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", // owner Solana wallet (fee recipient on Solana)
  "2e1RZT4YMtwH2Jnzm8dNduM9MyCCiNo6Qnmut7GjiUE1", // owner's Phantom (unlocks the bulk wallets)
];
const norm = (a: string) => (a.startsWith("0x") ? a.toLowerCase() : a);
export const FEE_FREE_WALLETS: ReadonlySet<string> = new Set(
  [...OWNER_WALLETS, ...(process.env.NEXT_PUBLIC_FEE_FREE_WALLETS ?? "").split(",")].map((a) => a.trim()).filter(Boolean).map(norm),
);

/** True when any of these (connected) addresses is fee free. */
export const isFeeFree = (...addrs: Array<string | null | undefined>) => addrs.some((a) => !!a && FEE_FREE_WALLETS.has(norm(a)));
/** UniPad's fee in bps for a run started by these addresses: 0 for the owner, else 1%. */
export const feeBpsFor = (...addrs: Array<string | null | undefined>) => (isFeeFree(...addrs) ? 0 : SOLARC_FEE_BPS);
