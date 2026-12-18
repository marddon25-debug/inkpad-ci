// THE QUOTE-SIDE ANTI-SNIPE TAX ON THE CLIENT: the caps the launch form offers (read off the chain's pad, never
// assumed), the whitelist staging transaction between launch and trading, and the live "what does THIS wallet pay
// right now" the buy box shows before signing. Math lives in lib/padAntiSnipeMath.ts; wagmi loads lazily.
import { useEffect, useState } from "react";
import { getAddress, type Abi, type Address } from "viem";
import { premiumBpsAt, type AntiSnipeQuote } from "@/lib/padAntiSnipeMath";
import { withBase } from "@/lib/basePath";

const abi = [
  { type: "function", name: "MAX_CURVE_LAUNCH_TAX", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "MAX_CURVE_LAUNCH_TAX_DURATION", stateMutability: "view", inputs: [], outputs: [{ type: "uint32" }] },
  { type: "function", name: "MAX_PREMIUM_EXEMPT", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "premiumExempt", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "bool" }] },
  { type: "function", name: "setPremiumExempt", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "address[]" }, { type: "bool" }], outputs: [] },
] as const satisfies Abi;

async function wagmi() {
  const [a, { wagmiConfig }, { getChain }] = await Promise.all([import("wagmi/actions"), import("@/lib/wagmi"), import("@/lib/chains")]);
  return { ...a, wagmiConfig, getChain };
}

/** What the chain's CURRENT pad allows for a curve launch's anti-snipe tax. */
export interface PadCaps { taxBps: number; windowSec: number; exemptCap: number }
const capsCache = new Map<string, PadCaps | null>();

/** Null on a pad without the quote-side anti-snipe (every pad before it reverts on the getter): the form then
 *  keeps the old 30% token-side control. A transport failure throws, and is not cached. */
export async function readPadCaps(chainId: number, pad: string): Promise<PadCaps | null> {
  const k = `${chainId}:${pad.toLowerCase()}`;
  if (capsCache.has(k)) return capsCache.get(k)!;
  const w = await wagmi();
  const { isRevert } = await import("@/lib/client/rpcErrors");
  const rd = (functionName: "MAX_CURVE_LAUNCH_TAX" | "MAX_CURVE_LAUNCH_TAX_DURATION" | "MAX_PREMIUM_EXEMPT") =>
    w.readContract(w.wagmiConfig, { chainId, address: pad as Address, abi, functionName });
  let caps: PadCaps | null;
  try {
    const [t, d, e] = await Promise.all([rd("MAX_CURVE_LAUNCH_TAX"), rd("MAX_CURVE_LAUNCH_TAX_DURATION"), rd("MAX_PREMIUM_EXEMPT")]);
    caps = { taxBps: Number(t), windowSec: Number(d), exemptCap: Number(e) };
  } catch (e) {
    if (!isRevert(e)) throw e;
    caps = null;
  }
  capsCache.set(k, caps);
  return caps;
}

export function usePadCaps(chainId: number | undefined, pad: string | undefined): PadCaps | null {
  const [caps, setCaps] = useState<PadCaps | null>(null);
  useEffect(() => {
    let off = false;
    setCaps(null);
    if (!chainId || !pad || !/^0x[0-9a-fA-F]{40}$/.test(pad)) return;
    readPadCaps(chainId, pad).then((c) => { if (!off) setCaps(c); }, () => { /* unread = the old control stays */ });
    return () => { off = true; };
  }, [chainId, pad]);
  return caps;
}

/** The whitelist transaction: creator-only on the pad. ONE transaction for the whole list (the cap is 500), so
 *  there is no half-set list for a first buy to freeze. */
export async function setPremiumExemptClient(chainKey: string, pad: string, token: string, who: Address[], v: boolean): Promise<`0x${string}`> {
  const w = await wagmi();
  const cfg = w.getChain(chainKey as never);
  if (w.getAccount(w.wagmiConfig).chainId !== cfg.chainId) await w.switchChain(w.wagmiConfig, { chainId: cfg.chainId });
  const hash = await w.writeContract(w.wagmiConfig, { chainId: cfg.chainId, address: getAddress(pad), abi, functionName: "setPremiumExempt", args: [getAddress(token), who, v] });
  const r = await w.waitForTransactionReceipt(w.wagmiConfig, { hash, chainId: cfg.chainId });
  if (r.status !== "success") throw new Error("The whitelist transaction reverted. If a buy already landed, the whitelist is frozen.");
  return hash;
}

/** Tell the site which wallets were whitelisted, so the token page can list them. The server keeps only the ones
 *  the pad itself confirms. Best effort: the whitelist is on-chain either way. */
export async function publishExempt(chainKey: string, pad: string, token: string, wallets: string[]): Promise<void> {
  try {
    await fetch(withBase("/api/pad/exempt"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chain: chainKey, pad, token, wallets }) });
  } catch { /* the page then shows the on-chain count without the names */ }
}

export interface SnipeNow { premiumBps: number; totalBps: number; exempt: boolean | null; endsAt: number; left: number }

/** What a buy from `wallet` pays right now on a quote-side launch, re-evaluated every second while the window is
 *  open. Null when there is no such launch or the window is over. `exempt` null = not asked yet / no wallet. */
export function useSnipeNow(a: AntiSnipeQuote | undefined, chainId: number | undefined, token: string, wallet: string | undefined): SnipeNow | null {
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  const [exempt, setExempt] = useState<boolean | null>(null);
  const open = !!a && now < a.endsAt;
  useEffect(() => {
    if (!open) return;
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, [open]);
  useEffect(() => {
    let off = false;
    setExempt(null);
    if (!open || !a?.pad || !wallet || !chainId || a.exemptCount === 0) return;
    void wagmi().then((w) => w.readContract(w.wagmiConfig, { chainId, address: a.pad as Address, abi, functionName: "premiumExempt", args: [getAddress(token), getAddress(wallet)] }))
      .then((v) => { if (!off) setExempt(v === true); }, () => { /* unknown stays null: shown as taxed */ });
    return () => { off = true; };
  }, [open, a?.pad, a?.exemptCount, chainId, token, wallet]);
  if (!a || !open) return null;
  const premiumBps = premiumBpsAt(a, now, exempt === true);
  return { premiumBps, totalBps: premiumBps + a.baseBps, exempt, endsAt: a.endsAt, left: Math.max(0, a.endsAt - now) };
}
