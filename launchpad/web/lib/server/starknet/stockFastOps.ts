import "server-only";
// STARKPad stocks fast lane, INSTANT MODE: the three operations that were manual (docs/STOCK_FAST_LANE_GO.md), as
// PLANNERS with an injected io. The scripts scripts/stock-fast-rebalance.mjs, stock-fast-gas.mjs and
// stock-fast-excess.mjs wire them to the chains. Rules shared by all three:
//   - dry run by default: a plan is printed and journalled; nothing is sent without `send: true` (--send);
//   - role-gated: --send needs STOCK_FAST_ROLE to name the operation's role ("rebalance", "gas"); the excess-share
//     plan has no send at all (the cold key never lives on a server);
//   - the kill switch is honoured: while it is on (or unread) nothing is sent; alarms still go out;
//   - every decision, send, refusal and alarm is a journal row (no key, no signature ever reaches it).
// Pure apart from the io: the tests (scripts/stock-fast-ops.test.mjs) drive it with mocked transports.
import { BAND, EXEC_CAPS, GAS, burnPerHour, floatPlan, type FloatAction, type GasSample } from "./stockFastFloat";
import { FAST } from "../../starknet/stockFast";

const USD = 1_000_000n;
const DAY = 86_400_000;

export type OpsRole = "rebalance" | "gas";
export const opsRole = (r: OpsRole, env: NodeJS.ProcessEnv = process.env) => (env.STOCK_FAST_ROLE || "").split(",").map((x) => x.trim()).includes(r);

export interface OpsIo {
  now(): number;
  /** journal row */
  log(row: Record<string, unknown>): void;
  alarm(a: { key: string; level: "page" | "warn"; text: string }): Promise<void>;
  /** the kill switch: null = off; a reason = on. A throw = unread (treated as ON). */
  kill(): Promise<string | null>;
}
/** Is sending allowed now? Returns the refusal, or null. Order: --send, role, kill switch. */
export async function sendGate(io: OpsIo, o: { send: boolean; role: OpsRole; env?: NodeJS.ProcessEnv }): Promise<string | null> {
  if (!o.send) return "dry run (pass --send to act)";
  if (!opsRole(o.role, o.env)) return `STOCK_FAST_ROLE does not name "${o.role}"`;
  let k: string | null;
  try { k = await io.kill(); } catch { k = "the kill switch could not be read"; }
  return k ? `the kill switch is on: ${k}` : null;
}

// ───────────────────────────── (a) float rebalance: Starknet inventory side <-> Robinhood desk float ─────────────────────────────

/** The solver's own addresses (the only recipients any leg may name). */
export interface OwnAddrs { snHot: string; rhHot: string; arc: string | null; cold: string | null }
/** One leg of a rebalance. `auto`: the server may send it (with --send) from a key it already holds; otherwise the
 *  leg is printed as the exact owner commands and the run stops there. */
export interface Leg {
  n: number; what: string; rail: string; amount6: bigint; from: string; recipient: string;
  signer: "hot-sn" | "hot-rh" | "owner-arc" | "cold";
  auto: boolean; why?: string;
  /** auto legs: the Starknet calls the hot account sends */
  calls?: { contract_address: string; entry_point: string; calldata: string[] }[];
  /** owner legs: the exact commands / requests to run by hand */
  commands?: string[];
}
export interface RebalanceRead {
  /** the hot solver's own Starknet USDC (the float rebalances move; never the escrow inventory) */
  snHotUsdc6: bigint | null;
  /** the escrow's USDC inventory (counted as Starknet-side float; only the inventory solver moves it, to the cold address) */
  snInvUsdc6: bigint | null;
  /** the Robinhood desk float: USDG at the hot Robinhood solver */
  rhUsdg6: bigint | null;
}
export interface RebalanceState { moving: { amount6: string; since: number; to: "starknet" | "robinhood"; legs: number[]; done: number[] } | null; outsideSince: number | null; lastSweepAt: number; spent: { at: number; amount6: string }[] }
export const emptyRebalanceState = (): RebalanceState => ({ moving: null, outsideSince: null, lastSweepAt: 0, spent: [] });

/** Builders the live script passes in (the Starknet CCTP-out calls, the Arc CCTP-in calldata). Injected so this file
 *  stays free of fetches and the tests can pin exactly what is built. */
export interface RailBuilders {
  /** Starknet USDC -> Arc via CCTP V2 fast with Circle Forwarding: the hot account's calls (approve + deposit_for_burn_with_hook). */
  cctpOutCalls(p: { burn6: bigint; arcRecipient: string; maxFee6: bigint }): { contract_address: string; entry_point: string; calldata: string[] }[];
  /** Circle's max fee for a fast burn of `burn6` from Starknet to Arc (null = Circle's fee service unread: no auto leg). */
  cctpOutMaxFee6(burn6: bigint): Promise<bigint | null>;
  /** Arc USDC -> Starknet via CCTP V2 (approve + depositForBurn, signed by the owner's Arc wallet): [to, data] pairs. */
  cctpInTxs(p: { amount6: bigint; snRecipient: string }): { to: string; data: string }[];
}
const relayRequest = (p: { fromChain: number; toChain: number; fromToken: string; toToken: string; amount6: bigint; user: string; recipient: string }) =>
  `POST https://api.relay.link/quote  {"user":"${p.user}","recipient":"${p.recipient}","originChainId":${p.fromChain},"destinationChainId":${p.toChain},"originCurrency":"${p.fromToken}","destinationCurrency":"${p.toToken}","amount":"${p.amount6}","tradeType":"EXACT_INPUT"}`;
export const RH_CHAIN = 4663, ARC_CHAIN = 5042;
export const RH_USDG = "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168", ARC_USDC = "0x3600000000000000000000000000000000000000";

/** The legs of one rebalance action, in order. Only the Starknet leg out (hot account, Circle CCTP with forwarding to
 *  the solver's own Arc address) is automatable: it is signed by a key the server already holds and names a recipient
 *  that is a constant of the configuration. Every Robinhood and Arc leg is an owner command:
 *   - Relay's ERC-20 deposit calldata carries a request id, not the recipient, so `relayQuoteProblem` cannot prove
 *     where the money lands (review L7): not automated;
 *   - no Arc key exists on the server (and none is added for this). */
export async function rebalanceLegs(a: Extract<FloatAction, { type: "rebalance" }>, own: OwnAddrs, r: RailBuilders): Promise<Leg[]> {
  const legs: Leg[] = [];
  const arc = own.arc;
  if (a.from === "starknet") {
    if (!arc) {
      legs.push({ n: 1, what: "Starknet USDC to Arc USDC", rail: "Circle CCTP V2 fast (forwarded)", amount6: a.amount6, from: own.snHot, recipient: "(no own Arc address configured)", signer: "hot-sn", auto: false, why: "STOCK_FAST_OWN_ARC is not set: no recipient can be proven" });
      return legs;
    }
    const maxFee6 = await r.cctpOutMaxFee6(a.amount6).catch(() => null);
    legs.push(maxFee6 === null
      ? { n: 1, what: "Starknet USDC to Arc USDC", rail: "Circle CCTP V2 fast (forwarded)", amount6: a.amount6, from: own.snHot, recipient: arc, signer: "hot-sn", auto: false, why: "Circle's fee service did not answer: not sent" }
      : { n: 1, what: "Starknet USDC to Arc USDC", rail: "Circle CCTP V2 fast (forwarded)", amount6: a.amount6, from: own.snHot, recipient: arc, signer: "hot-sn", auto: true, calls: r.cctpOutCalls({ burn6: a.amount6, arcRecipient: arc, maxFee6 }) });
    const arrive6 = maxFee6 === null ? a.amount6 : a.amount6 - maxFee6;
    legs.push({ n: 2, what: "Arc USDC to Robinhood USDG", rail: "Relay", amount6: arrive6, from: arc, recipient: own.rhHot, signer: "owner-arc", auto: false, why: "Arc key is not on the server; Relay's calldata cannot be bound to the recipient",
      commands: [
        relayRequest({ fromChain: ARC_CHAIN, toChain: RH_CHAIN, fromToken: ARC_USDC, toToken: RH_USDG, amount6: arrive6, user: arc, recipient: own.rhHot }),
        `check before signing: the quote's recipient is ${own.rhHot} (the hot Robinhood solver) and its deposit target is one of Relay's pinned contracts`,
        "sign the quote's steps with the owner's Arc wallet (cast send <to> <data> --rpc-url https://rpc.mainnet.arc.io --account <ARC_OWNER>)",
      ] });
  } else {
    if (!arc) {
      legs.push({ n: 1, what: "Robinhood USDG to Arc USDC", rail: "Relay", amount6: a.amount6, from: own.rhHot, recipient: "(no own Arc address configured)", signer: "hot-rh", auto: false, why: "STOCK_FAST_OWN_ARC is not set" });
      return legs;
    }
    legs.push({ n: 1, what: "Robinhood USDG to Arc USDC", rail: "Relay", amount6: a.amount6, from: own.rhHot, recipient: arc, signer: "hot-rh", auto: false, why: "Relay's ERC-20 deposit calldata carries a request id, not the recipient: the server cannot prove where it lands",
      commands: [
        relayRequest({ fromChain: RH_CHAIN, toChain: ARC_CHAIN, fromToken: RH_USDG, toToken: ARC_USDC, amount6: a.amount6, user: own.rhHot, recipient: arc }),
        `check before signing: recipient ${arc} (own Arc), amount ${a.amount6} USDG raw; the deposit target is a pinned Relay contract`,
        "sign with the hot Robinhood solver key in the owner's own tooling (cast send ... --account <RH_HOT>), never by pasting the key into a page",
      ] });
    const txs = r.cctpInTxs({ amount6: a.amount6, snRecipient: own.snHot });
    legs.push({ n: 2, what: "Arc USDC to Starknet USDC", rail: "Circle CCTP V2 (Starknet domain 25)", amount6: a.amount6, from: arc, recipient: own.snHot, signer: "owner-arc", auto: false, why: "Arc key is not on the server",
      commands: txs.map((t) => `cast send ${t.to} ${t.data} --rpc-url https://rpc.mainnet.arc.io --account <ARC_OWNER>`) });
  }
  return legs;
}

export interface RebalanceResult { plan: FloatAction[]; legs: Leg[]; sent: { leg: number; ref: string }[]; refused: string | null; state: RebalanceState; unread: string[] }
/** One pass: read, plan with the float's one threshold set (rebalance under 0.7 T), build the legs, send the automatable
 *  first leg if allowed, and keep "moving" until the owner marks the rest done (--done <leg>). */
export async function rebalancePass(io: OpsIo & {
  read(): Promise<RebalanceRead>;
  state(): Promise<RebalanceState>; saveState(s: RebalanceState): Promise<void>;
  snSendHot(calls: NonNullable<Leg["calls"]>): Promise<string>;
}, o: { send: boolean; own: OwnAddrs; rails: RailBuilders; target6?: bigint; env?: NodeJS.ProcessEnv; done?: number[] }): Promise<RebalanceResult> {
  const now = io.now();
  let st = await io.state();
  const out: RebalanceResult = { plan: [], legs: [], sent: [], refused: null, state: st, unread: [] };
  // the owner reports manual legs done: when every leg is done, the rebalance is no longer in flight
  if (st.moving && o.done?.length) {
    const done = [...new Set([...st.moving.done, ...o.done])];
    st = { ...st, moving: done.length >= st.moving.legs.length ? null : { ...st.moving, done } };
    io.log({ ev: "rebalance_done_marked", legs: o.done, stillMoving: !!st.moving });
  }
  const rd = await io.read().catch(() => ({ snHotUsdc6: null, snInvUsdc6: null, rhUsdg6: null }) as RebalanceRead);
  for (const [k, v] of Object.entries(rd)) if (v === null) out.unread.push(k);
  if (out.unread.length) {
    io.log({ ev: "rebalance_unread", unread: out.unread });
    out.refused = `unread: ${out.unread.join(", ")} (nothing is planned on a value that was not read)`;
    await io.saveState(st);
    out.state = st;
    return out;
  }
  let killed: string | null = null;
  try { killed = await io.kill(); } catch { killed = "the kill switch could not be read"; }
  if (killed) out.refused = `the kill switch is on: ${killed}`;
  const T = o.target6 ?? FAST.floatTarget6;
  const p = floatPlan({ sn6: rd.snHotUsdc6! + rd.snInvUsdc6!, rh6: rd.rhUsdg6!, moving: st.moving ? { amount6: BigInt(st.moving.amount6), since: st.moving.since, to: st.moving.to } : null, outsideSince: st.outsideSince, ordersInTransit: 0, lastSweepAt: st.lastSweepAt, killed: !!killed, now, target6: T });
  st = { ...st, outsideSince: p.outsideSince };
  out.plan = p.actions;
  for (const a of p.actions) if (a.type === "alarm") await io.alarm({ key: a.key, level: "page", text: a.text }).catch(() => {});
  const reb = p.actions.find((a): a is Extract<FloatAction, { type: "rebalance" }> => a.type === "rebalance");
  if (!reb) { io.log({ ev: "rebalance_none", killed, sn6: String(rd.snHotUsdc6! + rd.snInvUsdc6!), rh6: String(rd.rhUsdg6), target6: String(T) }); await io.saveState(st); out.state = st; return out; }
  // the Starknet leg moves the hot account's OWN USDC only; the inventory is never touched by a rebalance
  if (reb.from === "starknet" && rd.snHotUsdc6! < reb.amount6) {
    const short = reb.amount6 - rd.snHotUsdc6!;
    io.log({ ev: "rebalance_short_hot", need6: String(reb.amount6), hot6: String(rd.snHotUsdc6) });
    await io.alarm({ key: "fast:rebalance:hot", level: "warn", text: `A rebalance to Robinhood needs ${reb.amount6} USDC raw on the hot Starknet account, which holds ${rd.snHotUsdc6}. The rest (${short}) sits in the escrow inventory: withdraw_inventory pays the cold address, and only the cold wallet can send it on.` }).catch(() => {});
  }
  out.legs = await rebalanceLegs(reb, o.own, o.rails);
  io.log({ ev: "rebalance_planned", from: reb.from, to: reb.to, amount6: String(reb.amount6), legs: out.legs.map((l) => ({ n: l.n, what: l.what, auto: l.auto, signer: l.signer, recipient: l.recipient, amount6: String(l.amount6), why: l.why ?? null })) });
  const first = out.legs[0];
  const gate = await sendGate(io, { send: o.send, role: "rebalance", env: o.env });
  if (gate) out.refused = gate;
  else if (!first?.auto || !first.calls) out.refused = `leg 1 is an owner command (${first?.why ?? "not automatable"})`;
  else if (reb.from === "starknet" && rd.snHotUsdc6! < reb.amount6) out.refused = "the hot account's own USDC is below the amount";
  else if (first.recipient !== o.own.arc) out.refused = "leg 1 does not pay the configured own Arc address";
  else {
    // the executor's caps: per action and per rolling 24 h
    const spentDay = st.spent.filter((x) => now - x.at < DAY).reduce((s, x) => s + BigInt(x.amount6), 0n);
    if (reb.amount6 > EXEC_CAPS.rebalancePerAction6) out.refused = "above the per-rebalance cap";
    else if (spentDay + reb.amount6 > EXEC_CAPS.rebalancePerDay6) out.refused = "would pass the daily rebalance cap";
  }
  if (out.refused) { io.log({ ev: "rebalance_not_sent", why: out.refused }); await io.saveState(st); out.state = st; return out; }
  // persist "moving" BEFORE the send: a crash after the send must not start a second rebalance
  st = { ...st, moving: { amount6: String(reb.amount6), since: now, to: reb.to, legs: out.legs.map((l) => l.n), done: [] }, spent: [...st.spent.filter((x) => now - x.at < DAY), { at: now, amount6: String(reb.amount6) }] };
  await io.saveState(st);
  io.log({ ev: "rebalance_send", leg: 1, amount6: String(reb.amount6), recipient: first.recipient });
  try {
    const ref = await io.snSendHot(first.calls!);
    st = { ...st, moving: { ...st.moving!, done: [1] } };
    await io.saveState(st);
    out.sent.push({ leg: 1, ref });
    io.log({ ev: "rebalance_sent", leg: 1, ref });
    await io.alarm({ key: "fast:rebalance:owner", level: "warn", text: `Rebalance leg 1 sent (${ref}). Owner: run leg 2 (${out.legs[1]?.what}) by hand, then mark it with --done 2.` }).catch(() => {});
  } catch (e) {
    // the send failed before or after reaching the node: keep "moving" (stuck alarm after 5 minutes), the owner reconciles
    io.log({ ev: "rebalance_send_failed", leg: 1, error: String((e as Error)?.message ?? e).slice(0, 200) });
    await io.alarm({ key: "fast:rebalance:failed", level: "page", text: "Rebalance leg 1 failed or its answer was lost: check the hot account's last transaction before running again." }).catch(() => {});
  }
  out.state = st;
  return out;
}

// ───────────────────────────── (b) gas top-up monitor ─────────────────────────────

export interface GasAccount {
  /** label in alerts and the journal: "hot-sn", "band-sn", "guardian-sn", "pauser-sn", "hot-rh", "keeper-rh", ... */
  name: string; chain: "starknet" | "robinhood"; address: string;
  /** raw 18 dp: page below `page`, refill below `refill` up to `target` (at most `perRefillMax`), and the burn rate's
   *  floor for the runway (a quarter of `maxPerHour`) */
  page: bigint; refill: bigint; target: bigint; perRefillMax: bigint; maxPerHour: bigint;
  /** may be topped up while the kill switch is on (the accounts that act during an incident: guardian, pauser) */
  duringKill?: boolean;
}
const STRK = 10n ** 18n, ETH = 10n ** 18n;
/** Thresholds per role (raw 18 dp). The hot accounts use the float module's levels (GAS); the incident accounts need
 *  little but must never be empty: they are exactly the ones that send while everything else is stopped. */
export const GAS_LEVELS = {
  hotSn: { page: GAS.strk.buysOff, refill: GAS.strk.refill, target: GAS.strk.target, perRefillMax: GAS.strk.perRefillMax, maxPerHour: GAS.strk.maxPerHour },
  bandSn: { page: 15n * STRK, refill: 30n * STRK, target: 80n * STRK, perRefillMax: 60n * STRK, maxPerHour: 12n * STRK },
  incidentSn: { page: 5n * STRK, refill: 10n * STRK, target: 25n * STRK, perRefillMax: 20n * STRK, maxPerHour: 2n * STRK },
  hotRh: { page: GAS.eth.buysOff, refill: GAS.eth.refill, target: GAS.eth.target, perRefillMax: GAS.eth.perRefillMax, maxPerHour: GAS.eth.maxPerHour },
  keeperRh: { page: (3n * ETH) / 1000n, refill: (5n * ETH) / 1000n, target: (15n * ETH) / 1000n, perRefillMax: (12n * ETH) / 1000n, maxPerHour: (2n * ETH) / 1000n },
} as const;
export const GAS_REFILLS_PER_DAY = 4;
export interface GasRow { name: string; chain: string; address: string; balance: string | null; runwayH: number | null; level: "ok" | "low" | "page" | "unread"; refill: string | null }
export interface GasState { samples: Record<string, GasSample[]>; refills: { at: number; name: string; amount: string }[]; lastPage: Record<string, number> }
export const emptyGasState = (): GasState => ({ samples: {}, refills: [], lastPage: {} });

/** One pass of the monitor: read every balance, keep an hour of readings, compute runway, page (at most once an hour per
 *  account and reason), and refill from the funder wallet of that chain when allowed. */
export async function gasPass(io: OpsIo & {
  balance(a: GasAccount): Promise<bigint | null>;
  state(): Promise<GasState>; saveState(s: GasState): Promise<void>;
  /** the funder sends `amount` of the chain's gas token to `to`; null = no funder configured for that chain */
  refill: Partial<Record<"starknet" | "robinhood", (to: string, amount: bigint) => Promise<string>>>;
}, o: { send: boolean; accounts: GasAccount[]; env?: NodeJS.ProcessEnv }): Promise<{ rows: GasRow[]; pages: string[]; sent: { name: string; ref: string }[]; refused: Record<string, string> }> {
  const now = io.now();
  const st = await io.state();
  const rows: GasRow[] = [], pages: string[] = [], sent: { name: string; ref: string }[] = [], refused: Record<string, string> = {};
  let killed: string | null = null;
  try { killed = await io.kill(); } catch { killed = "unread"; }
  const baseGate = await sendGate(io, { send: o.send, role: "gas", env: o.env });
  const seen = new Set<string>();
  for (const a of o.accounts) {
    const key = `${a.chain}:${a.address.toLowerCase()}`;
    if (seen.has(key)) { refused[a.name] = "listed twice"; continue; }
    seen.add(key);
    const b = await io.balance(a).catch(() => null);
    if (b === null) {
      rows.push({ name: a.name, chain: a.chain, address: a.address, balance: null, runwayH: null, level: "unread", refill: null });
      await maybePage(`gas:${a.name}:unread`, `${a.name}: gas balance could not be read (treated as empty).`);
      continue;
    }
    const xs = [...(st.samples[a.name] ?? []).filter((x) => now - x.at <= 3_600_000), { at: now, strk: String(b), eth: String(b) }];
    st.samples[a.name] = xs.slice(-120);
    const burn = burnPerHour(xs, now).strk, floor = a.maxPerHour / 4n, rate = burn > floor ? burn : floor;
    const runwayH = Number((b * 100n) / (rate || 1n)) / 100;
    const level: GasRow["level"] = b < a.page || runwayH < GAS.runwayPageHours ? "page" : b < a.refill ? "low" : "ok";
    let refill: bigint | null = null;
    if (b < a.refill) { const want = a.target - b; refill = want > a.perRefillMax ? a.perRefillMax : want; }
    rows.push({ name: a.name, chain: a.chain, address: a.address, balance: String(b), runwayH, level, refill: refill === null ? null : String(refill) });
    io.log({ ev: "gas_read", name: a.name, chain: a.chain, balance: String(b), runwayH, level });
    if (level === "page") await maybePage(`gas:${a.name}`, `${a.name} (${a.chain} ${a.address}) has ${b} raw gas left, about ${runwayH} h of runway.`);
    if (refill === null || refill <= 0n) continue;
    // refill gates: --send, role, kill switch (incident accounts are exempt from the kill switch), a funder, the daily count
    const gate = baseGate && !(baseGate.startsWith("the kill switch") && a.duringKill && !killed?.includes("unread")) ? baseGate : !o.send ? "dry run (pass --send to act)" : null;
    const funder = io.refill[a.chain];
    const today = st.refills.filter((x) => x.name === a.name && now - x.at < DAY).length;
    const why = gate ?? (!funder ? `no ${a.chain} gas funder is configured: owner tops it up by hand` : today >= GAS_REFILLS_PER_DAY ? "the daily refill count is reached" : null);
    if (why) { refused[a.name] = why; io.log({ ev: "gas_refill_not_sent", name: a.name, amount: String(refill), why }); continue; }
    io.log({ ev: "gas_refill_send", name: a.name, to: a.address, amount: String(refill) });
    try {
      const ref = await funder!(a.address, refill);
      st.refills = [...st.refills.filter((x) => now - x.at < DAY), { at: now, name: a.name, amount: String(refill) }];
      sent.push({ name: a.name, ref });
      io.log({ ev: "gas_refill_sent", name: a.name, ref });
    } catch (e) {
      refused[a.name] = "the refill send failed";
      io.log({ ev: "gas_refill_failed", name: a.name, error: String((e as Error)?.message ?? e).slice(0, 200) });
      await maybePage(`gas:${a.name}:refill`, `${a.name}: the gas refill failed; top it up by hand.`);
    }
  }
  await io.saveState(st);
  return { rows, pages, sent, refused };
  async function maybePage(k: string, text: string) {
    pages.push(text);
    if (now - (st.lastPage[k] ?? 0) < 3_600_000) return;
    st.lastPage[k] = now;
    await io.alarm({ key: k, level: "page", text }).catch(() => {});
  }
}
export { BAND };

// ───────────────────────────── (c) excess shares at the cold address: a prepared sell plan only ─────────────────────────────

export interface ExcessToken { ticker: string; sToken: string; decimals: number; coldBalance: bigint | null; refUsd: number | null; refAt: number | null; saleReservePerHour: bigint | null }
export interface ExcessChunk { n: number; shares: bigint; usd6: bigint | null; minProceeds6: bigint | null; notBefore: number }
export interface ExcessPlanRow { ticker: string; sToken: string; shares: bigint; usd6: bigint | null; chunks: ExcessChunk[]; problems: string[]; calls: { keepAsInventory: { contract_address: string; entry_point: string; calldata: string[] }[] } }
export const EXCESS = { chunkMax6: 1_000n * USD, reserveShareBps: 5_000, slippageBps: 100, feeBps: 50, refMaxAgeMs: 15 * 60_000 } as const;
/** For each S- token the cold address holds: how to sell it home in chunks the route can absorb (at most half of the
 *  router's sale reserve per hour, at most $1,000 each), with a floor per chunk at the reference price less slippage and
 *  the route fee. Nothing is sent: the cold wallet signs every step itself (the cold key never lives on a server).
 *  Two prepared paths per chunk: (A) sell home through route B from the cold wallet (the site's stock sell, which
 *  builds the sell box and its order; standard lane); (B) keep it as inventory: transfer to the hot solver, which
 *  deposits it again (exact call below). A value that was not read yields no chunk, only a problem line. */
export function excessPlan(tokens: readonly ExcessToken[], o: { hot: string; now: number }): ExcessPlanRow[] {
  const out: ExcessPlanRow[] = [];
  for (const t of tokens) {
    const problems: string[] = [];
    if (t.coldBalance === null) { out.push({ ticker: t.ticker, sToken: t.sToken, shares: 0n, usd6: null, chunks: [], problems: ["the cold address's balance was not read"], calls: { keepAsInventory: [] } }); continue; }
    if (t.coldBalance === 0n) continue;
    const scale = 10n ** BigInt(t.decimals);
    const fresh = t.refUsd !== null && t.refAt !== null && o.now - t.refAt <= EXCESS.refMaxAgeMs && t.refUsd > 0;
    if (!fresh) problems.push("no fresh reference price: no proceeds floor can be set; do not sell until it is read");
    const px6 = fresh ? BigInt(Math.round(t.refUsd! * 1e6)) : null;
    const usdOf = (sh: bigint) => (px6 === null ? null : (sh * px6) / scale);
    const usd6 = usdOf(t.coldBalance);
    // chunk size in shares: min($1,000 at the reference, half the router's sale reserve per hour)
    let chunk = t.coldBalance;
    if (px6 !== null) { const byUsd = (EXCESS.chunkMax6 * scale) / px6; if (byUsd > 0n && byUsd < chunk) chunk = byUsd; }
    if (t.saleReservePerHour !== null) { const half = (t.saleReservePerHour * BigInt(EXCESS.reserveShareBps)) / 10_000n; if (half > 0n && half < chunk) chunk = half; }
    else problems.push("the router's sale reserve was not read: chunks are sized by dollars only; check the route's room before each sale");
    const chunks: ExcessChunk[] = [];
    let left = t.coldBalance, k = 0;
    while (left > 0n && k < 200) {
      const sh = left < chunk ? left : chunk;
      const v = usdOf(sh);
      const floor = v === null ? null : v - (v * BigInt(EXCESS.slippageBps + EXCESS.feeBps)) / 10_000n;
      // one chunk per hour when the reserve bounds the size, so the reserve refills between sales
      chunks.push({ n: ++k, shares: sh, usd6: v, minProceeds6: floor, notBefore: o.now + (k - 1) * (t.saleReservePerHour !== null && chunk < t.coldBalance ? 3_600_000 : 0) });
      left -= sh;
    }
    const amt = (x: bigint) => ["0x" + (x & ((1n << 128n) - 1n)).toString(16), "0x" + (x >> 128n).toString(16)];
    out.push({ ticker: t.ticker, sToken: t.sToken, shares: t.coldBalance, usd6, chunks, problems, calls: { keepAsInventory: [{ contract_address: t.sToken, entry_point: "transfer", calldata: [o.hot, ...amt(t.coldBalance)] }] } });
  }
  return out;
}
