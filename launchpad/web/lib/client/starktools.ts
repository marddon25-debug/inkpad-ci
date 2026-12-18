"use client";
// StarkTools in the browser: reads through the site's Starknet RPC door (/api/starknet/rpc, which fails over between
// nodes) batched by the multicall, the contracts that commonly hold approvals, and this browser's small journals
// (addresses and transaction hashes only, never a key). Nothing here signs or sends by itself.
import { withBase } from "@/lib/basePath";
import { EKUBO } from "@/lib/starknet/constants";
import { AVNU_EXCHANGE } from "@/lib/starknet/avnu";
import { CURVE, CURVE_V2, CURVE_V3, CURVE_V4 } from "@/lib/starknet/curvePad";
import { STARKPAD_LOCKERS, V2 } from "@/lib/starknet/v2";
import { SN_CCTP_TOKEN_MESSENGER } from "@/lib/client/virtualSignPolicy";
import { runGrouped, SN_MULTICALL, type ViewCall } from "@/lib/starknet/starktools/multicall";
import { pruneJournal, type RevokeSent, type Spender } from "@/lib/starknet/starktools/approvals";
import { normAddress } from "@/lib/starknet/starktools/addresses";

/** JSON-RPC through the door; 429, 5xx and timeouts retry with backoff. */
async function rpc<T>(method: string, params: unknown, tries = 3): Promise<T> {
  for (let t = 0; ; t++) {
    let transient = true, msg = "";
    try {
      const r = await fetch(withBase("/api/starknet/rpc"), { method: "POST", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
      const j = await r.json().catch(() => ({})) as { result?: T; error?: { message?: string } };
      if (j.result !== undefined) return j.result;
      msg = j.error?.message ?? `request failed (${r.status})`;
      transient = r.status === 429 || r.status >= 500;
    } catch (e) { msg = String((e as Error)?.message ?? e); }
    if (!transient || t + 1 >= tries) throw new Error(msg);
    await new Promise((res) => setTimeout(res, 700 * 2 ** t));
  }
}

let aggSel: string | null = null;
async function aggregateSelector(): Promise<string> {
  if (!aggSel) { const { hash } = await import("starknet"); aggSel = hash.getSelectorFromName("aggregate"); }
  return aggSel;
}

/** Every view call, batched (one door call per 50 reads of one contract); null where a read failed. */
export async function readViews(calls: readonly ViewCall[]): Promise<(string[] | null)[]> {
  const sel = await aggregateSelector();
  return runGrouped(calls, (calldata) => rpc<string[]>("starknet_call", { request: { contract_address: SN_MULTICALL, entry_point_selector: sel, calldata }, block_id: "latest" }));
}

/** Contracts that commonly hold approvals on STARKPad's side of Starknet: the swap routes, the launch contracts, the
 *  vault and lockers, Circle's bridge. Built from the app's own constants (the same ones the sign policy knows). */
export function knownSpenders(): Spender[] {
  const out: Spender[] = [];
  const add = (a: unknown, label: string, role: string) => { const x = typeof a === "string" ? normAddress(a) : ""; if (x) out.push({ address: x, label, role }); };
  add(AVNU_EXCHANGE, "AVNU exchange", "avnu");
  add(V2.avnuExchange, "AVNU exchange", "avnu");
  add(process.env.NEXT_PUBLIC_STARKPAD_ROUTER, "STARKPad router", "router");
  add(EKUBO.router, "Ekubo router", "ekuboRouter");
  add(EKUBO.positions, "Ekubo positions", "ekuboPositions");
  add(CURVE.pad, "STARKPad curve pad", "curvePad");
  add(CURVE_V2?.pad, "STARKPad curve pad v2", "curvePad");
  add(CURVE_V3?.pad, "STARKPad curve pad v3", "curvePad");
  add(CURVE_V4?.pad, "STARKPad curve pad v4", "curvePad");
  STARKPAD_LOCKERS.forEach((l) => add(l, "STARKPad locker", "launchLocker"));
  add(V2.vault, "STARKPad vault", "vault");
  add(process.env.NEXT_PUBLIC_STARKPAD_LP_LOCK, "STARKPad LP lock", "lpLock");
  add(SN_CCTP_TOKEN_MESSENGER, "Circle bridge", "cctpMessenger");
  const seen = new Set<string>();
  return out.filter((s) => (seen.has(s.address) ? false : (seen.add(s.address), true)));
}

// ── small journals in this browser ──────────────────────────────────────────────────────────────────────────────
const LIST_KEY = "starkpad:starktools:balances:list";
/** The last checked list (normalised addresses only). */
export function loadSavedList(): string {
  try { const v = JSON.parse(localStorage.getItem(LIST_KEY) ?? "[]") as unknown; return Array.isArray(v) ? v.map(String).filter((a) => normAddress(a)).join("\n") : ""; } catch { return ""; }
}
export function saveList(addresses: readonly string[]) {
  try { localStorage.setItem(LIST_KEY, JSON.stringify(addresses.map(normAddress).filter(Boolean).slice(0, 500))); } catch { /* storage off */ }
}

const REV_KEY = (owner: string) => `starkpad:starktools:revokes:${normAddress(owner)}`;
export function loadRevokes(owner: string): RevokeSent[] {
  try { const v = JSON.parse(localStorage.getItem(REV_KEY(owner)) ?? "[]") as RevokeSent[]; return pruneJournal(Array.isArray(v) ? v : [], Date.now()); } catch { return []; }
}
export function saveRevoke(owner: string, e: RevokeSent) {
  try { localStorage.setItem(REV_KEY(owner), JSON.stringify(pruneJournal([...loadRevokes(owner), e], Date.now()))); } catch { /* storage off: the receipt wait still runs */ }
}
export function dropRevoke(owner: string, hash: string) {
  try { localStorage.setItem(REV_KEY(owner), JSON.stringify(loadRevokes(owner).filter((x) => x.hash !== hash))); } catch { /* */ }
}

/** A browser download of `text` (addresses and amounts only). */
export function downloadText(name: string, text: string, type = "text/csv") {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5_000);
}

/** A token's symbol and decimals through STARKPad's token search, or null. */
export async function readTokenMeta(addr: string): Promise<{ address: string; symbol: string; decimals: number } | null> {
  const a = normAddress(addr);
  if (!a) return null;
  const r = await fetch(withBase(`/api/starknet/route?starknet=1&q=${encodeURIComponent(a)}`)).then((x) => x.json()).catch(() => null) as { tokens?: { address: string; symbol: string; decimals: number }[] } | null;
  const t = r?.tokens?.find((x) => { try { return BigInt(x.address) === BigInt(a); } catch { return false; } });
  return t && Number.isInteger(t.decimals) ? { address: a, symbol: t.symbol, decimals: t.decimals } : null;
}
