// Relay (relay.link) asked FROM THE BROWSER, on the visitor's own IP. Through UniPad's server every visitor shared one
// keyless quota, and Relay answered "Could not process request" to the /tools HYPE route (measured 2026-11-03, while
// the same quote straight from a browser answered). The steps are checked here with the same rules the server uses
// (lib/server/starknet/srcswap.ts checkRelaySteps): only Relay's own contracts on the origin chain, the exact value,
// an approval no larger than the amount.
const RELAY = "https://api.relay.link";
interface RelayChain { id: number; disabled?: boolean; depositEnabled?: boolean; contracts?: Record<string, unknown>; protocol?: { v2?: { depository?: string } } }
interface RelayItem { data?: { from?: string; to?: string; data?: string; value?: string; chainId?: number } }
export interface RelayQuote { steps?: { kind: string; requestId?: string; items: RelayItem[] }[]; details?: { currencyOut?: { amount: string; minimumAmount: string; amountUsd?: string }; timeEstimate?: number }; message?: string }
export interface CheckedSteps { approval: { token: string; spender: string; amount: string } | null; txs: Array<{ to: string; data: string; value: string; chainId: number }>; requestId: string }

let chains: { at: number; list: RelayChain[] } | null = null;
async function relayChains(): Promise<RelayChain[]> {
  if (chains && Date.now() - chains.at < 3_600_000) return chains.list;
  const r = await fetch(`${RELAY}/chains`, { signal: AbortSignal.timeout(10_000) });
  const list = (((await r.json()) as { chains?: RelayChain[] })?.chains ?? []).filter((c) => !c.disabled && c.depositEnabled !== false);
  if (list.length) chains = { at: Date.now(), list };
  return chains?.list ?? [];
}
function relayContracts(c: RelayChain | undefined): Set<string> {
  const out = new Set<string>();
  const add = (v: unknown) => typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && out.add(v.toLowerCase());
  const k = c?.contracts ?? {};
  for (const n of ["relayReceiver", "erc20Router", "approvalProxy"]) add(k[n]);
  const v3 = (k.v3 ?? {}) as Record<string, unknown>;
  add(v3.erc20Router); add(v3.approvalProxy); add(c?.protocol?.v2?.depository);
  return out;
}
const APPROVE = "0x095ea7b3";
const refuse = (why: string) => new Error(`Relay's route didn't check out (${why}); nothing was sent`);
export function checkSteps(j: RelayQuote, w: { chainId: number; user: string; fromToken: string; amount: bigint; allowed: Set<string> }): CheckedSteps {
  const native = /^0x0{40}$/i.test(w.fromToken);
  let approval: CheckedSteps["approval"] = null;
  const txs: CheckedSteps["txs"] = [];
  let requestId = "", value = 0n;
  if (!j.steps?.length) throw refuse("no steps");
  for (const s of j.steps) {
    if (s.kind !== "transaction") throw refuse(`${s.kind} step`);
    requestId = requestId || s.requestId || "";
    for (const it of s.items) {
      const d = it.data;
      if (!d || typeof d.to !== "string" || typeof d.data !== "string") throw refuse("call");
      if (Number(d.chainId) !== w.chainId) throw refuse("chain");
      if (d.from && d.from.toLowerCase() !== w.user.toLowerCase()) throw refuse("sender");
      const to = d.to.toLowerCase();
      if (d.data.toLowerCase().startsWith(APPROVE) && !w.allowed.has(to)) {
        const spender = "0x" + d.data.slice(10 + 24, 10 + 64).toLowerCase();
        const amt = BigInt("0x" + (d.data.slice(10 + 64, 10 + 128) || "0"));
        if (!w.allowed.has(spender)) throw refuse("spender");
        if (amt > w.amount) throw refuse("approval amount");
        if (BigInt(d.value ?? "0") !== 0n) throw refuse("value");
        approval = { token: d.to, spender, amount: String(amt) };
        continue;
      }
      if (!w.allowed.has(to)) throw refuse("contract");
      value += BigInt(d.value ?? "0");
      txs.push({ to: d.to, data: d.data, value: "0x" + BigInt(d.value ?? "0").toString(16), chainId: w.chainId });
    }
  }
  if (!txs.length) throw refuse("no deposit");
  if (value !== (native ? w.amount : 0n)) throw refuse("value");
  return { approval, txs, requestId };
}

/** An EXACT_INPUT quote into native HYPE on HyperEVM, checked. Throws with Relay's own reason. */
export async function relayHypeQuote(p: { user: string; recipient: string; chainId: number; currency: string; amount: bigint }): Promise<CheckedSteps & { out: string; min: string; usd: string | null }> {
  const allowed = relayContracts((await relayChains()).find((c) => c.id === p.chainId));
  if (!allowed.size) throw new Error("Relay does not serve that chain right now");
  const r = await fetch(`${RELAY}/quote`, {
    method: "POST", headers: { "content-type": "application/json" }, signal: AbortSignal.timeout(12_000),
    body: JSON.stringify({ user: p.user, recipient: p.recipient, originChainId: p.chainId, destinationChainId: 999, originCurrency: p.currency, destinationCurrency: "0x0000000000000000000000000000000000000000", amount: p.amount.toString(), tradeType: "EXACT_INPUT" }),
  });
  const j = (await r.json().catch(() => null)) as RelayQuote | null;
  if (!r.ok || !j) throw new Error(j?.message ?? `Relay answered HTTP ${r.status}`);
  return { ...checkSteps(j, { chainId: p.chainId, user: p.user, fromToken: p.currency, amount: p.amount, allowed }), out: j.details?.currencyOut?.amount ?? "0", min: j.details?.currencyOut?.minimumAmount ?? "0", usd: j.details?.currencyOut?.amountUsd ?? null };
}

/** A request's fill status straight from Relay ("unknown" when it does not answer). */
export async function relayStatus(requestId: string): Promise<string> {
  try { const r = await fetch(`${RELAY}/intents/status/v2?requestId=${requestId}`, { signal: AbortSignal.timeout(8_000) }); return ((await r.json()) as { status?: string })?.status ?? "unknown"; }
  catch { return "unknown"; }
}
