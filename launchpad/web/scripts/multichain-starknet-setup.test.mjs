// The automatic Starknet market setup (lib/multichain/starknetSetup.ts): the orchestration against fake chains.
// Order, idempotency on resume after a crash or a timeout at every send, fail-safe pause + unlisting, the quote,
// the limits (STRK units) and the creator's signed message. Each reproduced review finding has its test here.
import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_INVENTORY_USD, keeperMarketOk, minBoughtTokens, newSetupJob, nextSetupStep, publicError, quoteStarknetSetup, runSetup, setupLimits, setupMessage, setupStatus, SETUP_STEPS } from "../lib/multichain/starknetSetup.ts";

const quote = quoteStarknetSetup({ strkUsd: 0.044 });
const order = {
  net: "testnet", home: 5042002, token: "0xtok", copy: "0xcopy", creator: "0xc", creatorStarknet: "0x5c", payTx: "0xpay", fee: { buyBps: 0, sellBps: 0, creatorShareBps: 5000 },
  inventoryUsd: 20, pushDays: 30, quote, homeDomain: 5042, tokenUsd: 0.000003, quoteDecimals: 6, arcSideBps: 100,
  homeKey: { currency0: "0x36", currency1: "0xtok", fee: 0, tickSpacing: 60, hooks: "0xh" },
};
const BUY = 6_666_666n * 10n ** 18n; // ≈ $20 at $0.000003

/** A fake world: balances and flags on both chains, every broadcast tx (with its state), a log of sends. */
function world(over = {}) {
  const w = { t: 1_000, deployed: false, paused: false, held: 0n, extTok: 0n, extStrk: 0n, open: false, fresh: false, copy: true, registry: [], sends: [], txs: new Map(), deliver: true, inflight: 0n, fail: {}, slow: new Set(), n: { home: 0n, starknet: 0n }, ...over };
  const chainOf = (k) => (k === "buy" || k === "move" ? "home" : "starknet");
  // a send: like a node, a nonce already used is refused (a duplicate can't land); its effect lands at once; its
  // receipt is "pending" while its kind is in `slow`
  const send = (k, effect, nonce) => {
    if (w.fail[k]) { const f = w.fail[k]; delete w.fail[k]; throw new Error(f); }
    const c = chainOf(k);
    if (nonce != null && nonce !== w.n[c]) throw new Error(`nonce ${nonce} refused (account at ${w.n[c]})`);
    w.n[c]++;
    w.sends.push(k); effect(); const tx = `0x${k}${w.sends.length}`; w.txs.set(tx, { k, st: "ok" }); return tx;
  };
  const d = {
    now: () => (w.t += 10),
    nonce: async (c) => w.n[c],
    prepareBuy: async () => {},
    prepareMove: async () => {},
    txState: async (_c, tx) => { const x = w.txs.get(tx); return !x ? "pending" : w.slow.has(x.k) ? "pending" : x.st; },
    verifyPayment: async () => w.payWhy ?? null,
    copyReady: async () => w.copy,
    extAddress: () => "0xext",
    extDeployed: async () => w.deployed,
    extPaused: async () => w.paused,
    deployExtPaused: async (_o, n) => send("deploy", () => { w.deployed = true; w.paused = true; }, n),
    pause: async () => send("pause", () => { w.paused = true; }),
    homeTokenBalance: async () => w.held,
    buyTokens: async (_o, n) => send("buy", () => { w.held += w.buyGives ?? BUY; }, n),
    extTokenBalance: async () => w.extTok,
    moveToStarknet: async (_o, _e, t, n) => send("move", () => { w.held -= t; if (w.deliver) w.extTok += t; else w.inflight += t; }, n),
    extStrkBalance: async () => w.extStrk,
    strkTarget: () => 500n,
    sendStrk: async (_e, a, n) => send("strk", () => { w.extStrk += a; }, n),
    pathAOpen: async () => w.open,
    openPathA: async (_o, _e, n) => send("open", () => { w.open = true; }, n),
    register: async (_o, _e, s) => { w.registry.push(s); },
    pushFresh: async () => w.fresh,
    keeperReady: async () => w.keeperOk ?? true,
    unpause: async (_e, n) => send("unpause", () => { w.paused = false; }, n),
  };
  return { w, d };
}
const opts = (saves = []) => ({ save: async (j) => { saves.push(structuredClone(j)); }, waitMs: 30, pollMs: 10, sleep: async () => {} });

test("the whole job in order; paused until the keeper's push is fresh, then live", async () => {
  const { w, d } = world();
  let j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(nextSetupStep(j), "live");
  assert.equal(w.paused, true, "market stays paused while waiting for the first push");
  assert.deepEqual(w.registry, ["awaiting-push"]);
  w.fresh = true;
  j = await runSetup(j, d, opts());
  assert.equal(setupStatus(j), "done");
  assert.deepEqual(w.sends, ["deploy", "buy", "move", "strk", "open", "unpause"]);
  assert.equal(w.paused, false);
  assert.deepEqual(w.registry, ["awaiting-push", "live"]);
  assert.equal(w.extTok, BUY);
  assert.equal(w.extStrk, 500n);
});

test("re-running a finished job sends nothing", async () => {
  const { w, d } = world({ fresh: true });
  const j = await runSetup(newSetupJob(order, 0), d, opts());
  const n = w.sends.length;
  await runSetup(j, d, opts());
  assert.equal(w.sends.length, n);
});

test("a crash between a broadcast and saving its hash resumes without sending twice (chain-state guards)", async () => {
  for (const step of ["deploy", "buy", "move", "strk", "open", "live"]) {
    const { w, d } = world({ fresh: true });
    let last = null;
    // the process dies the moment it tries to record this step's tx hash: the send happened, the save didn't
    const save = async (j) => { if (j.steps[step].tx) throw new Error("crash"); last = structuredClone(j); };
    await assert.rejects(runSetup(newSetupJob(order, 0), d, { ...opts(), save }), /crash/);
    const sendsBefore = w.sends.length;
    const j = await runSetup(last, d, opts());
    assert.equal(setupStatus(j), "done", `${step}: resumes to done`);
    const again = w.sends.slice(sendsBefore);
    assert.ok(!again.includes(step === "live" ? "unpause" : step), `${step}: not sent twice (${again})`);
  }
  // `buy` too: its nonce was saved before the broadcast, so a used-up nonce means it went out (no second buy)
});

test("REVIEW F1/F1b: a receipt that times out (still pending) is waited on, never sent again", async () => {
  for (const k of ["buy", "strk", "move", "deploy", "open"]) {
    const { w, d } = world({ fresh: true, slow: new Set([k]) });
    let j = await runSetup(newSetupJob(order, 0), d, opts());
    assert.equal(setupStatus(j), "running", `${k}: still running while its tx is pending`);
    j = await runSetup(j, d, opts()); // a poll while still pending
    w.slow.delete(k); // it confirms
    j = await runSetup(j, d, opts());
    assert.equal(setupStatus(j), "done", k);
    assert.equal(w.sends.filter((s) => s === k).length, 1, `${k} sent once`);
  }
});

test("REVIEW F2: token dust sent to the setup account doesn't skip the paid buy", async () => {
  const { w, d } = world({ fresh: true, held: 1n });
  const j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(setupStatus(j), "done");
  assert.equal(w.sends.filter((s) => s === "buy").length, 1);
  assert.ok(w.extTok >= BUY);
});

test("a buy that fills under 95% of the quoted tokens fails (paused)", async () => {
  const { w, d } = world({ fresh: true, buyGives: minBoughtTokens(order) - 1n });
  const j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(j.steps.buy.state, "failed");
  assert.equal(w.paused, true);
});

test("REVIEW F3: a failure after the market is listed leaves it paused on chain (registry: see KEEPER REVIEW 1)", async () => {
  const { w, d } = world({ fresh: true, fail: { unpause: "RPC down" } });
  const j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(j.steps.live.state, "failed");
  assert.notEqual(w.registry.at(-1), "live");
  assert.equal(w.paused, true);
});

test("a failing step stops the job with the market paused and unlisted; a retry continues", async () => {
  const { w, d } = world({ fresh: true, fail: { strk: "STRK float empty" } });
  let j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(setupStatus(j), "failed");
  assert.match(j.steps.strk.error, /float empty/);
  assert.equal(w.paused, true);
  assert.deepEqual(w.registry, []);
  w.t += 3_600_000; // past the retry backoff
  j = await runSetup(j, d, opts());
  assert.equal(setupStatus(j), "done");
});

test("a reverted tx is sent again on retry (and only then)", async () => {
  const { w, d } = world({ fresh: true });
  const orig = d.sendStrk;
  let first = true;
  d.sendStrk = async (...a) => { const tx = await orig(...a); if (first) { first = false; w.txs.get(tx).st = "reverted"; w.extStrk = 0n; } return tx; };
  let j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(j.steps.strk.state, "failed");
  w.t += 3_600_000; // past the retry backoff
  j = await runSetup(j, d, opts());
  assert.equal(setupStatus(j), "done");
  assert.equal(w.sends.filter((s) => s === "strk").length, 2);
});

test("a bad payment fails at once and sends nothing", async () => {
  const { w, d } = world({ payWhy: "paid by someone other than the token's creator" });
  const j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(j.steps.pay.state, "failed");
  assert.deepEqual(w.sends, []);
});

test("waiting on the creator's copy or on Hyperlane's delivery returns still running, then resumes", async () => {
  const { w, d } = world({ copy: false, fresh: true });
  let j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(nextSetupStep(j), "copy");
  assert.deepEqual(w.sends, []);
  w.copy = true; w.deliver = false;
  j = await runSetup(j, d, opts());
  assert.equal(nextSetupStep(j), "move", "waits for the delivery");
  w.extTok = w.inflight;
  j = await runSetup(j, d, opts());
  assert.equal(setupStatus(j), "done");
  assert.equal(w.sends.filter((s) => s === "move").length, 1, "moved once");
});

test("errors shown publicly carry no URLs (an RPC URL can hold a key)", () => {
  assert.equal(publicError(new Error("fetch https://rpc.example/v2/SECRETKEY failed")), "fetch <url> failed");
});

test("the signed message names every choice and the payment", () => {
  const m = setupMessage({ net: "mainnet", token: "0xAbC", copy: "0xC0", creatorStarknet: "0x5C", payTx: "0xPAY", fee: { buyBps: 50, sellBps: 30, creatorShareBps: 4000 }, inventoryUsd: 20, pushDays: 30 });
  for (const s of ["mainnet", "0xabc", "0xc0", "0x5c", "0xpay", "buy 50 bps", "sell 30 bps", "my share 4000 bps", "$20 a side", "30 days"]) assert.ok(m.includes(s), s);
});

test("quote: inventory both sides + gas + push budget + move + margin; USDC 6 dp; bounds", () => {
  const q = quoteStarknetSetup({ strkUsd: 0.05, inventoryUsd: 20, pushDays: 30 });
  assert.equal(q.lines.length, 6);
  assert.equal(q.lines[0].usd, 20);
  assert.equal(q.lines[1].usd, 20);
  assert.ok(q.totalUsd > 40 && q.totalUsd < 80, String(q.totalUsd));
  assert.equal(q.usdc6, String(Math.round(q.totalUsd * 1e6)));
  assert.equal(quoteStarknetSetup({ strkUsd: 0.05, inventoryUsd: 1 }).inventoryUsd, 10, "minimum $10 a side");
  assert.equal(quoteStarknetSetup({ strkUsd: 0.05 }).inventoryUsd, DEFAULT_INVENTORY_USD);
  assert.throws(() => quoteStarknetSetup({ strkUsd: 0 }));
  assert.ok(quoteStarknetSetup({ strkUsd: 0.05, pushDays: 90 }).totalUsd > q.totalUsd);
});

test("REVIEW F4: limits are in STRK fri (what fills pay or get here): $10 a fill at $0.044 ≈ 227 STRK", () => {
  const l = setupLimits({ inventoryUsd: 20, tokenUsd: 0.000003, strkUsd: 0.044 });
  const strk = (v) => Number(v) / 1e18;
  assert.ok(Math.abs(strk(l.maxFillQuote) - 227.27) < 0.01, String(strk(l.maxFillQuote)));
  assert.ok(Math.abs(strk(l.windowQuoteOut) - 454.55) < 0.01);
  assert.ok(Math.abs(strk(l.minFillQuote) - 0.2273) < 0.001);
  assert.equal(l.maxAge, 600n);
  assert.ok(l.maxFillTokens > 3_000_000n * 10n ** 18n && l.maxFillTokens < 3_400_000n * 10n ** 18n, String(l.maxFillTokens));
  assert.equal(SETUP_STEPS.length, 9);
});

// ── perfection pass: chaos, reproduced review findings ──

/** Wraps a world's drivers with a watchdog: the market is never unpaused while anything is missing, and the
 *  registry never says live for a paused market. */
function watched(w, d) {
  const unpause = d.unpause;
  d.unpause = async (...a) => {
    assert.ok(w.extTok > 0n && w.extStrk > 0n && w.open && w.fresh, `unpaused half-open: tok ${w.extTok} strk ${w.extStrk} open ${w.open} fresh ${w.fresh}`);
    return unpause(...a);
  };
  const register = d.register;
  d.register = async (o, e, st) => { if (st === "live") assert.equal(w.paused, false, "listed live while paused"); return register(o, e, st); };
  return d;
}
const rng = (seed) => () => ((seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31);

test("CHAOS: a crash at every save (before or after it lands) resumes to done, every money send exactly once", async () => {
  // count the saves of one clean run, then kill the process at each of them in turn
  const { d: d0 } = world({ fresh: true });
  const saves = [];
  await runSetup(newSetupJob(order, 0), d0, opts(saves));
  for (let at = 0; at < saves.length; at++) {
    for (const when of ["before", "after"]) {
      const { w, d } = world({ fresh: true });
      watched(w, d);
      let n = 0, last = newSetupJob(order, 0);
      const save = async (j) => { if (n++ === at) { if (when === "after") last = structuredClone(j); throw new Error("killed"); } last = structuredClone(j); };
      await runSetup(newSetupJob(order, 0), d, { ...opts(), save }).catch((e) => assert.match(e.message, /killed/));
      let j = last;
      for (let i = 0; i < 5 && setupStatus(j) !== "done"; i++) { w.t += 3_600_000; j = await runSetup(j, d, opts()); }
      assert.equal(setupStatus(j), "done", `save ${at} ${when}: ${JSON.stringify(j.steps.live)} ${JSON.stringify(j.steps.register)} sends ${w.sends} paused ${w.paused}`);
      for (const k of ["deploy", "buy", "move", "strk", "open"]) assert.equal(w.sends.filter((s) => s === k).length, 1, `save ${at} ${when}: ${k} once (${w.sends})`);
      assert.equal(w.paused, false, `save ${at} ${when}: ends live`); // an unpause may repeat after a fail-safe pause
    }
  }
});

test("CHAOS: RPC down at random (reads, sends, broadcasts that land but answer an error): never half-open, never sent twice", async () => {
  for (let seed = 1; seed <= 60; seed++) {
    const r = rng(seed);
    const { w, d } = world({ fresh: true });
    watched(w, d);
    for (const [name, fn] of Object.entries(d)) {
      if (typeof fn !== "function" || name === "now" || name === "extAddress" || name === "strkTarget") continue;
      d[name] = async (...a) => {
        const x = r();
        if (x < 0.12) throw new Error(`RPC down (${name})`); // refused before reaching the chain
        const out = await fn(...a);
        if (x > 0.94 && /^(buyTokens|moveToStarknet|sendStrk|openPathA|deployExtPaused|unpause)$/.test(name)) throw new Error(`RPC timeout after broadcast (${name})`); // it went out
        return out;
      };
    }
    let j = newSetupJob(order, 0);
    for (let i = 0; i < 80 && setupStatus(j) !== "done"; i++) { w.t += 3_600_000; j = await runSetup(j, d, opts()).catch(() => j); }
    assert.equal(setupStatus(j), "done", `seed ${seed}: reaches done (${JSON.stringify(Object.fromEntries(Object.entries(j.steps).map(([k, v]) => [k, v.state])))})`);
    // money moves exactly once; deploy / open / unpause may repeat (a copy only reverts; the fail-safe pause undoes an unpause)
    for (const k of ["buy", "move", "strk"]) assert.equal(w.sends.filter((s) => s === k).length, 1, `seed ${seed}: ${k} landed once (${w.sends})`);
    for (const k of ["deploy", "open"]) assert.equal(w.sends.filter((s) => s === k).length, 1, `seed ${seed}: ${k} once (${w.sends})`);
    assert.equal(w.paused, false);
    assert.equal(w.extTok, BUY);
    assert.equal(w.extStrk, 500n);
  }
});

test("REVIEW 2/F2: a crash before the hash is saved, resumed while that tx is still pending, never sends again", async () => {
  for (const k of ["buy", "move", "strk"]) {
    // the tx went out and is pending: its effect hasn't landed, but its nonce is used
    const { w, d } = world({ fresh: true });
    let held = null;
    const orig = { buy: d.buyTokens, move: d.moveToStarknet, strk: d.sendStrk }[k];
    const name = { buy: "buyTokens", move: "moveToStarknet", strk: "sendStrk" }[k];
    d[name] = async (...a) => {
      // broadcast: the nonce is used now, the effect only once it "mines" (later), and the process dies before the save
      const c = k === "strk" ? "starknet" : "home";
      w.n[c]++;
      held = () => { w.n[c]--; return orig(...a); };
      throw new Error("killed");
    };
    let last;
    const save = async (j) => { last = structuredClone(j); };
    await runSetup(newSetupJob(order, 0), d, { ...opts(), save });
    d[name] = orig;
    const j1 = await runSetup(last, d, opts()); // resumed while pending: waits, sends nothing
    assert.equal(w.sends.filter((s) => s === k).length, 0, `${k}: not re-sent while pending`);
    await held(); // it mines
    let j = j1;
    for (let i = 0; i < 4 && setupStatus(j) !== "done"; i++) { w.t += 3_600_000; j = await runSetup(j, d, opts()); }
    assert.equal(setupStatus(j), "done", k);
    assert.equal(w.sends.filter((s) => s === k).length, 1, `${k} landed once`);
  }
});

test("a lost send whose effect never shows up stops after LOST_SEND_MS with an operator note, never re-sends", async () => {
  const { w, d } = world({ fresh: true });
  d.sendStrk = async () => { w.n.starknet++; throw new Error("killed"); }; // nonce used, effect never lands
  let last;
  await runSetup(newSetupJob(order, 0), d, { ...opts(), save: async (j) => { last = structuredClone(j); } });
  w.t += 61_000; // past the first retry's backoff
  let j = await runSetup(last, d, opts());
  assert.equal(setupStatus(j), "running", "waits on the effect");
  w.t += 31 * 60_000;
  j = await runSetup(j, d, opts());
  assert.equal(j.steps.strk.state, "failed");
  assert.match(j.steps.strk.error, /operator/);
  assert.equal(w.sends.filter((s) => s === "strk").length, 0);
  assert.equal(w.paused, true);
});

test("REVIEW 3: a failed job is not retried on every poll (backoff 1 min, doubling)", async () => {
  const { w, d } = world({ fresh: true, extStrkFloat: 0n });
  d.sendStrk = async () => { w.sends.push("strk-revert"); return "0xrev"; };
  w.txs.set("0xrev", { k: "strk", st: "reverted" });
  let j = newSetupJob(order, 0);
  for (let i = 0; i < 20; i++) j = await runSetup(j, d, opts()); // 20 polls in a few seconds
  assert.equal(setupStatus(j), "failed");
  assert.equal(w.sends.filter((s) => s === "strk-revert").length, 1, "one send, not one per poll");
  w.t += 61_000;
  j = await runSetup(j, d, opts());
  assert.equal(w.sends.filter((s) => s === "strk-revert").length, 2, "retried after the backoff");
  assert.ok(j.retryAt - w.t >= 110_000, "next backoff doubled");
});

test("REVIEW 4: the payment floor is the quote less its margin (never the inventory)", () => {
  for (const inv of [20, 1_000, 5_000]) {
    const q = quoteStarknetSetup({ strkUsd: 0.044, inventoryUsd: inv });
    const margin = q.lines.at(-1).usd;
    assert.ok(Number(q.minUsdc6) / 1e6 >= q.totalUsd - margin - 0.01, `${inv}: floor ${q.minUsdc6}`);
    assert.ok(Number(q.minUsdc6) / 1e6 >= 2 * inv, `${inv}: covers both inventory sides`);
  }
});

test("KEEPER REVIEW 1: a failure inside `live` keeps the market awaiting-push (the keeper keeps pushing), then goes live", async () => {
  const { w, d } = world({ fresh: true, fail: { unpause: "RPC down" } });
  let j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(j.steps.live.state, "failed");
  assert.deepEqual(w.registry, ["awaiting-push", "awaiting-push"], "not 'paused': the keeper only pushes awaiting-push|live");
  w.t += 3_600_000;
  j = await runSetup(j, d, opts());
  assert.equal(setupStatus(j), "done");
  assert.equal(w.registry.at(-1), "live");
});

test("KEEPER REVIEW 2: a send the node refused releases its nonce; another job using it later doesn't strand this one", async () => {
  const { w, d } = world({ fresh: true, fail: { strk: "insufficient funds" } });
  let j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(j.steps.strk.state, "failed");
  assert.equal(j.steps.strk.nonce, undefined, "nonce released");
  w.n.starknet += 3n; // other tokens' jobs use the account meanwhile
  w.t += 3_600_000;
  j = await runSetup(j, d, opts());
  assert.equal(setupStatus(j), "done");
  assert.equal(w.sends.filter((s) => s === "strk").length, 1);
});

test("KEEPER REVIEW 2b: a send that errored but DID go out (its nonce used under the lock) keeps the nonce: never re-sent", async () => {
  const { w, d } = world({ fresh: true });
  const orig = d.sendStrk;
  d.sendStrk = async (...a) => { await orig(...a); throw new Error("timeout"); }; // went out, answered an error
  let j = await runSetup(newSetupJob(order, 0), d, opts());
  d.sendStrk = orig;
  assert.ok(j.steps.strk.nonce != null);
  w.t += 3_600_000;
  j = await runSetup(j, d, opts());
  assert.equal(setupStatus(j), "done");
  assert.equal(w.sends.filter((s) => s === "strk").length, 1);
});

test("KEEPER REVIEW 3: a fresh push isn't enough: no unpause while the keeper reports the market halted", async () => {
  const { w, d } = world({ fresh: true, keeperOk: false }); // e.g. a leaked pusher's push: the keeper halted + paused
  let j = await runSetup(newSetupJob(order, 0), d, opts());
  assert.equal(nextSetupStep(j), "live");
  assert.equal(w.paused, true);
  assert.ok(!w.sends.includes("unpause"));
  w.keeperOk = true;
  j = await runSetup(j, d, opts());
  assert.equal(setupStatus(j), "done");
});

test("the keeper's /health is read strictly: this pool, not halted, last push confirmed", () => {
  const p = "0x0abc";
  assert.equal(keeperMarketOk({ markets: [{ pool: "0xabc", halted: false, state: "ok", lastPush: { confirmed: true } }] }, p), true);
  for (const state of ["stale", "paused-lag", "running"]) assert.equal(keeperMarketOk({ markets: { "0xabc": { halted: false, state, lastPush: { confirmed: true } } } }, p), false, state);
  assert.equal(keeperMarketOk({ markets: { "0x0abc": { halted: "push reverted", state: "halted", lastPush: { confirmed: true } } } }, p), false, "halt reason string");
  assert.equal(keeperMarketOk({ markets: { "0x000abc": { halted: false, state: "ok", lastPush: { confirmed: true } } } }, p), true, "padded key");
  assert.equal(keeperMarketOk({ markets: { "0xabc": { halted: false, state: "ok", lastPush: { confirmed: true } } } }, p), true);
  assert.equal(keeperMarketOk({ markets: [{ pool: "0xabc", halted: true, lastPush: { confirmed: true } }] }, p), false);
  assert.equal(keeperMarketOk({ markets: [{ pool: "0xabc", halted: false, lastPush: { confirmed: false } }] }, p), false);
  assert.equal(keeperMarketOk({ markets: [{ pool: "0xabc", lastPush: { confirmed: true } }] }, p), false, "halted unknown = not ok");
  assert.equal(keeperMarketOk({ markets: [{ pool: "0xdef", halted: false, lastPush: { confirmed: true } }] }, p), false);
  assert.equal(keeperMarketOk({ markets: [{ pool: "0xabc", halted: false, state: "halted", lastPush: { confirmed: true } }] }, p), false);
  assert.equal(keeperMarketOk(null, p), false);
});
