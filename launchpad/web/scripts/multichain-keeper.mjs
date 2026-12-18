// THE UNIPAD PRICE-ALIGNMENT KEEPER: keeps every chain's pool of a multi-chain token at the home (Arc) price.
//
//   every tick (KEEPER_TICK_S, default 15 s), for every multi-chain token:
//     1. its canonical route (UniWarpHub.routesOf on the home chain, core.ts pickCanonical) and the chains it is live on
//     2. read the home pool (Arc v4 venue) and each remote v2 pair, the keeper's inventory, gas prices, gas-coin USD
//     3. per remote: if the gap beats the fee band + gas, size the arb (arb.ts bestArb, capped by inventory and the
//        token's caps), quote both legs exactly, and send BOTH legs at once with floors (buy where cheap, sell the same
//        tokens where dear: no leg waits on a bridge)
//     4. rebalance: tokens back through the route when a chain runs low; USDC through CCTP when KEEPER_REBALANCE_QUOTE=1;
//        alerts for anything it cannot refill on its own
//   Dry run unless KEEPER_LIVE=1 (reads, sizes and quotes everything; sends nothing). Kill switch: KEEPER_KILL=1, a file
//   <state dir>/KILL, or POST /kill with KEEPER_ADMIN_TOKEN. It also stops itself on the daily loss limit or on
//   consecutive failed legs (lib/multichain/keeper.ts stopReason).
//
//   node --experimental-strip-types scripts/multichain-keeper.mjs [--once]
// env:
//   KEEPER_CONFIG   JSON file: { net, hub, chains: { "<id>": { rpc: [..] } }, tokens: [{ home, token, creator?, caps? }],
//                   discover?: { fromBlock }, caps?, guard?, perSide?, low?, targets? }  (default scripts/keeper.mainnet.json)
//   KEEPER_KEY      the keeper's hot key (Fly secret; one dedicated key, never 4444) or KEEPER_KEY_FILE
//   KEEPER_STATE_DIR ledger + state (default ./.keeper)   PORT health server (default 8080; 0 = off)
//   KEEPER_ALERT_URL optional webhook (POST {text})       KEEPER_ADMIN_TOKEN guards POST /kill and /resume
import { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, fallback, http, getAddress, formatUnits, parseUnits } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const A = await import("../lib/multichain/arb.ts");
const K = await import("../lib/multichain/keeper.ts");
const IO = await import("../lib/multichain/keeperIo.ts");
const C = await import("../lib/multichain/core.ts");

const num = (raw, dec) => Number(formatUnits(raw, dec));
const raw = (x, dec) => parseUnits(Math.max(0, x).toFixed(Math.min(dec, 12)), dec);
const pct = (x) => `${(x * 100).toFixed(2)}%`;
const lc = (a) => a.toLowerCase();

/** Build a keeper. `cfg` is the parsed config plus { key, live, stateDir, log?, alert?, attest? }. */
export async function createKeeper(cfg) {
  const log = cfg.log ?? ((...a) => console.log(new Date().toISOString().slice(0, 19), ...a));
  const live = !!cfg.live;
  const stateDir = cfg.stateDir;
  mkdirSync(stateDir, { recursive: true });
  const ledgerFile = path.join(stateDir, "keeper-ledger.jsonl");
  const stateFile = path.join(stateDir, "keeper-state.json");
  const killFile = path.join(stateDir, "KILL");
  const caps = { ...K.DEFAULT_CAPS, ...(cfg.caps ?? {}) };
  const guard = { ...K.DEFAULT_GUARD, ...(cfg.guard ?? {}) };
  const account = privateKeyToAccount(cfg.key);
  const me = account.address;

  // ── clients ──
  const ctxs = {};
  for (const [id, c] of Object.entries(cfg.chains)) {
    const base = IO.KEEPER_CHAINS[id];
    if (!base) throw new Error(`chain ${id} is not in the keeper catalog (keeperIo.ts KEEPER_CHAINS)`);
    const chainCfg = { ...base, ...(c.overrides ?? {}), v2: c.v2 ?? base.v2, ...(c.tipWei != null ? { tipWei: BigInt(c.tipWei) } : {}) };
    const chain = defineChain({ id: Number(id), name: chainCfg.name, nativeCurrency: { name: chainCfg.native, symbol: chainCfg.native, decimals: 18 }, rpcUrls: { default: { http: c.rpc } } });
    const transport = fallback(c.rpc.map((u) => http(u, { retryCount: 2, retryDelay: 600, timeout: 20_000 })));
    ctxs[id] = { chain: chainCfg, account: me, gasPriceWei: c.gasPriceWei ?? null, pub: createPublicClient({ chain, transport }), wal: live ? createWalletClient({ chain, account, transport }) : undefined };
  }

  // ── persisted state + ledger ──
  const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
  st.moves ??= []; // { token, from, to, messageId, amount, t }
  st.cctp ??= []; // { token, from, to, hash, amount, stage, t }
  st.alerted ??= {};
  st.discoverFrom ??= cfg.discover?.fromBlock ?? null;
  st.tokens ??= [];
  const save = () => writeFileSync(stateFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
  const ledger = (row) => appendFileSync(ledgerFile, `${JSON.stringify({ t: Date.now(), ...row }, (k, v) => (typeof v === "bigint" ? v.toString() : v))}\n`);

  // today's counters survive a restart: rebuilt from today's ledger rows
  let health = { consecutiveFailures: 0, day: K.freshDay(Date.now()) };
  if (existsSync(ledgerFile)) {
    for (const line of readFileSync(ledgerFile, "utf8").split("\n")) {
      if (!line) continue;
      const r = JSON.parse(line);
      if (r.kind === "arb" && K.utcDay(r.t) === health.day.day) health = K.bookArb(health, { token: r.token, spendUsd: r.bookedSpendUsd ?? (r.buyOk === false ? 0 : r.spendUsd), pnlUsd: r.pnlUsd, failedLegs: r.failedLegs }, r.t);
      if (r.kind === "reset") health = { ...health, consecutiveFailures: 0 };
    }
  }

  const alert = async (key, text) => {
    const now = Date.now();
    if (st.alerted[key] && now - st.alerted[key] < 3600_000) return;
    st.alerted[key] = now;
    log(`ALERT ${text}`);
    ledger({ kind: "alert", key, text });
    if (cfg.alert) await cfg.alert(text).catch(() => {});
  };

  let manualKill = false;
  const killed = () => manualKill || process.env.KEEPER_KILL === "1" || existsSync(killFile);

  // ── tokens and routes ──
  const tokens = new Map(); // key home:token -> { home, token, creator, caps, route, routers, decimals, at }
  const addToken = (t) => {
    const k = `${t.home}:${lc(t.token)}`;
    if (!tokens.has(k)) tokens.set(k, { home: Number(t.home), token: getAddress(t.token), creator: t.creator ?? null, caps: { ...caps, ...(t.caps ?? {}) }, targets: t.targets ?? null, route: null, at: 0 });
  };
  for (const t of [...(cfg.tokens ?? []), ...st.tokens]) addToken(t);

  async function discover() {
    if (st.discoverFrom == null) return;
    for (const id of Object.keys(ctxs)) {
      const ctx = ctxs[id];
      if (!ctx.chain.arc && !cfg.discover?.allHomes) continue;
      const head = await ctx.pub.getBlockNumber();
      const from = BigInt(st[`discover_${id}`] ?? st.discoverFrom);
      if (from > head) continue;
      const logs = await IO.routeDeployedLogs(ctx, cfg.hub, from, head);
      for (const l of logs) {
        const token = C.fromBytes32(l.homeToken);
        if (!st.tokens.some((t) => t.home === Number(id) && lc(t.token) === lc(token))) {
          st.tokens.push({ home: Number(id), token });
          addToken({ home: Number(id), token });
          log(`discovered multi-chain token ${token} (home ${id})`);
        }
      }
      st[`discover_${id}`] = (head + 1n).toString();
    }
    save();
  }

  async function creatorOf(t) {
    if (t.creator) return t.creator;
    const arc = ctxs[t.home]?.chain.arc;
    if (!arc) return null;
    const r = await IO.readArc(ctxs[t.home], t.token).catch(() => null);
    if (!r) return null;
    const l = await ctxs[t.home].pub.readContract({ address: r.launcher, abi: [{ type: "function", name: "getLaunch", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "tuple", components: [{ name: "creator", type: "address" }] }] }], functionName: "getLaunch", args: [t.token] }).catch(() => null);
    return l?.creator ?? null;
  }

  async function ensureRoute(t) {
    if (t.route && Date.now() - t.at < 600_000) return t.route;
    const home = ctxs[t.home];
    const creator = await creatorOf(t);
    const found = await IO.routesOf(home, cfg.hub, t.token, creator);
    const valid = found.filter((r) => C.specSalt(r.spec) === r.salt);
    const { route } = C.pickCanonical(valid, t.home, t.token, creator);
    if (!route) { t.route = null; t.at = Date.now(); return null; }
    const routers = { [t.home]: route.routers[t.home] };
    for (const d of route.spec.evm) {
      if (d === t.home || !ctxs[d]) continue;
      const r = await IO.remoteRouter(ctxs[d], cfg.hub, route.salt).catch(() => null);
      if (r) routers[d] = r;
    }
    t.route = { ...route, routers, decimals: route.spec.decimals };
    t.at = Date.now();
    return t.route;
  }

  // ── reads ──
  // Arc's proxy wants a params array; a configured gasPriceWei (forks: the live chain's) wins
  const gasPrice = async (ctx) => (ctx.gasPriceWei != null ? BigInt(ctx.gasPriceWei) : BigInt(await ctx.pub.request({ method: "eth_gasPrice", params: [] })));
  const toPool = (read, ctx, usd, dec) => read.kind === "arcV4"
    ? { tokens: num(read.tokenReserve, dec), quote: num(read.quoteReserve, 6), quoteUsd: 1, buyFee: (read.buyBps ?? 100) / 1e4, sellFee: (read.sellBps ?? 100) / 1e4 }
    : { tokens: num(read.tokenReserve, dec), quote: num(read.quoteReserve, 18), quoteUsd: usd, buyFee: ctx.chain.v2.feeBps / 1e4, sellFee: ctx.chain.v2.feeBps / 1e4 };

  async function snapshot(t) {
    const route = await ensureRoute(t);
    if (!route) return null;
    const dec = route.decimals;
    const chains = {};
    await Promise.all(Object.entries(route.routers).map(async ([id, tokenAddr]) => {
      const ctx = ctxs[id];
      const asset = Number(id) === t.home ? t.token : tokenAddr; // a copy's router IS its ERC-20
      const [read, usd, inv, gp] = await Promise.all([
        IO.readPool(ctx, asset).catch((e) => { log(`read ${ctx.chain.name} pool failed: ${e.shortMessage ?? e.message}`); return null; }),
        IO.nativeUsd(ctxs, Number(id)).catch(() => null),
        IO.inventory(ctx, asset).catch(() => null),
        gasPrice(ctx).catch(() => null),
      ]);
      if (!read || !usd || !inv || gp == null) return;
      const qd = IO.quoteDecimals(ctx.chain);
      const quoteInv = Math.max(0, num(inv.quote, qd) - (ctx.chain.arc ? ctx.chain.gasReserve : ctx.chain.gasReserve));
      chains[id] = { id: Number(id), ctx, asset, read, usd, inv, qd, pool: toPool(read, ctx, usd, dec), tokenInv: num(inv.tokens, dec), quoteInv, gasUsd: num(gp * BigInt(ctx.chain.legGas), 18) * usd * 1.3 };
    }));
    return { route, dec, chains };
  }

  // ── one arb ──
  const gaps = []; // |gap| samples after each tick (the measured band)
  async function arbPair(t, s, remoteId) {
    const h = s.chains[t.home], r = s.chains[remoteId];
    const problem = K.pairProblem({ home: h.pool, remote: r.pool, caps: t.caps });
    const g = A.gap(h.pool, r.pool);
    if (problem) return { chain: remoteId, gap: g, note: problem };
    const homeCheap = A.priceUsd(h.pool) < A.priceUsd(r.pool);
    const [cheap, dear] = homeCheap ? [h, r] : [r, h];
    const spentToday = K.rollDay(health.day, Date.now()).spentUsd[lc(t.token)] ?? 0;
    const cap = K.spendCapUsd({ cheap: cheap.pool, cheapQuoteInv: cheap.quoteInv, dearTokenInv: dear.tokenInv, caps: t.caps, spentTodayUsd: spentToday });
    const gasUsd = h.gasUsd + r.gasUsd;
    const x = A.bestArb(h.pool, r.pool, gasUsd + t.caps.minProfitUsd, cap);
    if (!x) {
      const b = A.band(h.pool, r.pool);
      const inside = g <= b.above && g >= -b.below;
      const best = A.bestArb(h.pool, r.pool, 0, cap);
      return { chain: remoteId, gap: g, note: inside ? "inside the fee band" : cap <= 0 ? "outside the band but no inventory/cap to trade" : `outside the band but the best trade within $${cap.toFixed(2)} grosses $${(best ? best.profitUsd : 0).toFixed(3)}, under gas $${gasUsd.toFixed(3)} + min profit` };
    }
    // exact quotes for the sized trade
    const spendRaw = raw(x.spendUsd / cheap.pool.quoteUsd, cheap.qd);
    const tokensOut = await IO.quoteLeg(cheap.ctx, cheap.read, cheap.asset, "buy", spendRaw);
    const sellRaw = tokensOut < dear.inv.tokens ? tokensOut : dear.inv.tokens;
    const quoteOut = await IO.quoteLeg(dear.ctx, dear.read, dear.asset, "sell", sellRaw);
    const q = { spendUsd: num(spendRaw, cheap.qd) * cheap.pool.quoteUsd, proceedsUsd: num(quoteOut, dear.qd) * dear.pool.quoteUsd, gasUsd };
    const profit = K.quotedProfit(q);
    const plan = { token: t.token, buyOn: cheap.id, sellOn: dear.id, spendUsd: q.spendUsd, proceedsUsd: q.proceedsUsd, gasUsd, profitUsd: profit, gapBefore: g, spendRaw, tokensOut, sellRaw, quoteOut };
    if (profit < t.caps.minProfitUsd) return { chain: remoteId, gap: g, note: `exact quotes leave $${profit.toFixed(3)} (model said $${x.profitUsd.toFixed(3)})` };
    const stop = K.stopReason({ killed: killed(), health, guard });
    if (!live || stop) {
      log(`${live ? "STOPPED" : "DRY"} ${t.token.slice(0, 8)} ${pct(g)} gap: would buy on ${cheap.ctx.chain.name} for $${q.spendUsd.toFixed(2)}, sell on ${dear.ctx.chain.name} for $${q.proceedsUsd.toFixed(2)}, profit $${profit.toFixed(3)}${stop ? ` (${stop})` : ""}`);
      ledger({ kind: "dry", ...plan, stop });
      return { chain: remoteId, gap: g, note: stop ? `stopped: ${stop}` : "dry run", plan };
    }
    // floors: the worst fill both legs accept must still break even, so a sandwich can't turn a thin arb into a loss
    const tokensValueUsd = num(tokensOut, s.dec) * A.priceUsd(cheap.pool);
    const slip = K.safeSlippageBps({ profitUsd: profit, proceedsUsd: q.proceedsUsd, tokensValueUsd, capBps: t.caps.slippageBps });
    if (slip < 1) return { chain: remoteId, gap: g, note: `margin $${profit.toFixed(3)} too thin for safe floors` };
    const [buy, sell] = await Promise.all([
      IO.sendLeg(cheap.ctx, cheap.read, cheap.asset, "buy", spendRaw, K.floorOf(tokensOut, slip)),
      IO.sendLeg(dear.ctx, dear.read, dear.asset, "sell", sellRaw, K.floorOf(quoteOut, slip)),
    ]);
    // value the result at the home pool's price after the trade
    const after = await IO.readPool(h.ctx, h.asset).catch(() => null);
    const homeAfter = after ? toPool(after, h.ctx, h.usd, s.dec) : h.pool;
    const fill = {
      buy: { ok: buy.ok, quoteIn: num(buy.amountIn, cheap.qd), tokensOut: num(buy.amountOut, s.dec), quoteUsd: cheap.pool.quoteUsd, gasUsd: num(buy.gasWei, 18) * cheap.usd },
      sell: { ok: sell.ok, tokensIn: num(sell.amountIn, s.dec), quoteOut: num(sell.amountOut, dear.qd), quoteUsd: dear.pool.quoteUsd, gasUsd: num(sell.gasWei, 18) * dear.usd },
      priceUsd: A.priceUsd(homeAfter),
    };
    const pnl = K.arbPnl(fill);
    const failedLegs = (buy.ok ? 0 : 1) + (sell.ok ? 0 : 1);
    const bookedSpendUsd = buy.ok ? q.spendUsd : 0;
    health = K.bookArb(health, { token: t.token, spendUsd: bookedSpendUsd, pnlUsd: pnl.pnlUsd, failedLegs }, Date.now());
    ledger({ kind: "arb", ...plan, bookedSpendUsd, buyTx: buy.hash, sellTx: sell.hash, buyOk: buy.ok, sellOk: sell.ok, buyErr: buy.error, sellErr: sell.error, tokensBought: buy.amountOut, quoteReceived: sell.amountOut, pnlUsd: pnl.pnlUsd, tokenDelta: pnl.tokenDelta, legGasUsd: pnl.gasUsd, failedLegs });
    log(`ARB ${t.token.slice(0, 8)} ${pct(g)}: buy ${cheap.ctx.chain.name} ${buy.ok ? "ok" : `FAILED (${buy.error})`} ${buy.hash ?? ""}, sell ${dear.ctx.chain.name} ${sell.ok ? "ok" : `FAILED (${sell.error})`} ${sell.hash ?? ""}, P&L $${pnl.pnlUsd.toFixed(3)}`);
    if (failedLegs) await alert(`leg-${t.token}`, `${t.token}: ${failedLegs} arb leg(s) failed; inventory is now uneven until the next rebalance`);
    return { chain: remoteId, gap: g, note: "traded", plan, pnlUsd: pnl.pnlUsd };
  }

  // ── rebalancing ──
  async function rebalance(t, s) {
    // settle moves in flight first
    for (const m of st.moves.filter((m) => m.token === t.token && !m.done)) {
      if (!m.messageId && m.hash) { // broadcast, receipt lost: ask the chain
        const o = await IO.txOutcome(ctxs[m.from], m.hash);
        if (o && !o.ok) { m.done = -1; ledger({ kind: "moveFailed", ...m }); await alert(`moveFailed-${m.hash}`, `${t.token}: route move ${m.hash} reverted`); continue; }
        if (o?.messageId) m.messageId = o.messageId;
      }
      if (m.messageId && (await IO.deliveredOn(ctxs[m.to], m.messageId).catch(() => false))) { m.done = Date.now(); log(`move delivered: ${m.amount} ${t.token.slice(0, 8)} ${m.from}->${m.to} in ${((m.done - m.t) / 1000).toFixed(0)} s`); ledger({ kind: "moveDone", ...m }); continue; }
      const age = Date.now() - m.t;
      if (age > 3600_000) await alert(`moveLate-${m.hash}`, `${t.token}: route move ${m.from}->${m.to} (${m.hash}) not delivered after ${(age / 3600_000).toFixed(1)} h: check explorer.hyperlane.xyz`);
      if (age > 6 * 3600_000) { m.done = -1; m.expired = Date.now(); ledger({ kind: "moveExpired", ...m }); } // stop blocking rebalancing; a late delivery only adds inventory
    }
    save();
    const inFlight = new Set(st.moves.filter((m) => m.token === t.token && !m.done).flatMap((m) => [m.from, m.to]));
    const inv = Object.values(s.chains).map((c) => ({ chainId: c.id, tokens: c.tokenInv, quote: c.quoteInv, quoteUsd: c.pool.quoteUsd }));
    // targets from the pools that can be traded; an empty or drained pool must not zero every chain's target
    const usable = Object.values(s.chains).filter((c) => K.depthUsd(c.pool) >= t.caps.minDepthUsd && Number.isFinite(A.priceUsd(c.pool)) && A.priceUsd(c.pool) > 0);
    for (const c of Object.values(s.chains)) if (!usable.includes(c)) await alert(`thinPool-${t.token}-${c.id}`, `${t.token}: the ${c.ctx.chain.name} pool is empty or under $${t.caps.minDepthUsd} a side: not traded, left out of inventory targets`);
    const targets = t.targets ?? K.inventoryTargets(Object.fromEntries(usable.map((c) => [c.id, c.pool])), cfg.perSide ?? 0.5);
    const stop = !live ? null : K.stopReason({ killed: killed(), health, guard });
    for (const a of K.planRebalance(inv, targets, cfg.low ?? 0.35, inFlight)) {
      if (a.kind === "moveTokens") {
        const from = s.chains[a.from];
        const amount = raw(a.tokens, s.dec);
        if (!live || stop) { log(`${live ? `STOPPED (${stop})` : "DRY"} would move ${a.tokens.toFixed(2)} tokens ${a.from}->${a.to} through the route`); continue; }
        try {
          const isHome = a.from === t.home;
          // recorded the moment it is broadcast: a lost receipt must not lead to a second move
          const rec = { token: t.token, from: a.from, to: a.to, messageId: null, hash: null, amount: amount.toString(), t: Date.now() };
          const m = await IO.moveTokens(from.ctx, { router: s.route.routers[a.from], homeToken: isHome ? t.token : undefined, to: a.to, amount, onHash: (h) => { rec.hash = h; st.moves.push(rec); save(); } });
          rec.messageId = m.messageId;
          // no message id = nothing to track delivery by: settled (not in flight) and alerted
          if (!m.messageId) { rec.done = -1; await alert(`moveNoId-${m.hash}`, `${t.token}: route move ${m.hash} emitted no Hyperlane message id; check it by hand`); }
          save();
          ledger({ kind: "move", token: t.token, from: a.from, to: a.to, amount, hash: m.hash, messageId: m.messageId, gasUsd: num(m.gasWei, 18) * from.usd });
          log(`MOVE ${a.tokens.toFixed(2)} tokens ${a.from}->${a.to}: ${m.hash}`);
        } catch (e) { await alert(`move-${t.token}-${a.to}`, `${t.token}: moving tokens ${a.from}->${a.to} failed: ${e.shortMessage ?? e.message}`); }
      } else if (a.kind === "lowTokens") {
        await alert(`lowTokens-${t.token}-${a.chainId}`, `${t.token}: ${ctxs[a.chainId].chain.name} holds ${a.have.toFixed(2)} tokens (target ${a.want.toFixed(2)}) and no chain has a surplus: buy on the cheap chain or fund`);
      } else if (a.kind === "lowQuote") {
        const pending = st.cctp.some((c) => c.stage !== "done" && (c.to === a.chainId || c.from === a.chainId));
        if (pending) continue; // a CCTP refill for this chain is already on its way
        const done = process.env.KEEPER_REBALANCE_QUOTE === "1" && live && !stop ? await quoteRebalance(t, s, a, targets) : false;
        if (!done) await alert(`lowQuote-${t.token}-${a.chainId}`, `${t.token}: ${ctxs[a.chainId].chain.name} quote inventory $${a.haveUsd.toFixed(2)} under target $${a.wantUsd.toFixed(2)}: top up ${ctxs[a.chainId].chain.native}`);
      }
    }
  }

  // USDC through CCTP V2: Arc's USDC refilled from a CCTP remote's surplus gas coin (swapped to USDC there) or the other way.
  async function quoteRebalance(t, s, low, targets) {
    const to = s.chains[low.chainId];
    if (!to.ctx.chain.cctp) return false;
    if (st.cctp.some((c) => c.stage !== "done")) return false; // one CCTP refill at a time (quote inventory is one shared wallet)
    const donor = Object.values(s.chains)
      .filter((c) => c.id !== low.chainId && c.ctx.chain.cctp && (c.ctx.chain.arc || c.ctx.chain.v2) && c.quoteInv * c.pool.quoteUsd > 1.5 * (targets[c.id]?.quoteUsd ?? Infinity))
      .sort((a, b) => b.quoteInv * b.pool.quoteUsd - a.quoteInv * a.pool.quoteUsd)[0];
    if (!donor) return false;
    const usd = Math.min(low.wantUsd - low.haveUsd, donor.quoteInv * donor.pool.quoteUsd - (targets[donor.id]?.quoteUsd ?? 0), cfg.maxRebalanceUsd ?? 500);
    if (!(usd > 1)) return false;
    let usdcRaw;
    if (donor.ctx.chain.arc) usdcRaw = raw(usd, 6);
    else {
      const nativeIn = raw(usd / donor.usd, 18);
      const q = await IO.quoteNativeUsdc(donor.ctx, "toUsdc", nativeIn);
      const sw = await IO.swapNativeUsdc(donor.ctx, "toUsdc", nativeIn, K.floorOf(q, 100));
      if (!sw.ok) return false;
      usdcRaw = sw.amountOut;
    }
    const rec = { token: t.token, from: donor.id, to: to.id, hash: null, amount: usdcRaw.toString(), stage: "burned", swapToNative: !to.ctx.chain.arc, t: Date.now() };
    const b = await IO.cctpBurn(donor.ctx, { amount: usdcRaw, toDomain: to.ctx.chain.cctp.domain, onHash: (h) => { rec.hash = h; st.cctp.push(rec); save(); } });
    ledger({ kind: "cctp", stage: "burned", from: donor.id, to: to.id, amount: usdcRaw, hash: b.hash });
    log(`CCTP ${num(usdcRaw, 6).toFixed(2)} USDC ${donor.ctx.chain.name} -> ${to.ctx.chain.name}: ${b.hash}`);
    return true;
  }

  async function settleCctp() {
    if (!live || K.stopReason({ killed: killed(), health, guard })) return;
    for (const c of st.cctp.filter((c) => c.stage === "burned" || c.stage === "minted")) {
      const src = ctxs[c.from], dst = ctxs[c.to];
      try {
        if (c.stage === "burned") {
          const att = cfg.attest ? await cfg.attest(src, c.hash).catch(() => null) : await IO.irisAttestation(src.chain.cctp.iris, src.chain.cctp.domain, c.hash);
          if (!att) {
            const o = await IO.txOutcome(src, c.hash);
            if (o && !o.ok) { c.stage = "done"; c.failed = true; ledger({ kind: "cctp", stage: "burnReverted", hash: c.hash }); await alert(`cctpRevert-${c.hash}`, `CCTP burn ${c.hash} on ${src.chain.name} reverted; nothing moved`); save(); }
            else if (Date.now() - c.t > 3 * 3600_000) await alert(`cctpLate-${c.hash}`, `CCTP burn ${c.hash} has no attestation after 3 h`);
            continue;
          }
          try {
            const r = await IO.cctpReceive(dst, att.message, att.attestation);
            c.mintTx = r.hash;
            log(`CCTP minted on ${dst.chain.name}: ${r.hash}`);
          } catch (e) {
            // only the chain says whether it was minted (by anyone): a nonce error from SENDING is not that
            if (!(await IO.cctpNonceUsed(dst, att.message).catch(() => false))) throw e;
            log(`CCTP message already received on ${dst.chain.name}`);
          }
          c.stage = c.swapToNative ? "minted" : "done";
          ledger({ kind: "cctp", stage: c.stage, from: c.from, to: c.to, amount: c.amount, hash: c.mintTx ?? null });
        }
        if (c.stage === "minted") {
          const q = await IO.quoteNativeUsdc(dst, "toNative", BigInt(c.amount));
          const sw = await IO.swapNativeUsdc(dst, "toNative", BigInt(c.amount), K.floorOf(q, 100));
          if (sw.ok) { c.stage = "done"; ledger({ kind: "cctp", stage: "done", from: c.from, to: c.to, amount: c.amount, hash: sw.hash }); }
          else {
            c.swapTries = (c.swapTries ?? 0) + 1;
            if (c.swapTries >= 5) await alert(`cctpSwap-${c.hash}`, `CCTP refill ${c.hash}: ${c.amount} USDC minted on ${dst.chain.name} but swapping it to ${dst.chain.native} failed ${c.swapTries} times (${sw.error})`);
          }
        }
      } catch (e) {
        c.tries = (c.tries ?? 0) + 1;
        log(`CCTP settle on ${dst.chain.name} failed: ${e.shortMessage ?? e.message}`);
        if (c.tries >= 5) await alert(`cctp-${c.hash}`, `CCTP refill ${c.hash} to ${dst.chain.name} keeps failing: ${e.shortMessage ?? e.message}`);
      }
      save();
    }
  }

  // ── the tick ──
  let last = { at: 0, tokens: {}, stop: null, live };
  async function tick() {
    health = { ...health, day: K.rollDay(health.day, Date.now()) };
    await discover().catch((e) => log(`discovery failed: ${e.shortMessage ?? e.message}`));
    const stop = K.stopReason({ killed: killed(), health, guard });
    if (stop && stop !== last.stop) await alert(`stop-${stop}`, `keeper stopped: ${stop}`);
    const out = {};
    for (const t of tokens.values()) {
      try {
        let s = await snapshot(t);
        if (!s) { out[t.token] = { note: "no canonical route on its home hub" }; continue; }
        if (!s.chains[t.home]) { out[t.token] = { note: "home pool unreadable" }; continue; }
        const rows = [];
        for (const id of Object.keys(s.chains).map(Number).filter((d) => d !== t.home)) {
          const res = await arbPair(t, s, id);
          rows.push(res);
          if (res.note === "traded") s = (await snapshot(t)) ?? s; // the home pool moved: read again for the next chain
        }
        for (const id of Object.keys(s.chains).map(Number).filter((d) => d !== t.home)) gaps.push(Math.abs(A.gap(s.chains[t.home].pool, s.chains[id].pool)));
        if (gaps.length > 5000) gaps.splice(0, gaps.length - 5000);
        await rebalance(t, s);
        out[t.token] = {
          homeUsd: A.priceUsd(s.chains[t.home].pool), rows,
          inventory: Object.fromEntries(Object.values(s.chains).map((c) => [c.id, { tokens: c.tokenInv, quote: c.quoteInv, quoteUsd: c.quoteInv * c.pool.quoteUsd }])),
        };
      } catch (e) {
        out[t.token] = { error: e.shortMessage ?? e.message };
        log(`token ${t.token} tick failed: ${e.shortMessage ?? e.message}`);
      }
    }
    await settleCctp().catch((e) => log(`cctp settle failed: ${e.message}`));
    last = { at: Date.now(), tokens: out, stop, live };
    return last;
  }

  function status() {
    const g = [...gaps].sort((a, b) => a - b);
    const band = g.length ? { samples: g.length, mean: g.reduce((s, x) => s + x, 0) / g.length, p95: g[Math.floor(g.length * 0.95)], max: g[g.length - 1] } : null;
    return { keeper: me, live, killed: killed(), stop: K.stopReason({ killed: killed(), health, guard }), health, band, last, movesInFlight: st.moves.filter((m) => !m.done).length, cctpInFlight: st.cctp.filter((c) => c.stage !== "done").length };
  }

  return { tick, status, ctxs, me, tokens, kill: () => { manualKill = true; writeFileSync(killFile, String(Date.now())); }, resume: () => { manualKill = false; rmSync(killFile, { force: true }); health = { ...health, consecutiveFailures: 0 }; ledger({ kind: "reset" }); } };
}

// ───────────────────────────── the process ─────────────────────────────
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cfg = JSON.parse(readFileSync(process.env.KEEPER_CONFIG || path.join(here, "keeper.mainnet.json"), "utf8"));
  const keyText = process.env.KEEPER_KEY || (process.env.KEEPER_KEY_FILE ? readFileSync(process.env.KEEPER_KEY_FILE, "utf8") : "");
  const key = keyText.match(/0x[0-9a-fA-F]{64}/)?.[0];
  if (!key) throw new Error("KEEPER_KEY (or KEEPER_KEY_FILE) is required: the keeper's own hot key");
  const hook = process.env.KEEPER_ALERT_URL;
  const keeper = await createKeeper({
    ...cfg, key, live: process.env.KEEPER_LIVE === "1", stateDir: process.env.KEEPER_STATE_DIR || path.resolve(".keeper"),
    alert: hook ? (text) => fetch(hook, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) }) : undefined,
  });
  console.log(`UniPad price-alignment keeper ${keeper.me} on ${Object.keys(keeper.ctxs).join(",")}: ${process.env.KEEPER_LIVE === "1" ? "LIVE" : "dry run"}, ${keeper.tokens.size} token(s) configured`);
  const port = Number(process.env.PORT ?? 8080);
  if (port) {
    const admin = process.env.KEEPER_ADMIN_TOKEN;
    createServer((req, res) => {
      const json = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body, (k, v) => (typeof v === "bigint" ? v.toString() : v))); };
      if (req.method === "POST" && (req.url === "/kill" || req.url === "/resume")) {
        if (!admin || req.headers["x-keeper-token"] !== admin) return json(403, { error: "forbidden" });
        req.url === "/kill" ? keeper.kill() : keeper.resume();
        return json(200, keeper.status());
      }
      if (req.url === "/health" || req.url === "/") return json(200, keeper.status());
      json(404, { error: "not found" });
    }).listen(port);
  }
  const every = Number(process.env.KEEPER_TICK_S || 15) * 1000;
  for (;;) {
    await keeper.tick().catch((e) => console.log("tick failed:", e.shortMessage || e.message));
    if (process.argv.includes("--once")) break;
    await new Promise((r) => setTimeout(r, every));
  }
}
