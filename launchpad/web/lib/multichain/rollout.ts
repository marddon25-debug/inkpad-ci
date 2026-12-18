// The rollout of a multi-chain launch: the home launch first, then per chain: its router, the creator's seed tokens
// moved there, and that chain's own pool seeded at the home price. Pure state + a guarded localStorage wrapper. The
// CHAIN is the truth: a router with code is live, a pair with reserves is seeded, tokens in the creator's wallet there
// are moved, whatever the saved state says; a saved "sending" the chain does not show is interrupted (resume = send
// again; deployRoute reverts AlreadyDeployed on a second copy, so a resend can never make two). No keys, no money.
import type { RouteSpec } from "./core";

export type StepState = "planned" | "sending" | "live" | "failed";
/** A remote chain's own pool: `usd` of depth per side, seeded with `tokens` (wei) moved from home + matching gas coin. */
export type PoolState = "planned" | "moving" | "moved" | "seeding" | "seeded" | "failed" | "skipped";
export interface PoolPlan { usd: number; state: PoolState; tokens?: string; moveTx?: string; messageId?: string; seedTx?: string; error?: string; /** a non-EVM pool (Solana: the CPMM pool account) */ address?: string }
export interface RolloutStep { domain: number; state: StepState; tx?: string; error?: string; at?: number; pool?: PoolPlan }
export interface Rollout {
  v: 1;
  net: "mainnet" | "testnet";
  /** The home token (lowercased); set once the home launch landed. */
  token: string;
  spec: SpecJson;
  steps: RolloutStep[];
  createdAt: number;
  /** A Starknet member: the creator's Starknet account that deploys its copy, and the plan's replan counter
   *  (lib/multichain/starknet.ts planCopy). The copy's address is in the spec; these rebuild its setup call. */
  starknet?: { account: string; nonce: number };
}
/** RouteSpec with bigint gas as a string (JSON-safe). */
export type SpecJson = Omit<RouteSpec, "ext"> & { ext: { domain: number; router: `0x${string}`; gas: string }[] };

export const specToJson = (s: RouteSpec): SpecJson => ({ ...s, ext: s.ext.map((m) => ({ ...m, gas: m.gas.toString() })) });
export const specFromJson = (s: SpecJson): RouteSpec => ({ ...s, ext: s.ext.map((m) => ({ ...m, gas: BigInt(m.gas) })) });

/** Home first, then the rest in route order: the home router must exist before anyone can lock into it, and the
 *  remotes can be turned on in any order after (their addresses are fixed by the spec). */
export function newRollout(spec: RouteSpec, net: Rollout["net"], now = Date.now(), poolUsd: Record<number, number> = {}): Rollout {
  // Non-EVM members (Solana) FIRST: their program id is in the spec, and it must check out on its own chain before any
  // EVM router enrolls it. Then home, then the other EVM chains.
  const order = [...spec.ext.map((m) => m.domain), ...[spec.home, ...spec.evm.filter((d) => d !== spec.home)].filter((d) => spec.evm.includes(d))];
  const steps: RolloutStep[] = order.map((domain) => {
    const usd = domain === spec.home ? 0 : Math.max(0, Number(poolUsd[domain]) || 0);
    return usd > 0 ? { domain, state: "planned", pool: { usd, state: "planned" } } : { domain, state: "planned" };
  });
  return { v: 1, net, token: spec.homeToken.length === 66 ? `0x${spec.homeToken.slice(26)}`.toLowerCase() : spec.homeToken, spec: specToJson(spec), steps, createdAt: now };
}

export function setPool(r: Rollout, domain: number, patch: Partial<PoolPlan>, now = Date.now()): Rollout {
  return { ...r, steps: r.steps.map((s) => (s.domain === domain && s.pool ? { ...s, pool: { ...s.pool, ...patch }, at: now } : s)) };
}

export function setStep(r: Rollout, domain: number, patch: Partial<RolloutStep>, now = Date.now()): Rollout {
  return { ...r, steps: r.steps.map((s) => (s.domain === domain ? { ...s, ...patch, at: now } : s)) };
}

/** Fold what the chains say into the saved state (null = could not read: keep what is saved).
 *  `live[d]`: the router has code on d. `seeded[d]`: d's pool has reserves. `held[d]`: the creator holds the seed there. */
export function reconcile(r: Rollout, live: Record<number, boolean | null>, seeded: Record<number, boolean | null> = {}, held: Record<number, boolean | null> = {}): Rollout {
  return {
    ...r,
    steps: r.steps.map((s) => {
      const l = live[s.domain];
      let next: RolloutStep = s;
      if (l === true) next = { ...s, state: "live", error: undefined };
      else if (l === false && s.state === "live") next = { ...s, state: "planned" }; // a saved "live" the chain does not show
      const p = next.pool;
      if (p && p.state !== "skipped") {
        if (seeded[s.domain] === true) next = { ...next, pool: { ...p, state: "seeded", error: undefined } };
        else if (seeded[s.domain] === false && p.state === "seeded") next = { ...next, pool: { ...p, state: held[s.domain] ? "moved" : "planned" } };
        else if (held[s.domain] === true && (p.state === "planned" || p.state === "moving")) next = { ...next, pool: { ...p, state: "moved", error: undefined } };
      }
      return next;
    }),
  };
}

const poolDone = (s: RolloutStep) => !s.pool || s.pool.state === "seeded" || s.pool.state === "skipped";
export type RolloutStatus = "done" | "partial" | "not-started";
export function status(r: Rollout): RolloutStatus {
  const done = r.steps.filter((s) => s.state === "live" && poolDone(s)).length;
  const any = r.steps.some((s) => s.state === "live");
  return done === r.steps.length ? "done" : any ? "partial" : "not-started";
}

/** The next chain to turn on: a non-EVM member first (see newRollout), then home (nothing can move until it exists),
 *  then the first not live. */
export function nextStep(r: Rollout): RolloutStep | null {
  const ext = r.steps.find((s) => !r.spec.evm.includes(s.domain) && s.state !== "live");
  if (ext) return ext;
  const home = r.steps.find((s) => s.domain === r.spec.home);
  if (home && home.state !== "live") return home;
  return r.steps.find((s) => s.state !== "live") ?? null;
}

export type ActionKind = "route" | "move" | "seed";
/** The single next thing to do, in the only safe order: home route; then per chain its route, then the seed move (needs
 *  both routes), then the pool (needs the tokens there). A move already in flight waits (null kind "wait"). */
export function nextAction(r: Rollout): { domain: number; kind: ActionKind | "wait" } | null {
  const s = nextStep(r);
  if (s) return { domain: s.domain, kind: "route" };
  for (const st of r.steps) {
    const p = st.pool;
    if (!p || p.state === "seeded" || p.state === "skipped") continue;
    if (p.state === "moving") return { domain: st.domain, kind: "wait" };
    if (p.state === "planned" || (p.state === "failed" && !p.moveTx)) return { domain: st.domain, kind: "move" };
    return { domain: st.domain, kind: "seed" }; // moved, seeding, or failed after the move
  }
  return null;
}

/** One sentence per state, for the progress list: never a blank or a spinner without words. */
export function stepLabel(s: RolloutStep, isHome: boolean): string {
  switch (s.state) {
    case "live": return isHome ? "Live: the home lock is on" : "Live: the token can move here";
    case "sending": return "Sent - waiting for it to land (if you closed the page, check again or send it again)";
    case "failed": return `Failed: ${s.error ?? "the transaction did not go through"} - nothing moved, try again`;
    default: return isHome ? "Planned: turn on first" : "Planned";
  }
}

export function poolLabel(p: PoolPlan): string {
  switch (p.state) {
    case "planned": return `Pool planned: $${p.usd.toLocaleString()} a side`;
    case "moving": return "Seed tokens on their way (about a minute)";
    case "moved": return "Seed tokens arrived - seed the pool next";
    case "seeding": return "Pool being created - waiting for it to land";
    case "seeded": return "Pool live";
    case "skipped": return "No pool on this chain";
    default: return `Failed: ${p.error ?? "the transaction did not go through"} - try again`;
  }
}

// ───────────────────────────── storage ─────────────────────────────

const KEY = "unipad:multichain:rollout:v1";

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;
const ls = (): Store | null => {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
};

function readAll(store = ls()): Record<string, Rollout> {
  try {
    const raw = store?.getItem(KEY);
    const o = raw ? JSON.parse(raw) : {};
    return o && typeof o === "object" && !Array.isArray(o) ? o : {};
  } catch {
    return {};
  }
}

/** A saved rollout is only used when every field the panel reads is there (storage is user-editable). */
function validRollout(r: unknown): r is Rollout {
  const o = r as Rollout | null;
  return !!o && o.v === 1 && typeof o.token === "string" && Array.isArray(o.steps) && o.steps.every((s) => s && typeof s.domain === "number")
    && !!o.spec && typeof o.spec.home === "number" && typeof o.spec.homeToken === "string" && typeof o.spec.name === "string"
    && typeof o.spec.symbol === "string" && typeof o.spec.decimals === "number" && Array.isArray(o.spec.evm) && Array.isArray(o.spec.ext)
    && o.spec.ext.every((m) => m && typeof m.gas === "string" && /^\d+$/.test(m.gas))
    && (o.starknet === undefined || (!!o.starknet && typeof o.starknet.account === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(o.starknet.account) && Number.isInteger(o.starknet.nonce) && o.starknet.nonce >= 0));
}

export const rolloutKey = (net: string, home: number, token: string) => `${net}:${home}:${token.toLowerCase()}`;

export function loadRollout(net: string, home: number, token: string, store = ls()): Rollout | null {
  const r = readAll(store)[rolloutKey(net, home, token)];
  return validRollout(r) ? r : null;
}

export function saveRollout(r: Rollout, store = ls()): void {
  try {
    const all = readAll(store);
    all[rolloutKey(r.net, r.spec.home, r.token)] = r;
    store?.setItem(KEY, JSON.stringify(all));
  } catch {
    /* storage full / blocked: the chain still has the truth */
  }
}

/** What the creator picked on the create page, waiting for the home launch to return the token (the token page's URL
 *  is rewritten on load, so this travels through storage, not the query string). */
/** `fee`: the creator's extra on the Starknet market (lib/multichain/marketFee.ts), absent = none. */
export interface PendingChoice {
  net: "mainnet" | "testnet"; home: number; evm: number[]; poolUsd: Record<number, number>; name: string; symbol: string; at: number;
  fee?: { buyBps: number; sellBps: number; creatorShareBps: number };
  /** From the "Other chains" Starknet row: a copy to move to and from, no market (allowed before Starknet trading is on). */
  moveOnly?: boolean;
}
const PENDING = "unipad:multichain:pending:v1";
/** Fired on window after savePending on an open token page: MultiChainPanel takes the plan then. */
export const MC_PENDING_EVENT = "unipad:multichain:pending";

/** The creator's Starknet fee choice, kept per token once the pending choice is taken (the setup card sends it with
 *  the payment; the server re-checks it). */
const feeKey = (home: number, token: string) => `unipad:multichain:fee:v1:${home}:${token.toLowerCase()}`;
export function saveChosenFee(home: number, token: string, fee: PendingChoice["fee"], store = ls()): void {
  try {
    if (fee) store?.setItem(feeKey(home, token), JSON.stringify(fee));
  } catch {
    /* ignore */
  }
}
export function loadChosenFee(home: number, token: string, store = ls()): PendingChoice["fee"] | null {
  try {
    const v = JSON.parse(store?.getItem(feeKey(home, token)) ?? "null");
    return v && [v.buyBps, v.sellBps, v.creatorShareBps].every((n) => Number.isInteger(n) && n >= 0) ? v : null;
  } catch {
    return null;
  }
}

export function savePending(p: PendingChoice, store = ls()): void {
  try {
    store?.setItem(PENDING, JSON.stringify(p));
  } catch {
    /* ignore */
  }
}

/** Take the pending choice once, if it is recent (an hour) and matches the launched token's identity. `keep`: only look
 *  (the page waits for something first, e.g. the creator's Starknet wallet, and takes it after). */
export function takePending(match: { home: number; name: string; symbol: string }, store = ls(), now = Date.now(), keep = false): PendingChoice | null {
  try {
    const raw = store?.getItem(PENDING);
    if (!raw) return null;
    const p = JSON.parse(raw) as PendingChoice;
    if (!p || !Array.isArray(p.evm) || typeof p.at !== "number") return null;
    if (now - p.at > 3_600_000 || p.home !== match.home || p.name !== match.name || String(p.symbol).toUpperCase() !== match.symbol.toUpperCase()) return null;
    if (!keep) store?.removeItem(PENDING);
    return p;
  } catch {
    return null;
  }
}

/** Keep a pending choice from expiring while the page waits on something (the creator's Starknet wallet): re-saves it
 *  with `at = now`. false when there is none left to keep. */
export function keepPendingFresh(match: { home: number; name: string; symbol: string }, store = ls(), now = Date.now()): boolean {
  const q = takePending(match, store, now, true);
  if (!q) return false;
  savePending({ ...q, at: now }, store);
  return true;
}
