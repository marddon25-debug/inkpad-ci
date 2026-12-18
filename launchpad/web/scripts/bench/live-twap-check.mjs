// LIVE TWAP check (prod, no trades, no funds): a throwaway wallet places wallet-mode TWAPs on Arc and drives every server
// path a real one uses: placed due at once with its start price, the watcher marks the slice alerted (once), skip, pause /
// resume, fills refused for an unknown hash and for another wallet's real tx, then the watcher's own overdue skip after
// the late window (5 min for a 1-minute interval). Cancels everything at the end.
//   node scripts/bench/live-twap-check.mjs [token]      (WAIT_OVERDUE=0 to skip the 5.5 min wait)
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { register } from "node:module";
register(new URL("../ts-esm-hook.mjs", import.meta.url));
const { conditionAuthMessage } = await import("../../lib/live/conditionTypes.ts");
const BASE = process.env.BASE || "https://unipad.club/launchpad";
const chain = "arc-mainnet";
const token = (process.argv[2] || "0xc2FFBCFB814163d7E237d93449E32a04f6AB6c5C").toLowerCase();
const acct = privateKeyToAccount(generatePrivateKey());
const maker = acct.address.toLowerCase();
const exp = Date.now() + 30 * 60_000;
const auth = Buffer.from(JSON.stringify({ maker, exp, signature: await acct.signMessage({ message: conditionAuthMessage(maker, exp) }) })).toString("base64");
const H = { "content-type": "application/json", "x-cond-auth": auth, origin: "https://unipad.club" };
const post = async (body) => { const r = await fetch(`${BASE}/api/live/conditions`, { method: "POST", headers: H, body: JSON.stringify({ maker, chain, ...body }) }); return { status: r.status, j: await r.json().catch(() => ({})) }; };
const get = async (id) => { const l = await (await fetch(`${BASE}/api/live/conditions?maker=${maker}&chain=${chain}`, { headers: H })).json(); return [...(l.open || []), ...(l.history || [])].find((o) => o.id === id); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const out = [];
const check = (name, ok, detail = "") => { out.push({ name, ok: !!ok, detail }); console.log(`${ok ? "OK  " : "FAIL"} ${name}${detail ? " · " + detail : ""}`); };

const q = await (await fetch(`${BASE}/api/live/conditions?quote=${token}&chain=${chain}`)).json();
const p = q?.quote?.priceUsd;
console.log("price", p);
const twap = (extra = {}) => post({ action: "place", token, symbol: "CHK", side: "buy", kind: "dca", amount: "0.5", slippageBps: 70, dca: { everyMs: 60_000, rounds: 3, twap: true, ...extra } });

const t0 = Date.now();
const a = await twap();
check("place a 3-slice TWAP (1 min apart)", a.status === 200 && a.j.kind === "dca" && Array.isArray(a.j.dca?.fills), `${a.status} ${Date.now() - t0} ms`);
check("due at once, start price recorded", a.j.dca?.nextAt <= Date.now() && a.j.dca?.startPrice > 0, `startPrice ${a.j.dca?.startPrice}`);
const bad = await post({ action: "place", token, symbol: "CHK", side: "buy", kind: "dca", amount: "1", slippageBps: 70, dca: { everyMs: 30_000, rounds: 3, twap: true } });
check("a 30 s interval is refused", bad.status === 400, bad.j.error);

// the watcher marks the due slice alerted once (its push goes to this wallet's subscriptions: none here)
let alerted = null;
for (let i = 0; i < 20 && alerted == null; i++) { await sleep(1_000); const o = await get(a.j.id); if (o?.dca?.alertedRound === 0) alerted = Date.now() - t0; }
check("watcher marks slice 1 due (alertedRound 0)", alerted != null, alerted != null ? `${alerted} ms after placing` : "not seen in 20 s");

// fills: an unknown hash (not landed) and another wallet's real Arc tx are both refused; nothing is counted
const f1 = await post({ action: "fill", id: a.j.id, hash: `0x${"ab".repeat(32)}` });
check("fill with an unknown hash refused (not landed, retryable)", f1.status === 409, f1.j.error);
const blk = await (await fetch("https://arc-rpc.publicnode.com", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBlockByNumber", params: ["latest", false] }) })).json();
const foreign = blk?.result?.transactions?.[0];
if (foreign) {
  const f2 = await post({ action: "fill", id: a.j.id, hash: foreign });
  check("fill with another wallet's real tx refused", f2.status === 400, f2.j.error);
}
const afterFills = await get(a.j.id);
check("nothing counted", afterFills?.dca?.fills?.length === 0 && afterFills?.dca?.done === 0);

// skip / pause / resume on a second TWAP
const b = await twap({ limitPrice: p > 0 ? p * 0.5 : 1 });
const s = await post({ action: "skip", id: b.j.id, round: 0, reason: "Price above your limit (check)." });
check("skip slice 1", s.status === 200 && s.j.dca?.done === 1 && s.j.dca?.skipped === 1, s.j.dca?.skips?.[0]?.reason);
const stale = await post({ action: "skip", id: b.j.id, round: 0, reason: "stale tab" });
check("a stale skip (old round) changes nothing", stale.status === 200 && stale.j.dca?.done === 1);
const pz = await post({ action: "pause", id: b.j.id });
check("pause", pz.j.dca?.paused === true);
const rs = await post({ action: "resume", id: b.j.id });
check("resume runs the next slice now", rs.j.dca?.paused === false && rs.j.dca?.nextAt <= Date.now() + 1_000);

// the watcher's overdue skip: slice 1 of the first TWAP was never signed; after the 5 min late window it is skipped
if (process.env.WAIT_OVERDUE !== "0") {
  console.log("waiting 5.5 min for the overdue skip…");
  await sleep(5.5 * 60_000);
  let o = null;
  for (let i = 0; i < 30; i++) { o = await get(a.j.id); if (o?.dca?.done === 1) break; await sleep(2_000); }
  check("watcher skips the unsigned slice after the late window", o?.dca?.done === 1 && o?.dca?.skipped === 1, o?.dca?.skips?.[0]?.reason);
  check("…and the next slice is scheduled, not burst", o?.dca?.nextAt > Date.now() - 5_000 && o?.status === "armed");
}

for (const id of [a.j.id, b.j.id]) if (id) await post({ action: "cancel", id });
const c = await get(a.j.id);
check("cancel", c?.status === "cancelled");
console.log(JSON.stringify({ pass: out.filter((x) => x.ok).length, fail: out.filter((x) => !x.ok).length }));
process.exit(0);
