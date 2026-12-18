// COLLECT EVERYTHING on the Elysium bundle page (owner 2026-11-09: "i need to claim all fees and everything and balance
// in each of the wallets"). lib/elysium/collectEverything.ts runs: every claim of every wallet as ONE burst, an optional
// sell per token, then every token and all HYPE to the owner as ONE burst (the adapter's sweep, `exact`). Here its chain
// pieces are stubs (the fork proof, scripts/elysium-bundle-fork.test.mjs "Collect everything", runs the real ones).
//   node --experimental-strip-types --test scripts/elysium-collect-everything.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { decodeFunctionData, getAddress, parseAbi } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const ce = await import("../lib/elysium/collectEverything.ts");
const read = (f) => readFileSync(new URL(`../${f}`, import.meta.url), "utf8");

const mk = () => { const secret = generatePrivateKey(); return { address: privateKeyToAccount(secret).address, secret }; };
const A = mk(), B = mk(), C = mk();
const TOKEN = getAddress("0x75fd3a84395a642597447126846ae00d58f10d57"), T2 = getAddress("0x7f89cc7bc518ea8fa54c09d0de8d2722d957bc26");
const OWNER = getAddress("0x00000000000000000000000000000000000000aa");
const tx = (to) => ({ to, data: "0x12345678", value: 0n });

test("mergeClaims: one row per wallet, every launch's txs in order, amounts summed", () => {
  const m = ce.mergeClaims([
    { ...A, txs: [tx(TOKEN)], hype: 5n },
    { ...B, txs: [tx(TOKEN)], hype: 1n, tokens: { [TOKEN.toLowerCase()]: 7n } },
    { ...A, txs: [tx(T2), tx(T2)], hype: 3n, tokens: { [TOKEN.toLowerCase()]: 2n } },
    { ...C, txs: [], hype: 9n }, // nothing to send: no row
  ]);
  assert.equal(m.length, 2);
  const a = m.find((r) => r.address === A.address);
  assert.deepEqual(a.txs.map((t) => t.to), [TOKEN, T2, T2]);
  assert.equal(a.hype, 8n);
  assert.deepEqual(a.tokens, { [TOKEN.toLowerCase()]: 2n });
});

test("launchClaimRows: Boxa rewards claim to the holder, the hook ledger per currency owed, Volta withdraw unwrapped to the wallet", () => {
  const hook = getAddress("0x00c0000000000000000000000000000000002acc");
  const rows = ce.launchClaimRows({
    token: TOKEN,
    hr: { token: TOKEN, vault: hook, quote: "0x0000000000000000000000000000000000000000", holdersBps: 2000, kind: "boxa" },
    rewards: [{ ...A, amount: 4n }],
    hook, fees: [{ ...B, hype: 6n, token: 0n }, { ...C, hype: 0n, token: 11n }],
    volta: { v: { hook, escrow: getAddress("0x3D36Beb546E451584736957F97E7EE9D2aCbD9a5"), vault: null, poolId: "0x" + "11".repeat(32), currency: "0x0000000000000000000000000000000000000000" }, rows: [{ ...A, amount: 2n }] },
  });
  assert.equal(rows.length, 4);
  const boxa = decodeFunctionData({ abi: parseAbi(["function claimRewards(address token, address recipient)"]), data: rows[0].txs[0].data });
  assert.deepEqual(boxa.args.map((x) => x.toLowerCase()), [TOKEN.toLowerCase(), A.address.toLowerCase()]);
  assert.equal(rows[1].txs.length, 1, "HYPE only: one claim");
  assert.deepEqual(rows[2].tokens, { [TOKEN.toLowerCase()]: 11n }, "the token side is counted as tokens owed");
  const v = decodeFunctionData({ abi: parseAbi(["function withdrawFees(address currency, address recipient, bool unwrap)"]), data: rows[3].txs[0].data });
  assert.equal(v.args[1].toLowerCase(), A.address.toLowerCase());
  assert.equal(v.args[2], true);
});

function stubs(o = {}) {
  const calls = { claim: [], trade: [], sweep: [], holdings: 0, order: [] };
  return {
    calls,
    claim: async (items) => { calls.order.push("claim"); calls.claim.push(items); return { ok: items.filter((x) => x.address !== o.claimFails).map((x) => x.address), failed: o.claimFails ? [{ address: o.claimFails, error: new Error("This wallet has 0 HYPE; this transaction needs 0.0000144 HYPE with gas. Top up gas, then try again.") }] : [] }; },
    holdings: async (ws) => { calls.order.push("holdings"); calls.holdings++; return ws.map((w) => ({ address: w.address, hype: 10n, tokens: w.address === C.address ? {} : { [TOKEN.toLowerCase()]: 100n }, ok: true })); },
    trade: async (p) => { calls.order.push(`sell ${p.token}`); calls.trade.push(p); return p.legs.map((l) => ({ address: l.wallet.address, phase: l.wallet.address === o.sellFails ? "failed" : "done", ...(l.wallet.address === o.sellFails ? { note: "the swap reverted" } : {}) })); },
    sweep: async (p) => {
      calls.order.push("sweep"); calls.sweep.push(p);
      return p.wallets.map((w) => w.address === o.sweepFails ? { address: w.address, phase: "failed", note: "refused: not enough HYPE" }
        : w.address === C.address ? { address: w.address, phase: "skipped", note: "empty" }
        : { address: w.address, phase: "done", hash: "0x01", moved: { native: 50n, tokens: o.sell ? {} : { [TOKEN.toLowerCase()]: 100n } } });
    },
  };
}

test("keep: ONE claims burst for every wallet, no sell, then ONE sweep of every token (+ WHYPE) and all HYPE, exact", async () => {
  const s = stubs();
  const rep = await ce.collectEverything({
    to: OWNER, wallets: [A, B, C], tokens: [TOKEN, T2], sell: false, feeBps: 100,
    claims: [{ ...A, txs: [tx(TOKEN)], hype: 5n }, { ...B, txs: [tx(TOKEN)], hype: 2n }, { ...A, txs: [tx(T2)], hype: 1n }],
    ...s,
  });
  assert.deepEqual(s.calls.order, ["claim", "sweep"], "claims land before the sweep reads; no sell, no extra reads");
  assert.equal(s.calls.claim.length, 1, "one claims burst");
  assert.equal(s.calls.claim[0].length, 2, "one item per wallet (A's two launches merged)");
  assert.equal(s.calls.claim[0].find((x) => x.address === A.address).txs.length, 2);
  const sw = s.calls.sweep[0];
  assert.equal(sw.exact, true, "the sweep keeps only each transfer's gas");
  assert.equal(sw.to, OWNER);
  assert.deepEqual(new Set(sw.tokens), new Set([TOKEN.toLowerCase(), T2.toLowerCase(), ce.ELYSIUM_WHYPE_ADDR]), "every bundle token and WHYPE");
  assert.equal(sw.wallets.length, 3);
  assert.equal(rep.claimedHype, 8n);
  assert.equal(rep.sweptHype, 100n);
  assert.deepEqual(rep.sweptTokens, { [TOKEN.toLowerCase()]: 200n });
  assert.equal(rep.failed, 0);
  assert.equal(rep.rows.find((r) => r.address === C.address).note, undefined, "an empty wallet is not a problem");
});

test("sell: claims, then each token's holders sell everything (bundle fee, referrer), then the sweep; failures stay per wallet, in words", async () => {
  const s = stubs({ sell: true, claimFails: B.address, sellFails: A.address, sweepFails: C.address });
  const ref = getAddress("0x00000000000000000000000000000000000000bb");
  const rep = await ce.collectEverything({
    to: OWNER, wallets: [A, B, C], tokens: [TOKEN], sell: true, feeBps: 100, referrer: ref,
    claims: [{ ...A, txs: [tx(TOKEN)], hype: 5n }, { ...B, txs: [tx(TOKEN)], hype: 2n }],
    ...s,
  });
  assert.deepEqual(s.calls.order, ["claim", "holdings", `sell ${TOKEN}`, "sweep"]);
  const t = s.calls.trade[0];
  assert.equal(t.side, "sell"); assert.equal(t.feeBps, 100); assert.equal(t.referrer, ref);
  assert.deepEqual(t.legs.map((l) => [l.wallet.address, l.amount]), [[A.address, 100n], [B.address, 100n]], "only holders, each its whole balance (read after the claims)");
  const row = (w) => rep.rows.find((r) => r.address === w.address);
  assert.match(row(B).claimError.message, /Top up gas/);
  assert.equal(row(B).claimed, 0n, "a failed claim claims nothing");
  assert.equal(row(A).claimed, 5n);
  assert.equal(row(A).sold[0].ok, false); assert.equal(row(A).sold[0].note, "the swap reverted");
  assert.equal(row(B).sold[0].ok, true);
  assert.equal(row(C).sweepError, "refused: not enough HYPE");
  assert.equal(rep.failed, 3);
  assert.equal(rep.claimedHype, 5n);
});

test("the page wires it: Collect everything button, keep/sell choice, preview table + totals in HYPE and $, results per wallet", () => {
  const src = read("components/elysium/BundleCollectAll.tsx");
  for (const needle of ["Collect everything to your wallet", "Keep tokens", "Sell tokens for HYPE", "You receive about", "Claimable", "HYPE in wallets", "Gas, about", "Result", "collectEverything(", "launchClaimRows", "readHoldings(", "ad.sweep(p)", "ad.trade(p)", "ELYSIUM_BUNDLE_FEE_BPS", "Claim only"]) assert.ok(src.includes(needle), needle);
  assert.ok(!/[–—]/.test(src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "")), "no em/en dashes in the page's copy");
  const dash = read("components/bundle/BundleDashboard.tsx");
  assert.equal(dash.split("\n").filter((l) => l.includes("<BundleCollectAll ") && l.includes("referrer={referrer} />")).length, 2, "both places pass the bound referrer");
  const ad = read("lib/client/bundle/evmAdapter.ts");
  assert.ok(ad.includes("p.exact ?") && ad.includes("p.tokens ??"), "the burst sweep takes more tokens and the exact mode");
  assert.ok(/burstLand\(items\.map\(\(z\) => \(\{ w: z\.w, txs: z\.txs \}\)\), undefined, undefined, undefined, fees\)/.test(ad), "the sweep signs at the fee level its transfers were sized on");
});
