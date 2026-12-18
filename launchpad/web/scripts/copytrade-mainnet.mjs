// Mainnet proof for the pump.fun copier (lib/copytrade): no key, no funds, nothing sent.
//
//   node --experimental-strip-types scripts/copytrade-mainnet.mjs [--rpc URL] [--out file.json]
//
// 1. Pulls recent successful transactions of the pump bonding curve and of PumpSwap, decodes every
//    trade event out of their LOGS (what logsSubscribe delivers) and checks it against the chain's
//    own record: the trader's SOL balance change, and the token balance change of their account.
// 2. For trades it decoded, builds OUR copy (lib/copytrade/pumpTx.ts) for a wallet that holds the
//    funds - the trader themself, and a wallet that has never traded pump (to exercise the
//    volume-accumulator init) - and simulates it on mainnet with sigVerify off. A copy that would
//    fail on chain fails here, with the program's logs.
// --out writes the decoded log fixtures scripts/copytrade.test.mjs replays offline.
import { register } from "node:module";
import fs from "node:fs";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { decodeLogs, PUMP_PROGRAM, PUMP_AMM_PROGRAM, WSOL_MINT } = await import("../lib/copytrade/pumpEvents.ts");
const tx = await import("../lib/copytrade/pumpTx.ts");
const sz = await import("../lib/copytrade/sizing.ts");
const { getBase64EncodedWireTransaction } = await import("@solana/kit");

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const RPC = arg("--rpc", process.env.SOLANA_RPC_URL || "https://solana-rpc.publicnode.com");
const OUT = arg("--out", null);
// Exchange hot wallets: plenty of SOL, (almost certainly) no pump volume accumulator.
const FRESH = ["5tzFkiKscXHK5ZXCGbXZxdw7gTjjD1mBwuoFbhUvuAi9", "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S", "AC5RDfQFmDS1deWZos921JfqscXdByf8BKHs5ACWjtW2"];

async function rpc(method, params) {
  for (let i = 0; i < 4; i++) {
    const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    const j = await r.json().catch(() => null);
    if (j?.error?.code === 429 || r.status === 429) { await new Promise((s) => setTimeout(s, 800 * (i + 1))); continue; }
    if (j?.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
    return j?.result;
  }
  throw new Error(`${method}: rate limited`);
}
const acct = async (a) => { const v = (await rpc("getAccountInfo", [a, { encoding: "base64" }]))?.value; return v ? { owner: v.owner, lamports: BigInt(v.lamports), data: Buffer.from(v.data[0], "base64") } : null; };

async function recent(program, n) {
  const sigs = (await rpc("getSignaturesForAddress", [program, { limit: 200 }])).filter((s) => !s.err).slice(0, n);
  const out = [];
  for (const s of sigs) {
    const t = await rpc("getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 1, commitment: "confirmed" }]).catch(() => null);
    if (t?.meta && !t.meta.err) out.push({ sig: s.signature, t });
  }
  return out;
}

// ── 1. decode against the chain's own balances ───────────────────────────────────────────────
const fixtures = [];
let checked = 0, agreeTok = 0, agreeSol = 0, solChecked = 0;
const samples = { curve: { buy: [], sell: [] }, amm: { buy: [], sell: [] } };
for (const program of [PUMP_PROGRAM, PUMP_AMM_PROGRAM]) {
  for (const { sig, t } of await recent(program, 40)) {
    const trades = decodeLogs(t.meta.logMessages);
    if (!trades.length) continue;
    const m = t.transaction.message;
    const keys = [...m.accountKeys, ...(t.meta.loadedAddresses?.writable ?? []), ...(t.meta.loadedAddresses?.readonly ?? [])];
    fixtures.push({ sig, logs: t.meta.logMessages, trades: trades.map((x) => ({ ...x, solAmount: String(x.solAmount), tokenAmount: String(x.tokenAmount), reservesAfter: { quote: String(x.reservesAfter.quote), base: String(x.reservesAfter.base) }, userBaseBefore: x.userBaseBefore === null ? null : String(x.userBaseBefore) })) });
    // Only single-trade transactions can be compared to whole-transaction balance changes.
    if (trades.length !== 1) continue;
    const tr = trades[0];
    // The copier only follows SOL-quoted venues (a PumpSwap pool can quote USDC, or hold WSOL as
    // its BASE); only those are compared.
    const solQuoted = tr.venue === "curve" ? tr.quoteMint === WSOL_MINT : tx.parsePool(tr.pool, (await acct(tr.pool)).data)?.quoteMint === WSOL_MINT;
    if (!solQuoted) continue;
    checked++;
    const tok = (bal) => bal.filter((b) => b.owner === tr.user && (!tr.mint || b.mint === tr.mint) && b.mint !== WSOL_MINT).reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n);
    const dTok = tok(t.meta.postTokenBalances ?? []) - tok(t.meta.preTokenBalances ?? []);
    const wantTok = tr.side === "buy" ? tr.tokenAmount : -tr.tokenAmount;
    // A Token-2022 mint with a transfer fee delivers slightly less than the trade moved (< 1%).
    if (dTok === wantTok || (tr.side === "buy" && dTok < wantTok && dTok * 100n >= wantTok * 99n)) agreeTok++;
    else console.log(`  token Δ differs ${sig.slice(0, 10)} ${tr.venue} ${tr.side}: event ${wantTok} chain ${dTok}`);
    const i = keys.indexOf(tr.user);
    if (i === 0) {
      // The trader paid the fee: their SOL change is the trade plus at most rent, tips and fees
      // (0.05 SOL covers every extra a router or bot adds), never less than the trade.
      solChecked++;
      const d = BigInt(t.meta.postBalances[0]) - BigInt(t.meta.preBalances[0]);
      const wsolD = (() => { const w = (bal) => bal.filter((b) => b.owner === tr.user && b.mint === WSOL_MINT).reduce((s, b) => s + BigInt(b.uiTokenAmount.amount), 0n); return w(t.meta.postTokenBalances ?? []) - w(t.meta.preTokenBalances ?? []); })();
      const moved = d + wsolD; // native + wrapped
      // Extras ride on the trade: tips, priority fees, rent of a new token account (paid on a
      // buy, refunded when a sell closes it). 0.01 SOL + 8% covers every one seen.
      const slack = 10_000_000n + tr.solAmount * 8n / 100n;
      const ok = tr.side === "buy" ? -moved >= tr.solAmount - 10n && -moved <= tr.solAmount + slack : moved >= tr.solAmount - slack && moved <= tr.solAmount + slack;
      if (ok) agreeSol++;
      else console.log(`  SOL Δ differs ${sig.slice(0, 10)} ${tr.venue} ${tr.side}: event ${tr.solAmount} chain ${moved}`);
    }
    if (samples[tr.venue][tr.side].length < 8) samples[tr.venue][tr.side].push({ sig, tr, uses2022: t.meta.logMessages.some((l) => l.startsWith("Program TokenzQd")) });
  }
}
console.log(`decoded ${fixtures.length} txs; single-trade txs ${checked}: token amount agrees ${agreeTok}/${checked}, SOL agrees ${agreeSol}/${solChecked}`);
if (OUT) { fs.writeFileSync(OUT, JSON.stringify(fixtures.slice(0, 40), null, 0)); console.log(`fixtures → ${OUT}`); }

// ── 2. simulate our copies ───────────────────────────────────────────────────────────────────
const ammBuybacks = await tx.ammBuybackAtas(tx.parseAmmBuybacks((await acct(tx.AMM_GLOBAL_CONFIG)).data));
const curveBuybacks = tx.parseCurveBuybacks((await acct(tx.PUMP_GLOBAL)).data);
console.log(`buyback wallets: curve ${curveBuybacks.length} (matches SDK list: ${curveBuybacks[0] === tx.CURVE_BUYBACK_WALLETS[0]}), amm ${ammBuybacks.length}`);
const bh = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value;
const blockhash = { blockhash: bh.blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) };
const FEE_TO = "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe";

async function venueFor(tr) {
  if (tr.venue === "curve") {
    const mint = await acct(tr.mint);
    return { kind: "curve", mint: tr.mint, tokenProgram: tx.tokenProgramOf(mint.owner) };
  }
  const p = tx.parsePool(tr.pool, (await acct(tr.pool)).data);
  if (!p || p.quoteMint !== WSOL_MINT) return null;
  const mint = await acct(p.baseMint);
  return { kind: "amm", pool: p.pool, mint: p.baseMint, tokenProgram: tx.tokenProgramOf(mint.owner), poolBase: p.poolBase, poolQuote: p.poolQuote };
}
// The venue's reserves NOW (the sampled event is minutes old; a live copy uses the event's own).
async function reservesNow(v) {
  if (v.kind === "curve") { const c = tx.parseCurve((await acct(await tx.bondingCurvePda(v.mint))).data); return { reserves: { quote: c.virtualQuote, base: c.virtualToken }, complete: c.complete }; }
  const p = tx.parsePool(v.pool, (await acct(v.pool)).data);
  const [b, q] = await Promise.all([acct(v.poolBase), acct(v.poolQuote)]);
  return { reserves: { quote: q.data.readBigUInt64LE(64) + p.virtualQuote, base: b.data.readBigUInt64LE(64) }, complete: false };
}
async function balanceOf(owner, mint, tp) {
  const a = await acct(await tx.ata(owner, mint, tp));
  return a ? a.data.readBigUInt64LE(64) : 0n;
}
let simOk = 0, simRun = 0;
async function simulate(label, leg, venueKind) {
  const uvaProg = venueKind === "curve" ? PUMP_PROGRAM : PUMP_AMM_PROGRAM;
  leg.initVolume = !(await acct(await tx.userVolumePda(uvaProg, leg.user)));
  const t = await tx.buildCopyTx({
    leg, blockhash, computeUnits: tx.unitsFor(leg), priorityLamports: 10_000n,
    tip: { to: tx.SENDER_TIP_ACCOUNTS[0], lamports: 1_000_000n }, appFee: { to: FEE_TO, lamports: leg.side === "buy" ? leg.amountIn / 333n : 1000n },
  });
  const wire = getBase64EncodedWireTransaction(t);
  const r = await rpc("simulateTransaction", [wire, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }]);
  simRun++;
  const ok = r.value.err === null;
  if (ok) simOk++;
  console.log(`  ${ok ? "OK  " : "FAIL"} ${label}  units ${r.value.unitsConsumed}  ${Buffer.from(wire, "base64").length}B${leg.initVolume ? "  (+init volume acct)" : ""}`);
  if (!ok) console.log("       ", JSON.stringify(r.value.err), "\n       ", (r.value.logs ?? []).slice(-6).join("\n        "));
  return ok;
}
for (const venue of ["curve", "amm"]) {
  for (const s of samples[venue].buy.slice(0, 1)) {
    const tr = s.tr;
    const v = await venueFor(tr);
    if (!v) { console.log(`  skip ${venue} buy ${s.sig.slice(0, 10)}: not a WSOL pool`); continue; }
    const size = 10_000_000n; // 0.01 SOL
    const now = await reservesNow(v);
    if (now.complete) { console.log(`  skip ${venue} buy ${s.sig.slice(0, 10)}: curve completed since`); continue; }
    const a = sz.buyAmounts(size, now.reserves, tr.feeBps, 1000, 30);
    for (const user of [tr.user, FRESH[0]]) {
      const bal = (await acct(user))?.lamports ?? 0n;
      if (bal < size + 20_000_000n) { console.log(`  skip ${venue} buy as ${user.slice(0, 6)}: only ${bal} lamports`); continue; }
      const buyback = venue === "curve" ? curveBuybacks[0] : ammBuybacks[0];
      await simulate(`${venue} BUY  0.01 SOL of ${v.mint.slice(0, 6)}… as ${user === tr.user ? "the trader" : "a fresh wallet"} (min ${a.minOut})`, { user, venue: v, side: "buy", amountIn: a.amountIn, minOut: a.minOut, buyback }, venue);
    }
  }
  // Sells: a wallet that still holds the token sells half of it.
  for (const s of [...samples[venue].buy, ...samples[venue].sell]) {
    const tr = s.tr;
    const v = await venueFor(tr);
    if (!v) continue;
    const held = await balanceOf(tr.user, v.mint, v.tokenProgram);
    // A plain trader's bag (not a vault or the creator's supply).
    if (held <= 1000n || held > 20_000_000_000_000n) continue;
    const now = await reservesNow(v);
    if (now.complete) continue;
    const tokens = held / 2n;
    const a = sz.sellAmounts(tokens, now.reserves, tr.feeBps, 1000, 30);
    const buyback = venue === "curve" ? curveBuybacks[0] : ammBuybacks[0];
    await simulate(`${venue} SELL half of ${held} ${v.mint.slice(0, 6)}… (min ${a.minOut} lamports)`, { user: tr.user, venue: v, side: "sell", amountIn: tokens, minOut: a.minOut, buyback }, venue);
    await simulate(`${venue} SELL ALL of ${held} ${v.mint.slice(0, 6)}… + close account`, { user: tr.user, venue: v, side: "sell", amountIn: held, minOut: 1n, closeBase: true, buyback }, venue);
    break;
  }
}
console.log(`simulations: ${simOk}/${simRun} succeeded`);
process.exit(simOk === simRun && agreeTok === checked ? 0 : 1);
