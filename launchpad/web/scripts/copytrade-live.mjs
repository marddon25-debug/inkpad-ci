// LIVE hot-path proof for the pump.fun copier, on mainnet's real stream (nothing is sent).
//
//   node --experimental-strip-types scripts/copytrade-live.mjs [--ws wss://…] [--rpc https://…] [--n 20]
//
// Subscribes to logs mentioning the pump bonding curve and PumpSwap at `processed` (the same
// logsSubscribe the tab uses, here on the whole program instead of one wallet), and for each trade:
// decode → size (fixed 0.01 SOL) → build the copy → sign it with a throwaway key, timing each
// step from the websocket message. Then simulates a few of the copies on mainnet as the trader
// themself (sigVerify off) - what would happen had they been sent.
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ev = await import("../lib/copytrade/pumpEvents.ts");
const tx = await import("../lib/copytrade/pumpTx.ts");
const sz = await import("../lib/copytrade/sizing.ts");
const { generateKeyPair, getAddressFromPublicKey, signTransaction, getBase64EncodedWireTransaction } = await import("@solana/kit");

const arg = (k, d) => { const i = process.argv.indexOf(k); return i > 0 ? process.argv[i + 1] : d; };
const WS = arg("--ws", "wss://api.mainnet-beta.solana.com");
const RPC = arg("--rpc", "https://solana-rpc.publicnode.com");
const N = Number(arg("--n", 20));
const rpc = async (method, params) => { const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }); const j = await r.json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const acct = async (a) => { const v = (await rpc("getAccountInfo", [a, { encoding: "base64", commitment: "processed" }]))?.value; return v ? { owner: v.owner, data: Buffer.from(v.data[0], "base64") } : null; };

const kp = await generateKeyPair();
const me = await getAddressFromPublicKey(kp.publicKey);
let bh = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value;
const blockhash = () => ({ blockhash: bh.blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) });
const bhTimer = setInterval(async () => { try { bh = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value; } catch {} }, 2000);
const ammBuybacks = await tx.ammBuybackAtas(tx.parseAmmBuybacks((await acct(tx.AMM_GLOBAL_CONFIG)).data));
const pools = new Map();
const settings = sz.sanitizeSettings({ wallet: "x", ...sz.DEFAULT_SETTINGS, fixedSol: 0.01, minTargetSol: 0 });

const rows = [];
const toSim = [];
const ws = new WebSocket(WS);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error("websocket failed")); });
for (const p of [ev.PUMP_PROGRAM, ev.PUMP_AMM_PROGRAM]) ws.send(JSON.stringify({ jsonrpc: "2.0", id: p === ev.PUMP_PROGRAM ? 1 : 2, method: "logsSubscribe", params: [{ mentions: [p] }, { commitment: "processed" }] }));
console.log(`streaming ${WS} …`);
const done = new Promise((resolve) => {
  ws.onmessage = async (m) => {
    const t0 = performance.now();
    const j = JSON.parse(m.data);
    const v = j.params?.result?.value;
    if (!v || v.err || !v.logs || rows.length >= N) return;
    const trades = ev.decodeLogs(v.logs);
    const tr = trades.find((t) => t.side === "buy");
    if (!tr || trades.length !== 1) return;
    const tDecoded = performance.now();
    let venue;
    if (tr.venue === "curve") venue = { kind: "curve", mint: tr.mint, tokenProgram: ev.logsUseToken2022(v.logs) ? ev.TOKEN_2022_PROGRAM : tx.TOKEN_PROGRAM };
    else {
      // The engine caches pools after the first trade; a cold read is timed separately.
      let p = pools.get(tr.pool);
      if (!p) { const a = await acct(tr.pool); p = a && tx.parsePool(tr.pool, a.data); pools.set(tr.pool, p); }
      if (!p || p.quoteMint !== ev.WSOL_MINT) return;
      const m2 = await acct(p.baseMint);
      venue = { kind: "amm", pool: p.pool, mint: p.baseMint, tokenProgram: tx.tokenProgramOf(m2.owner), poolBase: p.poolBase, poolQuote: p.poolQuote };
    }
    const tVenue = performance.now();
    const d = sz.decideCopy(settings, { ...tr, mint: venue.mint, quoteMint: tr.quoteMint ?? ev.WSOL_MINT }, { spentToday: 0n, walletLamports: null, heldTokens: 0n, buysOfToken: 0, targetRemaining: null });
    if (d.action !== "buy") return;
    const a = sz.buyAmounts(d.lamports, tr.reservesAfter, tr.feeBps, 1500, 30);
    const leg = { user: me, venue, side: "buy", amountIn: a.amountIn, minOut: a.minOut, initVolume: true, buyback: venue.kind === "curve" ? tx.CURVE_BUYBACK_WALLETS[0] : ammBuybacks[0] };
    const t = await tx.buildCopyTx({ leg, blockhash: blockhash(), computeUnits: tx.unitsFor(leg), priorityLamports: 500_000n, tip: { to: tx.SENDER_TIP_ACCOUNTS[0], lamports: 1_000_000n }, appFee: { to: "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe", lamports: a.appFee } });
    const signed = await signTransaction([kp], t);
    getBase64EncodedWireTransaction(signed);
    const tSigned = performance.now();
    const cold = tr.venue === "amm" && tVenue - tDecoded > 5;
    rows.push({ venue: tr.venue, slot: j.params.result.context.slot, decodeMs: tDecoded - t0, venueMs: tVenue - tDecoded, buildSignMs: tSigned - tVenue, totalMs: tSigned - t0, cold });
    console.log(`  ${tr.venue.padEnd(5)} buy ${(Number(tr.solAmount) / 1e9).toFixed(3)} SOL of ${venue.mint.slice(0, 6)}…  decode ${(tDecoded - t0).toFixed(2)} ms · venue ${(tVenue - tDecoded).toFixed(1)} ms${cold ? " (cold pool read)" : ""} · build+sign ${(tSigned - tVenue).toFixed(1)} ms → copy ready ${(tSigned - t0).toFixed(1)} ms`);
    if (toSim.length < 4 && (toSim.filter((s) => s.venue.kind === venue.kind).length < 2)) toSim.push({ venue, tr, a });
    if (rows.length >= N) resolve();
  };
});
await Promise.race([done, new Promise((r) => setTimeout(r, 90_000))]);
ws.close();
clearInterval(bhTimer);
const warm = rows.filter((r) => !r.cold).map((r) => r.totalMs).sort((x, y) => x - y);
const med = warm.length ? warm[Math.floor(warm.length / 2)] : NaN;
console.log(`\n${rows.length} live trades: websocket message → signed copy, median ${med.toFixed(1)} ms, max ${Math.max(...warm).toFixed(1)} ms (warm caches; ${rows.filter((r) => r.cold).length} cold pool reads excluded)`);

// Would those copies land? Simulate them as the trader (who has the SOL), sigVerify off.
let ok = 0;
for (const s of toSim) {
  const leg = { user: s.tr.user, venue: s.venue, side: "buy", amountIn: s.a.amountIn, minOut: s.a.minOut, buyback: s.venue.kind === "curve" ? tx.CURVE_BUYBACK_WALLETS[0] : ammBuybacks[0] };
  leg.initVolume = !(await acct(await tx.userVolumePda(s.venue.kind === "curve" ? ev.PUMP_PROGRAM : ev.PUMP_AMM_PROGRAM, leg.user)));
  const t = await tx.buildCopyTx({ leg, blockhash: blockhash(), computeUnits: tx.unitsFor(leg), priorityLamports: 500_000n, tip: null, appFee: null });
  const r = await rpc("simulateTransaction", [getBase64EncodedWireTransaction(t), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, commitment: "processed" }]);
  const good = r.value.err === null;
  if (good) ok++;
  console.log(`  sim ${s.venue.kind} copy of ${s.venue.mint.slice(0, 6)}… as ${leg.user.slice(0, 6)}…: ${good ? "OK" : JSON.stringify(r.value.err)} (${r.value.unitsConsumed} CU)`);
  if (!good) console.log("    ", (r.value.logs ?? []).slice(-3).join("\n     "));
}
console.log(`simulated ${ok}/${toSim.length} copies OK`);
process.exit(0);
