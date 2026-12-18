// Pair-coverage check for the unified bridge (/bridge). For EVERY ordered (source, destination)
// pair of chains the picker offers, with each chain's main token, it asks the engine the card
// would pick (lib/bridge/route.ts pickRoute) for a REAL quote through the app's own endpoints -
// /api/bridge (LI.FI), /api/relay (Relay), /api/cctp fees (Circle) - and records which pairs route,
// which fail, and why. A pair whose chosen engine fails is re-tried on LI.FI (when both sides are
// EVM) to show whether the router's LI.FI fallback carries it. Quotes only: nothing is signed or sent.
//
//   node --experimental-strip-types scripts/bridge-pair-matrix.mjs [baseUrl] [outDir] [--only=56,5042]
//
// baseUrl: a running dev server (default http://127.0.0.1:3183). Output: <outDir>/bridge-matrix.json
// and bridge-matrix.md. Paced at ~80 LI.FI calls a minute; a full run of ~4,400 pairs takes about an hour.
//
// --lifi=connections: without LIFI_API_KEY, LI.FI allows only 75 QUOTES per IP per 2 hours (code
// 1005 "retry in 2 hours"), far short of a full matrix. This mode asks LI.FI's /connections
// endpoint (100/min, no quote budget) whether it connects the exact token pair instead, and
// quotes Relay and Circle for real as usual. Use the default quote mode where a key is set.
import { register } from "node:module";
import { writeFileSync, mkdirSync, existsSync, readFileSync } from "node:fs";
import path from "node:path";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const { PICKER_CHAINS, pickRoute, toRouteSide, findBridgeToken, lifiSide, ARC_ID, RELAY_SOLANA } = await import("../lib/bridge/route.ts");
const { CCTP_SOURCE_CHAINS } = await import("../lib/generated/cctpChains.ts");
const { findOrigin, RELAY_ORIGINS } = await import("../lib/relayBuy.ts");

const args = process.argv.slice(2).filter((a) => !a.startsWith("--"));
const BASE = (args[0] || "http://127.0.0.1:3183").replace(/\/$/, "");
const OUT = args[1] || path.resolve("scripts/.bridge-matrix");
const LIFI_MODE = (process.argv.find((a) => a.startsWith("--lifi=")) || "--lifi=quote").slice(7);
const ONLY = (process.argv.find((a) => a.startsWith("--only=")) || "").slice(7).split(",").filter(Boolean).map(Number);
const EVM_USER = "0xa6274c9b22C127143B201294EDdc51C344444444"; // quotes only - LI.FI/Relay price regardless of balance
const SOL_USER = "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM";
const USD_SIZE = 50; // each quote moves ~$50
const ARC_DOMAIN = 26;
const NATIVE = "0x0000000000000000000000000000000000000000";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** A pacer: at most `perMin` starts a minute. */
function pacer(perMin) {
  let next = 0;
  return async () => { const now = Date.now(); const at = Math.max(now, next); next = at + 60_000 / perMin; if (at > now) await sleep(at - now); };
}
const lifiPace = pacer(80);
const relayPace = pacer(80);

async function getJson(url, init) {
  for (let i = 0; ; i++) {
    const t0 = Date.now();
    let r, j;
    try { r = await fetch(url, { ...init, signal: AbortSignal.timeout(60_000) }); j = await r.json().catch(() => ({})); }
    catch (e) { if (i < 2) { await sleep(2000); continue; } return { ok: false, status: 0, j: { error: `no answer (${e?.name ?? e})` }, ms: Date.now() - t0 }; }
    if ((r.status === 429 || r.status === 503) && i < 4) { await sleep(5000 * (i + 1)); continue; }
    return { ok: r.ok, status: r.status, j, ms: Date.now() - t0 };
  }
}

// ── each chain's main token (what a user lands on): USDC, else USDT, else the native coin ──
const tokenListCache = new Map();
async function lifiTokens(chainId, q = "") {
  const k = `${chainId}:${q}`;
  if (!tokenListCache.has(k)) {
    await lifiPace();
    const r = await getJson(`${BASE}/api/bridge?action=tokens&chain=${chainId}${q ? `&q=${encodeURIComponent(q)}` : ""}`);
    tokenListCache.set(k, r.ok ? r.j.tokens ?? [] : []);
  }
  return tokenListCache.get(k);
}
async function mainToken(c) {
  const curated = findBridgeToken(c.chainId, "USDC") ?? c.tokens[0];
  if (curated) {
    let price = /^(USDC|USDT|DAI)$/i.test(curated.symbol) ? 1 : null;
    if (price == null && c.chainId !== RELAY_SOLANA) {
      const hit = (await lifiTokens(c.chainId, curated.symbol)).find((t) => t.address.toLowerCase() === curated.currency.toLowerCase() || t.symbol === curated.symbol);
      price = hit?.priceUSD ? Number(hit.priceUSD) : null;
    }
    return { ...curated, price };
  }
  for (const sym of ["USDC", "USDT"]) {
    const hit = (await lifiTokens(c.chainId, sym)).find((t) => t.symbol.toUpperCase() === sym);
    if (hit) return { chainId: c.chainId, chainName: c.name, vm: "evm", symbol: hit.symbol, currency: hit.address, decimals: hit.decimals, isArc: false, custom: true, price: 1 };
  }
  const all = await lifiTokens(c.chainId);
  const nat = all.find((t) => t.address === NATIVE) ?? all[0];
  if (!nat) return null;
  return { chainId: c.chainId, chainName: c.name, vm: "evm", symbol: nat.symbol, currency: nat.address, decimals: nat.decimals, isArc: false, custom: true, price: nat.priceUSD ? Number(nat.priceUSD) : null };
}
/** The sweep set for a chain: its curated tokens, plus USDC / USDT / the native coin from LI.FI. */
async function tokensOf(c) {
  const out = c.tokens.map((t) => ({ ...t, price: /^(USDC|USDT|DAI)$/i.test(t.symbol) ? 1 : null }));
  if (c.chainId === RELAY_SOLANA || c.isArc) return out;
  const have = (a) => out.some((t) => t.currency.toLowerCase() === a.toLowerCase() || (a === NATIVE && t.currency === NATIVE));
  for (const sym of ["USDC", "USDT", ""]) {
    const list = await lifiTokens(c.chainId, sym);
    const hit = sym ? list.find((t) => t.symbol.toUpperCase() === sym) : list.find((t) => t.address === NATIVE);
    if (hit && !have(hit.address)) out.push({ chainId: c.chainId, chainName: c.name, vm: "evm", symbol: hit.symbol, currency: hit.address, decimals: hit.decimals, isArc: false, custom: true, price: hit.priceUSD ? Number(hit.priceUSD) : null });
  }
  for (const t of out) if (t.price == null) {
    const hit = (await lifiTokens(c.chainId, t.symbol)).find((x) => x.address.toLowerCase() === t.currency.toLowerCase());
    t.price = hit?.priceUSD ? Number(hit.priceUSD) : null;
  }
  return out;
}
function amountOf(t) {
  const units = t.price && t.price > 0 ? USD_SIZE / t.price : USD_SIZE;
  const fixed = units.toFixed(Math.min(t.decimals, 8));
  const [i, f = ""] = fixed.split(".");
  return BigInt(i + f.padEnd(t.decimals, "0").slice(0, t.decimals)).toString();
}

// ── the three engines, through the app's own endpoints ──
async function quoteLifi(fromCat, toCat) {
  const from = lifiSide(fromCat), to = lifiSide(toCat); // exactly what the card hands AssetBridge
  await lifiPace();
  if (LIFI_MODE === "connections") {
    const lifiChain = (id) => (id === RELAY_SOLANA ? 1151111081099710 : id); // LI.FI's own Solana id
    const cq = new URLSearchParams({ fromChain: String(lifiChain(from.chainId)), toChain: String(lifiChain(to.chainId)), fromToken: from.currency, toToken: to.currency });
    const r = await getJson(`https://li.quest/v1/connections?${cq}`);
    const hit = r.ok && (r.j.connections ?? []).some((c) => (c.toTokens ?? []).some((t) => t.address.toLowerCase() === to.currency.toLowerCase()));
    return hit ? { ok: true, ms: r.ms, tool: "LI.FI (connection)" } : { ok: false, ms: r.ms, error: r.ok ? "LI.FI: no connection for this token pair" : r.j?.message || `HTTP ${r.status}` };
  }
  const toSol = to.chainId === RELAY_SOLANA;
  const qs = new URLSearchParams({ action: "quote", fromChain: String(from.chainId), toChain: String(toSol ? 1151111081099710 : to.chainId), fromToken: from.currency, toToken: to.currency, fromAmount: amountOf(from), fromAddress: EVM_USER, toAddress: toSol ? SOL_USER : EVM_USER });
  const r = await getJson(`${BASE}/api/bridge?${qs}`);
  return r.ok ? { ok: true, ms: r.ms, tool: r.j.toolName || r.j.tool, out: r.j.toAmount } : { ok: false, ms: r.ms, error: r.j?.error || `HTTP ${r.status}` };
}
const relayOrigin = (t) => findOrigin(t.chainId, t.currency) ?? RELAY_ORIGINS.find((o) => o.chainId === t.chainId && o.symbol.toUpperCase() === t.symbol.toUpperCase());
async function quoteRelay(from, to) {
  await relayPace();
  const o = relayOrigin(from), d = relayOrigin(to);
  const body = { op: "transfer", origin: { chainId: o.chainId, currency: o.currency }, dest: { chainId: d.chainId, currency: d.currency },
    user: o.vm === "svm" ? SOL_USER : EVM_USER, recipient: d.vm === "svm" ? SOL_USER : EVM_USER, amount: amountOf(from) };
  const r = await getJson(`${BASE}/api/relay`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.ok ? { ok: true, ms: r.ms, tool: "Relay", out: r.j?.quote?.out?.amount } : { ok: false, ms: r.ms, error: r.j?.error || `HTTP ${r.status}` };
}
const domainOf = (id) => (id === ARC_ID ? ARC_DOMAIN : CCTP_SOURCE_CHAINS.find((c) => c.id === id)?.domain);
async function quoteCctp(from, to) {
  const r = await getJson(`${BASE}/api/cctp?action=fees&src=${domainOf(from.chainId)}&dst=${domainOf(to.chainId)}`);
  return r.ok && Array.isArray(r.j.rows) && r.j.rows.length ? { ok: true, ms: r.ms, tool: "Circle CCTP" } : { ok: false, ms: r.ms, error: r.j?.error || `HTTP ${r.status}` };
}

// ── run ──
const chains = PICKER_CHAINS.filter((c) => !ONLY.length || ONLY.includes(c.chainId));
console.log(`${chains.length} chains -> ${chains.length * (chains.length - 1)} ordered pairs, base ${BASE}`);
const mains = new Map();
await Promise.all(chains.map(async (c) => { mains.set(c.chainId, await mainToken(c)); }));
for (const c of chains) if (!mains.get(c.chainId)) console.log(`  no token found on ${c.name} (${c.chainId})`);

mkdirSync(OUT, { recursive: true });
const jsonPath = path.join(OUT, "bridge-matrix.json");
// Resume: keep finished rows of a previous run against the same base.
const prev = existsSync(jsonPath) ? JSON.parse(readFileSync(jsonPath, "utf8")) : null;
const done = new Map((prev?.base === BASE ? prev.rows : []).map((r) => [`${r.from}:${r.fromSym}>${r.to}:${r.toSym}`, r]));

const pairs = [];
for (const a of chains) for (const b of chains) if (a.chainId !== b.chainId) pairs.push([a, b]);
// Token sweep: every chain's USDC / USDT / native / curated tokens to and from Arc USDC (the main
// use of the page), beyond the one main token the chain-pair matrix uses.
const arc = chains.find((c) => c.isArc);
if (arc) {
  const arcUsdc = mains.get(arc.chainId);
  for (const c of chains) {
    if (c.isArc) continue;
    for (const t of await tokensOf(c)) {
      if (t.currency.toLowerCase() === mains.get(c.chainId)?.currency.toLowerCase()) continue; // already in the matrix
      pairs.push([c, arc, t, arcUsdc], [arc, c, arcUsdc, t]);
    }
  }
}
const rows = [];
let n = 0;
const save = () => writeFileSync(jsonPath, JSON.stringify({ base: BASE, at: new Date().toISOString(), rows }, null, 1));

async function runPair([a, b, fromTok, toTok]) {
  const from = fromTok ?? mains.get(a.chainId), to = toTok ?? mains.get(b.chainId);
  const k = `${a.chainId}:${from?.symbol}>${b.chainId}:${to?.symbol}`;
  if (done.has(k)) { rows.push(done.get(k)); return; }
  const row = { from: a.chainId, to: b.chainId, fromName: a.name, toName: b.name, fromSym: from?.symbol, toSym: to?.symbol };
  if (!from || !to) { Object.assign(row, { engine: null, ok: false, error: "no token on one side" }); rows.push(row); return; }
  const r = pickRoute(toRouteSide(from), toRouteSide(to));
  row.engine = r.engine;
  if (!r.engine) { Object.assign(row, { ok: false, error: `router: ${r.reason}` }); }
  else {
    const q = r.engine === "lifi" ? await quoteLifi(from, to) : r.engine === "relay" ? await quoteRelay(from, to) : await quoteCctp(from, to);
    Object.assign(row, q);
  }
  // Would LI.FI carry what the chosen engine (or the router) couldn't?
  if (!row.ok && from.vm === "evm" && r.engine !== "lifi") {
    const fb = await quoteLifi(from, to);
    row.lifiFallback = fb.ok ? fb.tool : `fail: ${fb.error}`;
  }
  rows.push(row);
  if (++n % 25 === 0) { save(); console.log(`  ${n} quoted, ${rows.filter((x) => x.ok).length}/${rows.length} route`); }
}

// LI.FI-bound pairs and Relay/CCTP pairs pace separately, so run a small pool.
const queue = [...pairs];
await Promise.all(Array.from({ length: 6 }, async () => { while (queue.length) await runPair(queue.shift()); }));
save();

// ── report ──
const ok = rows.filter((r) => r.ok);
const bad = rows.filter((r) => !r.ok);
const byEngine = {};
for (const r of rows) { const e = r.engine ?? "none"; byEngine[e] ??= { ok: 0, fail: 0 }; byEngine[e][r.ok ? "ok" : "fail"]++; }
const reasons = {};
for (const r of bad) { const k = String(r.error).replace(/0x[0-9a-fA-F]{6,}/g, "0x…").replace(/\d{6,}/g, "N").slice(0, 120); reasons[k] = (reasons[k] ?? 0) + 1; }
const perChain = new Map();
for (const r of rows) for (const [id, name, dir] of [[r.from, r.fromName, "out"], [r.to, r.toName, "in"]]) {
  const c = perChain.get(id) ?? { name, outOk: 0, outN: 0, inOk: 0, inN: 0 }; c[`${dir}N`]++; if (r.ok) c[`${dir}Ok`]++; perChain.set(id, c);
}
const md = [
  `# Bridge pair coverage (${new Date().toISOString()})`, "",
  `Base: ${BASE}. ${chains.length} chains, ${rows.length} ordered pairs, ~$${USD_SIZE} each, quotes only. LI.FI checked by ${LIFI_MODE === "connections" ? "/connections (no quote)" : "live quote"}; Relay and Circle by live quote.`, "",
  `**${ok.length}/${rows.length} pairs route** (${((ok.length / rows.length) * 100).toFixed(1)}%).`, "",
  "## By engine", "", "| engine | route | fail |", "|---|---|---|",
  ...Object.entries(byEngine).map(([e, v]) => `| ${e} | ${v.ok} | ${v.fail} |`), "",
  "## Failure reasons", "", "| count | reason |", "|---|---|",
  ...Object.entries(reasons).sort((a, b) => b[1] - a[1]).map(([k, v]) => `| ${v} | ${k.replace(/\|/g, "/")} |`), "",
  "## Per chain (routes out / in)", "", "| chain | id | token | out | in |", "|---|---|---|---|---|",
  ...[...perChain.entries()].map(([id, c]) => `| ${c.name} | ${id} | ${mains.get(id)?.symbol ?? "-"} | ${c.outOk}/${c.outN} | ${c.inOk}/${c.inN} |`), "",
  "## Failing pairs", "", "| from | to | engine | error | LI.FI fallback |", "|---|---|---|---|---|",
  ...bad.map((r) => `| ${r.fromName} ${r.fromSym ?? ""} | ${r.toName} ${r.toSym ?? ""} | ${r.engine ?? "-"} | ${String(r.error).replace(/\|/g, "/").slice(0, 100)} | ${r.lifiFallback ?? ""} |`),
].join("\n");
writeFileSync(path.join(OUT, "bridge-matrix.md"), md);
console.log(`${ok.length}/${rows.length} pairs route. Report: ${path.join(OUT, "bridge-matrix.md")}`);
