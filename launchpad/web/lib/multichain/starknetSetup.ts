// MULTI-CHAIN TOKENS: the automatic Starknet market setup that runs after a launch with Starknet ticked (owner
// 2026-10-30: "make it automatic at launch"). The creator pays the all-in cost up front (USDC on Arc to the platform's
// setup account); a server job then, from the platform's own hot keys (never 4444):
//   pay      the creator's USDC payment is on Arc, from the token's creator, for at least the quote
//   copy     the token's Starknet copy (the creator's own multicall, StarknetMember) is deployed
//   deploy   UniOracleExtension (cairo/oracle_pool) for the copy, deployed and PAUSED in one multicall: roles = the
//            keeper's pusher / guardian, fees = the creator's choice, limits sized off the inventory
//   buy      the token inventory, bought on Arc's home pool with the payment
//   move     those tokens Arc -> Starknet over the token's route, straight into the extension
//   strk     the STRK inventory, from the platform's Starknet account into the extension
//   open     path A's Ekubo pool
//   register the market in the registry (KV) as "awaiting-push": the keeper discovers it and starts pushing
//   live     once the keeper's push is fresh: unpause, registry "live"
// Every step is idempotent (it checks the chain before it sends) and the job resumes where it stopped. Until `live`
// the market is paused: nothing is ever half-open. This module is pure (the chains are behind `SetupDrivers`), so the
// same orchestration runs in the server route and in the fork end-to-end test.

export const SETUP_STEPS = ["pay", "copy", "deploy", "buy", "move", "strk", "open", "register", "live"] as const;
export type SetupStepName = (typeof SETUP_STEPS)[number];
export type SetupStepState = "todo" | "sending" | "done" | "failed";
/** `nonce`: the sending account's nonce this step's tx was signed with, saved BEFORE it is broadcast. A crash between
 *  the broadcast and saving the hash then resumes from the chain: that nonce used up = it went out (wait on the
 *  effect); not used = send again with the SAME nonce (a copy still in the mempool and the resend can't both land). */
export interface SetupStep { state: SetupStepState; tx?: string; at?: number; error?: string; note?: string; nonce?: string; sentAt?: number }

export interface MarketFeeChoice { buyBps: number; sellBps: number; creatorShareBps: number }

/** What the creator asked for and paid; fixed when the job is created (the server's copy of the picker's choice). */
export interface SetupOrder {
  net: "mainnet" | "testnet";
  home: number; // the home chain id (Arc 5042 / Arc Testnet 5042002)
  token: string; // the home token
  copy: string; // its Starknet copy
  creator: string; // the token's creator on the home chain (the payment's sender)
  creatorStarknet: string; // the creator's Starknet account: receives the creator's share of this chain's extra fee
  payTx: string; // the USDC payment on the home chain
  fee: MarketFeeChoice;
  inventoryUsd: number; // per side
  pushDays: number;
  quote: SetupQuote; // what was quoted (and paid)
  // read by the server when the job is created (so the extension's constructor, and its address, never change)
  homeDomain: number; // the home chain's Hyperlane domain
  tokenUsd: number; // the token's price on its home pool
  quoteDecimals: number; // the home pool's quote token decimals
  arcSideBps: number; // the home pool's larger side fee (platform + creator)
  homeKey: { currency0: string; currency1: string; fee: number; tickSpacing: number; hooks: string }; // the home pool (the keeper replays there)
}

export interface SetupJob {
  v: 1;
  order: SetupOrder;
  steps: Record<SetupStepName, SetupStep>;
  ext?: string; // the extension's address (known before it is deployed: UDC, deterministic salt)
  boughtTokens?: string; // raw token units bought on Arc (bigint as string)
  /** failed passes in a row, and when the next automatic retry may run (backoff: a poll never re-sends at once) */
  failures?: number;
  retryAt?: number;
  createdAt: number;
  updatedAt: number;
}

export const newSetupJob = (order: SetupOrder, now = Date.now()): SetupJob => ({
  v: 1,
  order,
  steps: Object.fromEntries(SETUP_STEPS.map((s) => [s, { state: "todo" }])) as Record<SetupStepName, SetupStep>,
  createdAt: now,
  updatedAt: now,
});

export type SetupStatus = "running" | "done" | "failed";
export function setupStatus(j: SetupJob): SetupStatus {
  if (SETUP_STEPS.every((s) => j.steps[s].state === "done")) return "done";
  if (SETUP_STEPS.some((s) => j.steps[s].state === "failed")) return "failed";
  return "running";
}

export const nextSetupStep = (j: SetupJob): SetupStepName | null => SETUP_STEPS.find((s) => j.steps[s].state !== "done") ?? null;

export const SETUP_STEP_LABEL: Record<SetupStepName, string> = {
  pay: "Payment received",
  copy: "Starknet copy deployed",
  deploy: "Market deployed (paused)",
  buy: "Token inventory bought",
  move: "Inventory moved to Starknet",
  strk: "STRK inventory added",
  open: "Aggregator pool opened",
  register: "Price feed starting",
  live: "Trading open",
};

/** What the creator's browser sends to start the setup (plus `signature` over setupMessage of these fields). */
export interface SetupRequestFields { net: "mainnet" | "testnet"; token: string; copy: string; creatorStarknet: string; payTx: string; fee: MarketFeeChoice; inventoryUsd: number; pushDays: number }

/** What the creator signs: every choice the job is built from, and the payment it is paid with (so nobody else can
 *  start, redirect or burn the creator's setup with the creator's own payment). */
export function setupMessage(r: SetupRequestFields): string {
  return [
    "UniPad: open trading on Starknet",
    `network: ${r.net}`, `token: ${r.token.toLowerCase()}`, `starknet copy: ${r.copy.toLowerCase()}`, `my starknet account: ${r.creatorStarknet.toLowerCase()}`,
    `extra fee: buy ${r.fee.buyBps} bps, sell ${r.fee.sellBps} bps, my share ${r.fee.creatorShareBps} bps`,
    `inventory: $${r.inventoryUsd} a side`, `price feed: ${r.pushDays} days`, `payment: ${r.payTx.toLowerCase()}`,
  ].join("\n");
}

// ─────────────────────────────── cost ───────────────────────────────

/** Measured / estimated per-token Starknet costs (STRK). The class is declared once per net by the platform, not
 *  per token. Pushes: B-only (no path A rebuild) ≈ 0.1 STRK each on mainnet (Sepolia measured), a heartbeat every
 *  ~9 minutes (max_age 600, the contract's cap) plus one per fill. */
export const SETUP_COST = {
  deployStrk: 3,
  openStrk: 0.6,
  adminStrk: 0.4, // unpause + registry-side calls + the STRK transfer
  strkPerPush: 0.1,
  heartbeatS: 540,
  moveUsd: 0.25, // Arc -> Starknet: Hyperlane's IGP (measured 0.19 USDC) + Arc gas for approve/buy/move
  marginBps: 1_000, // 10% over the estimate: STRK moves between the quote and the job
} as const;

export const DEFAULT_INVENTORY_USD = 20;
export const MIN_INVENTORY_USD = 10;
export const MAX_INVENTORY_USD = 5_000;
export const DEFAULT_PUSH_DAYS = 30;
export const PUSH_DAYS_CHOICES = [7, 30, 90] as const;

export interface SetupQuoteLine { label: string; usd: number }
export interface SetupQuote { strkUsd: number; inventoryUsd: number; pushDays: number; lines: SetupQuoteLine[]; totalUsd: number; usdc6: string; minUsdc6: string; strkNeeded: number; tokenBuyUsd: number }

/** The all-in cost of one token's Starknet market, in USD (paid as USDC on Arc). `inventoryUsd` per side: that much
 *  of the token (bought on Arc with the payment) and that much STRK (from the platform's float, paid for here). */
export function quoteStarknetSetup(p: { strkUsd: number; inventoryUsd?: number; pushDays?: number }): SetupQuote {
  if (!(p.strkUsd > 0)) throw new Error("No STRK price right now");
  const inventoryUsd = Math.min(Math.max(p.inventoryUsd ?? DEFAULT_INVENTORY_USD, MIN_INVENTORY_USD), MAX_INVENTORY_USD);
  const pushDays = Math.max(1, Math.round(p.pushDays ?? DEFAULT_PUSH_DAYS));
  const c = SETUP_COST;
  const pushes = Math.ceil((pushDays * 86_400) / c.heartbeatS);
  const setupStrk = c.deployStrk + c.openStrk + c.adminStrk;
  const pushStrk = pushes * c.strkPerPush;
  const strkInventory = inventoryUsd / p.strkUsd;
  const lines: SetupQuoteLine[] = [
    { label: "Token inventory on Starknet (bought on Arc)", usd: inventoryUsd },
    { label: "STRK inventory on Starknet", usd: inventoryUsd },
    { label: "Deploy and open the market (Starknet gas)", usd: setupStrk * p.strkUsd },
    { label: `Price feed for ${pushDays} days (≈${pushes.toLocaleString("en-US")} updates)`, usd: pushStrk * p.strkUsd },
    { label: "Move the inventory Arc → Starknet", usd: c.moveUsd },
  ];
  const sub = lines.reduce((a, l) => a + l.usd, 0);
  const margin = (sub - inventoryUsd) * (c.marginBps / 10_000); // the token buy is exact; the rest moves with STRK
  lines.push({ label: "Margin for STRK price moves (10%)", usd: margin });
  const totalUsd = Math.ceil((sub + margin) * 100) / 100;
  return {
    strkUsd: p.strkUsd, inventoryUsd, pushDays, lines, totalUsd,
    usdc6: String(Math.round(totalUsd * 1e6)),
    // the least a payment may be: the quote less its margin (STRK may move between the creator's quote and the job's)
    minUsdc6: String(Math.ceil(sub * 1e6)),
    strkNeeded: Math.ceil((setupStrk + pushStrk + strkInventory) * 100) / 100,
    tokenBuyUsd: inventoryUsd,
  };
}

// ─────────────────────────────── market parameters ───────────────────────────────

export interface MarketLimitsRaw { minFillQuote: bigint; maxFillTokens: bigint; maxFillQuote: bigint; windowTokensOut: bigint; windowQuoteOut: bigint; window: bigint; maxAge: bigint; aSpreadBps: bigint; reachTicks: bigint }

/** Limits sized off the inventory (per side, USD): one fill at most half a side, at most one side per hour out, a
 *  cent minimum. The contract's "quote" limits are in STRK (fri, 18 dp: what a fill pays or gets here), converted at
 *  the order's STRK price; token limits are raw (18 dp) at the order's token price. */
export function setupLimits(p: { inventoryUsd: number; tokenUsd: number; strkUsd: number }): MarketLimitsRaw {
  const fri = (usd: number) => BigInt(Math.floor((usd / p.strkUsd) * 1e6)) * 10n ** 12n;
  const tokens = (usd: number) => BigInt(Math.floor((usd / p.tokenUsd) * 1e6)) * 10n ** 12n;
  const half = p.inventoryUsd / 2;
  return {
    minFillQuote: fri(0.01), maxFillTokens: tokens(half), maxFillQuote: fri(half),
    windowTokensOut: tokens(p.inventoryUsd), windowQuoteOut: fri(p.inventoryUsd), window: 3_600n,
    maxAge: 600n, aSpreadBps: 30n, reachTicks: 200n,
  };
}
export const limitsWords = (l: MarketLimitsRaw): bigint[] => [l.minFillQuote, l.maxFillTokens, l.maxFillQuote, l.windowTokensOut, l.windowQuoteOut, l.window, l.maxAge, l.aSpreadBps, l.reachTicks];

/** Path A's Ekubo pool fee: Arc's larger side + this chain's larger extra + a 50 bps spread (the contract refuses a
 *  pool fee below Arc side + extra + a_spread). */
export const pathAFeeBps = (arcSideBps: number, fee: MarketFeeChoice) => arcSideBps + Math.max(fee.buyBps, fee.sellBps) + 50;

// ─────────────────────────────── orchestration ───────────────────────────────

/** Everything the job does on a chain. Each `has*`/`*Done` read is what makes the step it guards idempotent. */
/** Everything the job does on a chain. Every send returns its tx hash as soon as it is BROADCAST (the job saves it
 *  before waiting on it, so a timeout or a crash resumes by waiting on that hash, never by sending again); `txState`
 *  says how it ended. The reads are what make the steps they guard idempotent. */
export type Chain = "home" | "starknet";
export interface SetupDrivers {
  now(): number;
  txState(chain: Chain, tx: string): Promise<"ok" | "reverted" | "pending">;
  /** the sending account's next nonce on that chain (pending txs included where the node shows them) */
  nonce(chain: Chain): Promise<bigint>;
  // pay
  verifyPayment(order: SetupOrder): Promise<string | null>; // null = ok, else why not
  // copy: deployed, and routed to the token's own home router (checked on the home chain)
  copyReady(order: SetupOrder): Promise<boolean>;
  // deploy
  extAddress(order: SetupOrder): string;
  extDeployed(ext: string): Promise<boolean>;
  extPaused(ext: string): Promise<boolean>;
  deployExtPaused(order: SetupOrder, nonce: bigint): Promise<string>; // one multicall: deploy + set_paused(true)
  pause(ext: string): Promise<string>;
  // buy (on the home chain, by the platform's setup account)
  homeTokenBalance(order: SetupOrder): Promise<bigint>;
  prepareBuy(order: SetupOrder): Promise<void>; // approvals (idempotent, waited on), before the buy's nonce is taken
  buyTokens(order: SetupOrder, nonce: bigint): Promise<string>;
  // move
  extTokenBalance(order: SetupOrder, ext: string): Promise<bigint>;
  prepareMove(order: SetupOrder, ext: string, tokens: bigint): Promise<void>; // the router approval, as above
  moveToStarknet(order: SetupOrder, ext: string, tokens: bigint, nonce: bigint): Promise<string>;
  // strk
  extStrkBalance(ext: string): Promise<bigint>;
  strkTarget(order: SetupOrder): bigint;
  sendStrk(ext: string, amount: bigint, nonce: bigint): Promise<string>;
  // open
  pathAOpen(ext: string): Promise<boolean>;
  openPathA(order: SetupOrder, ext: string, nonce: bigint): Promise<string>;
  // register / live
  register(order: SetupOrder, ext: string, status: "awaiting-push" | "live" | "paused"): Promise<void>;
  pushFresh(ext: string): Promise<boolean>;
  /** the keeper's own health for this market: running, not halted, its last push confirmed. A fresh push alone could be
   *  a leaked pusher's (the keeper then halts and pauses): the job never unpauses over a halted keeper */
  keeperReady(ext: string): Promise<boolean>;
  unpause(ext: string, nonce: bigint): Promise<string>;
}

export interface RunOptions {
  save: (j: SetupJob) => Promise<void>;
  /** how long one call may wait for something outside the job (the Hyperlane delivery, the keeper's first push);
   *  past it the job returns still `running` and the next call resumes */
  waitMs?: number;
  pollMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /** runs one send (nonce read → broadcast) holding the sending account's lock: jobs for other tokens share the
   *  account, and two of them must never sign with the same nonce */
  withSender?: <T>(chain: Chain, f: () => Promise<T>) => Promise<T>;
}

/** A send whose hash was lost (its nonce used up) but whose effect hasn't shown up this long: stop, never re-send. */
export const LOST_SEND_MS = 30 * 60_000;
/** Backoff before a failed job is retried automatically: 1 min, doubling, at most 1 h. */
export const retryDelayMs = (failures: number) => Math.min(60_000 * 2 ** Math.max(0, failures - 1), 3_600_000);

/** An error as the job stores and shows it (public): one line, no URLs (an RPC URL can carry a key). */
export const publicError = (e: unknown) => String((e as Error)?.message ?? e).replace(/\s+/g, " ").replace(/\b[a-z]+:\/\/\S+/gi, "<url>").slice(0, 300);

/** The token inventory a buy should at least have bought (95% of the quote at the order's price). */
export const minBoughtTokens = (o: SetupOrder) => BigInt(Math.floor((o.quote.tokenBuyUsd / o.tokenUsd) * 0.95 * 1e6)) * 10n ** 12n;

/** Advance the job as far as it can go now. Returns the updated job (also saved after every step). A failed step
 *  stops the job with the market paused (and unlisted); calling again retries the failed step. */
export async function runSetup(job: SetupJob, d: SetupDrivers, o: RunOptions): Promise<SetupJob> {
  let j = structuredClone(job);
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const waitMs = o.waitMs ?? 120_000;
  const pollMs = o.pollMs ?? 5_000;
  const set = async (s: SetupStepName, patch: Partial<SetupStep>) => {
    j = { ...j, steps: { ...j.steps, [s]: { ...j.steps[s], ...patch, at: d.now() } }, updatedAt: d.now() };
    await o.save(j);
  };
  const waitFor = async (check: () => Promise<boolean>) => {
    const until = d.now() + waitMs;
    for (;;) {
      if (await check()) return true;
      if (d.now() >= until) return false;
      await sleep(pollMs);
    }
  };
  const settled = async (chain: Chain, tx: string): Promise<"ok" | "reverted" | "pending"> => {
    const last = { st: "pending" as "ok" | "reverted" | "pending" };
    await waitFor(async () => (last.st = await d.txState(chain, tx)) !== "pending");
    return last.st;
  };
  const withSender = o.withSender ?? (<T,>(_c: Chain, f: () => Promise<T>) => f());
  /** One send for step `s`, at most one of it on chain. `done` reads the step's effect (deployed, balance in, ...).
   *  - a hash saved earlier is waited on; sent again only if it reverted and its effect isn't there;
   *  - no hash but a nonce saved (the process died between broadcast and save): that nonce used up = it went out,
   *    wait on the effect (stop after LOST_SEND_MS, never re-send) — unless `repeatable` (deploy, open, unpause:
   *    a second copy only reverts, and the fail-safe pause can undo an unpause that went out): then send again;
   *    nonce not used = send again with the SAME nonce;
   *  - a new send takes the account's nonce under the sender lock and saves it before broadcasting.
   *  "pending" = not settled yet: the job returns and the next call resumes here. */
  const sendOnce = async (s: SetupStepName, chain: Chain, submit: (nonce: bigint) => Promise<string>, done: () => Promise<boolean>, repeatable = false): Promise<"ok" | "pending"> => {
    const st0 = j.steps[s];
    let pinned: bigint | undefined;
    if (st0.tx) {
      const st = await settled(chain, st0.tx);
      if (st === "pending") return st;
      if (await done()) return "ok"; // landed (or reverted, but an earlier copy's effect is in)
      // landed but undone since (the fail-safe paused it again): a repeatable step sends again; money never does
      if (st === "ok" && !repeatable) return "ok";
    } else if (st0.nonce != null) {
      const n = BigInt(st0.nonce);
      if ((await d.nonce(chain)) > n) {
        if (await waitFor(done)) return "ok";
        if (!repeatable) {
          if (d.now() - (st0.sentAt ?? d.now()) > LOST_SEND_MS) throw new Error("a send went out but its effect never showed up: needs an operator check (not sent again)");
          return "pending";
        }
      } else pinned = n;
    }
    const tx = await withSender(chain, async () => {
      const n = pinned ?? (await d.nonce(chain));
      await set(s, { state: "sending", tx: undefined, nonce: n.toString(), sentAt: d.now() });
      let h: string;
      try {
        h = await submit(n);
      } catch (e) {
        // still holding the sender lock, so nobody else can use `n`: if it stays unused a few seconds (a send that
        // reached a mempool shows up by then), the node refused it: release the nonce, so a later retry doesn't take
        // another job's use of it for this send (REVIEW: lost nonce)
        let used = false;
        for (let i = 0; i < 10 && !used; i++) { used = (await d.nonce(chain).catch(() => n + 1n)) > n; if (!used) await sleep(1_000); }
        if (!used) await set(s, { nonce: undefined, sentAt: undefined });
        throw e;
      }
      await set(s, { tx: h });
      return h;
    });
    const st = await settled(chain, tx);
    if (st === "reverted") throw new Error("the transaction reverted");
    return st;
  };
  // a retry starts the failed step over (its saved tx, if any, is waited on first), after the backoff
  if (SETUP_STEPS.some((s) => j.steps[s].state === "failed")) {
    if (j.retryAt && d.now() < j.retryAt) return j;
    for (const s of SETUP_STEPS) if (j.steps[s].state === "failed") j.steps[s] = { ...j.steps[s], state: "todo", error: undefined };
  }
  const ext = (j.ext ??= d.extAddress(j.order));

  for (const s of SETUP_STEPS) {
    if (j.steps[s].state === "done") continue;
    try {
      switch (s) {
        case "pay": {
          const why = await d.verifyPayment(j.order);
          if (why) throw new Error(why);
          await set(s, { state: "done", tx: j.order.payTx });
          break;
        }
        case "copy": {
          if (!(await waitFor(() => d.copyReady(j.order)))) return j; // still waiting on the creator's multicall
          await set(s, { state: "done" });
          break;
        }
        case "deploy": {
          if (!(await d.extDeployed(ext)) && (await sendOnce(s, "starknet", (n) => d.deployExtPaused(j.order, n), () => d.extDeployed(ext), true)) === "pending") return j;
          // deployed earlier by a run that died before saving: still make sure it is paused
          if (!(await d.extPaused(ext))) await withSender("starknet", () => d.pause(ext));
          await set(s, { state: "done" });
          break;
        }
        case "buy": {
          // decided by the saved tx, never by a balance (anyone can send the setup account a token dust)
          if (!j.steps.buy.tx && j.steps.buy.nonce == null) await withSender("home", () => d.prepareBuy(j.order));
          const bought = async () => (await d.homeTokenBalance(j.order)) >= minBoughtTokens(j.order);
          if ((await sendOnce(s, "home", (n) => d.buyTokens(j.order, n), bought)) === "pending") return j;
          const held = await d.homeTokenBalance(j.order);
          if (held < minBoughtTokens(j.order)) throw new Error(`the inventory buy filled less than 95% of the quoted tokens`);
          j.boughtTokens = held.toString();
          await set(s, { state: "done" });
          break;
        }
        case "move": {
          if (!j.steps.move.tx && j.steps.move.nonce == null) { // nothing sent yet: move everything held (bought + any dust)
            const held = await d.homeTokenBalance(j.order);
            if (held > 0n) await set(s, { note: held.toString() });
          }
          const amount = BigInt(j.steps.move.note ?? j.boughtTokens ?? "0");
          if (amount === 0n) throw new Error("nothing to move");
          const arrived = async () => (await d.extTokenBalance(j.order, ext)) >= amount;
          if (!j.steps.move.tx && j.steps.move.nonce == null) await withSender("home", () => d.prepareMove(j.order, ext, amount));
          if ((await sendOnce(s, "home", (n) => d.moveToStarknet(j.order, ext, amount, n), arrived)) === "pending") return j;
          if (!(await waitFor(arrived))) return j; // in flight (Hyperlane's delivery)
          await set(s, { state: "done" });
          break;
        }
        case "strk": {
          const target = d.strkTarget(j.order);
          const funded = async () => (await d.extStrkBalance(ext)) >= target;
          if (!(await funded()) && (await sendOnce(s, "starknet", async (n) => d.sendStrk(ext, target - (await d.extStrkBalance(ext)), n), funded)) === "pending") return j;
          await set(s, { state: "done" });
          break;
        }
        case "open": {
          if (!(await d.pathAOpen(ext)) && (await sendOnce(s, "starknet", (n) => d.openPathA(j.order, ext, n), () => d.pathAOpen(ext), true)) === "pending") return j;
          await set(s, { state: "done" });
          break;
        }
        case "register": {
          await d.register(j.order, ext, "awaiting-push");
          await set(s, { state: "done" });
          break;
        }
        case "live": {
          if (!(await waitFor(async () => (await d.pushFresh(ext)) && (await d.keeperReady(ext))))) {
            await set(s, { note: "waiting for the first price update" });
            return j;
          }
          if ((await d.extPaused(ext)) && (await sendOnce(s, "starknet", (n) => d.unpause(ext, n), async () => !(await d.extPaused(ext)), true)) === "pending") return j;
          await d.register(j.order, ext, "live");
          j.failures = 0;
          await set(s, { state: "done", note: undefined });
          break;
        }
      }
    } catch (e) {
      j.failures = (j.failures ?? 0) + 1;
      j.retryAt = d.now() + retryDelayMs(j.failures);
      await set(s, { state: "failed", error: publicError(e) });
      // fail-safe: whatever broke, the market stays paused, and a listed market is marked paused (pages drop it)
      try {
        if (s !== "pay" && s !== "copy" && (await d.extDeployed(ext)) && !(await d.extPaused(ext))) await withSender("starknet", () => d.pause(ext));
      } catch {
        /* the step's error is the one reported */
      }
      // a listed market is marked paused (pages drop it). A failure inside `live` keeps it "awaiting-push": it is
      // paused on chain either way, and the keeper must keep pushing or the retry would wait forever (REVIEW)
      if (j.steps.register.state === "done") await d.register(j.order, ext, s === "live" ? "awaiting-push" : "paused").catch(() => undefined);
      return j;
    }
  }
  return j;
}

/** This market in the keeper's /health (a list or a map of markets, keyed or tagged by pool): running, not halted,
 *  its last push confirmed. Anything unreadable is not ok. */
export function keeperMarketOk(health: unknown, pool: string): boolean {
  if (!health || typeof health !== "object") return false;
  const h = health as { markets?: unknown };
  const list: unknown[] = Array.isArray(h.markets) ? h.markets : h.markets && typeof h.markets === "object" ? Object.entries(h.markets as Record<string, object>).map(([k, v]) => ({ pool: k, ...v })) : [];
  const same = (a: unknown) => { try { return typeof a === "string" && BigInt(a) === BigInt(pool); } catch { return false; } };
  const m = list.find((x) => !!x && typeof x === "object" && (same((x as { pool?: unknown }).pool) || same((x as { address?: unknown }).address))) as { halted?: unknown; state?: unknown; lastPush?: { confirmed?: unknown } } | undefined;
  return !!m && m.halted === false && m.lastPush?.confirmed === true && (m.state == null || m.state === "ok"); // the keeper's states: ok | stale | paused-lag | halted
}
