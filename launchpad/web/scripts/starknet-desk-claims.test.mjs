// STARKPad bundle desk "Fees & rewards" (owner 2026-12-12: "for bundle wallets, we need to claim fees for them as well"):
// the claim catalog and its signing guard (lib/starknet/deskClaims.ts), the values and totals the desk shows, and the
// wiring (lib/client/bundle/starknetAdapter.ts readClaims / claimRewards, components/bundle/DeskClaims.tsx,
// components/bundle/StarknetDesk.tsx). Offline: no network, no keys.
import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const C = await import("../lib/starknet/deskClaims.ts");
const read = (f) => fs.readFileSync(new URL(`../${f}`, import.meta.url), "utf8");
const E18 = 10n ** 18n;
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const TOKEN = "0x0123";
const SELF = "0x0abc";
const PAD = "0x0777";
const LOCKER = "0x0888";
const LAUNCHY = "0x0999";
const QUBYT = "0x0aaa";
const T = { token: TOKEN, self: SELF, curvePads: [PAD], lockers: [LOCKER], launchy: LAUNCHY, qubyt: [QUBYT] };
const STRK_A = { address: STRK, symbol: "STRK", decimals: 18 };
const call = (to, ep, calldata = []) => ({ contract_address: to, entry_point: ep, calldata });

test("claim calls: token.claim() / claim_tokens(), zero arguments, on the token", () => {
  assert.deepEqual(C.holderClaimCall(TOKEN), { contract_address: "0x123", entry_point: "claim", calldata: [] });
  assert.deepEqual(C.holderTokensClaimCall(TOKEN), { contract_address: "0x123", entry_point: "claim_tokens", calldata: [] });
});

test("guard: only known claims, on known contracts, paying this wallet", () => {
  const ok = (calls) => C.checkClaimCalls(calls, T).ok;
  assert.equal(ok([C.holderClaimCall(TOKEN)]), true);
  assert.equal(ok([C.holderTokensClaimCall(TOKEN)]), true);
  assert.equal(ok([call(PAD, "claim", [TOKEN, "0x1", SELF, "0x5", "0x2", "0xa", "0xb"])]), true, "community claim with a 2-item proof");
  assert.equal(ok([call(PAD, "collect_lp_fees", [TOKEN])]), true);
  assert.equal(ok([call(LOCKER, "collect", ["0x7"])]), true);
  assert.equal(ok([call(LAUNCHY, "withdraw_creator_fees", [TOKEN, SELF])]), true);
  assert.equal(ok([call(QUBYT, "collect_fees", [TOKEN]), call(QUBYT, "claim_creator_fees", [TOKEN, SELF])]), true);
  // refused: nothing, another token, another holder / recipient, a transfer or approve, a claim with arguments, unknown contracts
  assert.equal(ok([]), false);
  assert.equal(ok([call("0x0456", "claim")]), false, "claim on another token");
  assert.equal(ok([call(TOKEN, "claim", ["0x1"])]), false, "claim with arguments");
  assert.equal(ok([call(PAD, "claim", [TOKEN, "0x1", "0x0def", "0x5", "0x0"])]), false, "community claim for another holder");
  assert.equal(ok([call(PAD, "claim", ["0x0456", "0x1", SELF, "0x5", "0x0"])]), false, "community claim of another token");
  assert.equal(ok([call(PAD, "claim", [TOKEN, "0x1", SELF, "0x5", "0x3", "0xa"])]), false, "proof length mismatch");
  assert.equal(ok([call(PAD, "sell", [TOKEN, "0x1", "0x0", "0x0", "0x0"])]), false, "a trade on the pad");
  assert.equal(ok([call(LAUNCHY, "withdraw_creator_fees", [TOKEN, "0x0def"])]), false, "creator fees to another wallet");
  assert.equal(ok([call(QUBYT, "claim_creator_fees", [TOKEN, "0x0def"])]), false);
  assert.equal(ok([C.holderClaimCall(TOKEN), call(STRK, "transfer", ["0x0def", "0x1", "0x0"])]), false, "a transfer riding along");
  assert.equal(ok([call(TOKEN, "approve", [PAD, "0x1", "0x0"])]), false);
  assert.equal(ok([call("0x0bbb", "collect", ["0x7"])]), false, "collect on an unknown locker");
  const r = C.checkClaimCalls([call(STRK, "transfer", [SELF, "0x1", "0x0"])], T);
  assert.equal(r.ok, false);
  assert.match(r.why, /Nothing was sent/);
});

test("values: STRK exact; other assets via USD and the STRK price; unknown price is null, never 0", () => {
  assert.deepEqual(C.valueOf(3n * E18, STRK_A, null, 0.5, STRK), { usd: 1.5, strk: 3n * E18 });
  assert.deepEqual(C.valueOf(3n * E18, STRK_A, null, null, STRK), { usd: null, strk: 3n * E18 });
  const usdc = { address: "0x053c91253bc9682c04929ca02ed00b3e423f6710d2ee7e0d5ebb06f3ecf368a8", symbol: "USDC", decimals: 6 };
  const v = C.valueOf(2_000_000n, usdc, 1, 0.5, STRK);
  assert.equal(v.usd, 2);
  assert.equal(v.strk, 4n * E18);
  assert.deepEqual(C.valueOf(2_000_000n, usdc, null, 0.5, STRK), { usd: null, strk: null });
  assert.equal(C.valueOf(2_000_000n, usdc, 1, null, STRK).strk, null);
  assert.equal(C.u256Answer(["0x5", "0x1"]), 5n + (1n << 128n));
  assert.equal(C.u256Answer(["0x5"]), null);
  assert.equal(C.u256Answer(null), null);
});

test("creator fees: items only for an eligible payee with dry-run amounts; the claim's calls ride on the first item", () => {
  const f = { eligible: true, source: "qubyt", call: call(QUBYT, "claim_creator_fees", [TOKEN, SELF]), pre: [call(QUBYT, "collect_fees", [TOKEN])], receive: [{ address: TOKEN, symbol: "TOK", decimals: 18, raw: String(5n * E18), usd: 1 }, { address: STRK, symbol: "STRK", decimals: 18, raw: String(2n * E18), usd: 1 }, { address: "0x5", symbol: "Z", decimals: 18, raw: "0", usd: 0 }] };
  const its = C.creatorItems(f, 0.5, STRK);
  assert.equal(its.length, 2, "zero rows dropped");
  assert.equal(its[0].calls.length, 2);
  assert.equal(its[1].calls.length, 0);
  assert.equal(its[0].strk, 2n * E18, "token side: its USD at the STRK price");
  assert.equal(its[1].strk, 2n * E18);
  assert.deepEqual(C.claimCallsOf({ items: its }).map((c) => c.entry_point), ["collect_fees", "claim_creator_fees"]);
  assert.deepEqual(C.creatorItems({ ...f, eligible: false }, 0.5, STRK), []);
  assert.deepEqual(C.creatorItems({ ...f, pending: true }, 0.5, STRK), [], "amounts still reading: nothing guessed");
  assert.deepEqual(C.creatorItems({ ...f, receive: null }, 0.5, STRK), []);
  assert.deepEqual(C.creatorItems(null, 0.5, STRK), []);
});

test("community: one claim per epoch with something claimable, holder = this wallet, proof length-prefixed", () => {
  const j = { pad: PAD, token: TOKEN, claims: [{ epoch: 1, weight: "10", claimable: String(E18), proof: ["0xa", "0xb"] }, { epoch: 2, weight: "10", claimable: "0", proof: [] }, null] };
  const its = C.communityItems(j, SELF, STRK_A, 0.5, STRK);
  assert.equal(its.length, 1);
  assert.deepEqual(its[0].calls[0].calldata, ["0x123", "0x1", "0xabc", "0xa", "0x2", "0xa", "0xb"]);
  assert.equal(C.checkClaimCalls(its[0].calls, T).ok, true, "what the desk builds passes its own guard");
  assert.equal(its[0].usd, 0.5);
  assert.deepEqual(C.communityItems({ claims: [] }, SELF, STRK_A, 0.5, STRK), []);
});

test("calls of a wallet: in order, each distinct call once (a shared collect is sent once)", () => {
  const collect = call(LOCKER, "collect", ["0x7"]);
  const w = { items: [
    { kind: "holder", asset: STRK_A, raw: 1n, usd: null, strk: 1n, calls: [C.holderClaimCall(TOKEN)] },
    { kind: "creator", asset: STRK_A, raw: 2n, usd: null, strk: 2n, calls: [collect] },
    { kind: "creator", asset: STRK_A, raw: 3n, usd: null, strk: 3n, calls: [{ ...collect, contract_address: "0x0000888" }] },
    { kind: "community", asset: STRK_A, raw: 0n, usd: null, strk: 0n, calls: [call(PAD, "claim", [])] },
  ] };
  assert.deepEqual(C.claimCallsOf(w).map((c) => c.entry_point), ["claim", "collect"]);
});

test("summary + skips: totals per kind, zero wallets skipped and say so, unread is not zero", () => {
  const holder = (raw, strk, usd) => ({ kind: "holder", asset: STRK_A, raw, usd, strk, calls: [C.holderClaimCall(TOKEN)] });
  const ws = [
    { address: "0x1", items: [holder(2n * E18, 2n * E18, 1)], unread: [] },
    { address: "0x2", items: [holder(E18, E18, 0.5), { kind: "creator", asset: STRK_A, raw: E18, usd: null, strk: E18, calls: [call(LAUNCHY, "withdraw_creator_fees", [TOKEN, "0x2"])] }], unread: [] },
    { address: "0x3", items: [], unread: [] },
    { address: "0x4", items: [], unread: ["holder"] },
  ];
  const s = C.claimSummary(ws);
  assert.equal(s.withClaims, 2);
  assert.equal(s.empty, 1);
  assert.equal(s.unread, 1);
  assert.equal(s.strk, 4n * E18);
  assert.equal(s.usd, null, "one unpriced part makes the USD total unknown (\"-\"), never a partial sum");
  const h = s.kinds.find((k) => k.kind === "holder");
  assert.equal(h.wallets, 2);
  assert.equal(h.usd, 1.5);
  assert.deepEqual(h.byAsset.map((a) => a.raw), [3n * E18]);
  assert.equal(C.claimSkip(ws[0]), null);
  assert.equal(C.claimSkip(ws[2]), "nothing to claim: skipped");
  assert.match(C.claimSkip(ws[3]), /couldn't read holder rewards: nothing was sent/);
  assert.deepEqual(C.claimSummary([]), { kinds: [], strk: 0n, usd: 0, withClaims: 0, empty: 0, unread: 0 });
});

test("collect after claiming: exactly each LANDED claim's received STRK, nothing for sent / failed / unknown", () => {
  const legs = [
    { address: "0x1", phase: "done", received: 5n },
    { address: "0x2", phase: "sent", received: 5n },
    { address: "0x3", phase: "failed" },
    { address: "0x4", phase: "done" },
    { address: "0x5", phase: "done", received: 0n },
  ];
  assert.deepEqual(C.collectClaimedLegs(legs), [{ address: "0x1", amount: 5n }]);
});

test("not claimable from the desk: referral, points, marketing / tax, lock fees, each with its reason", () => {
  const w = C.NOT_FROM_DESK.map((n) => n.what).join(" | ");
  for (const k of ["Referral", "points", "Marketing", "LP lock"]) assert.match(w, new RegExp(k, "i"));
  for (const n of C.NOT_FROM_DESK) assert.ok(n.why.length > 20);
  // the reasons match the site's own code: referral payouts are owner-signed transfers, points have no token value
  assert.match(read("lib/server/starknet/referrals.ts"), /the transfers that pay them all \(signed by the owner\)/);
  assert.match(read("lib/starknet/points.ts"), /the owner decides any payout later, by hand/);
});

test("wiring: adapter reads + claims with the guard, gas fit and receipts; desk section rendered; no emojis", () => {
  const ad = read("lib/client/bundle/starknetAdapter.ts");
  const at = ad.indexOf("export async function claimRewards");
  assert.ok(ad.includes("export async function readClaims") && at > 0);
  const body = ad.slice(at, ad.indexOf("async function sendTransfersOwn"));
  // every claim passes the guard before its nonce / account / signature
  assert.ok(body.indexOf("checkClaimCalls(") < body.indexOf("nonceFor(w)"));
  // zero wallets skipped with their reason; gas fitted into the wallet's STRK, else the desk's gas-short note (top-up)
  assert.match(body, /claimSkip\(wc\)/);
  assert.match(body, /fitBounds\(/);
  assert.match(body, /gasShortNote\(/);
  // parallel lanes like Sell / Collect; done only from a success receipt (landed(...).ok)
  assert.match(body, /pool\(okP, SEND_LANES/);
  assert.match(body, /put\(x\.i, l\.ok \? \{ phase: "done"/);
  // one run per wallet; collect only to the connected wallet
  assert.match(body, /claimWallets\(running/);
  assert.match(body, /sweepDestinationOk\(p\.collectTo/);
  assert.match(ad, /checkOwnTransfers\(\{ self: l\.w\.address, calls, own: \[p\.to\] \}\)/);
  // the gas-short note keeps the wording the desk's top-up recognises
  const DI = read("lib/starknet/deskInput.ts");
  assert.match(DI, /not enough STRK for \(gas\|/);
  const ui = read("components/bundle/DeskClaims.tsx");
  for (const k of ["data-desk-claims-check", "data-desk-claims-claim", "data-desk-claims-collect", "data-desk-claims-table", "data-desk-claims-timing", "data-desk-claims-not-here"]) assert.ok(ui.includes(k), k);
  assert.match(ui, /sn\.readClaims\(/);
  assert.match(ui, /sn\.claimRewards\(/);
  // the retry the desk's gas top-up calls is the same claim run
  assert.match(ui, /p\.finish\("Claim", await claimFor\(picked\), claimFor\)/);
  const desk = read("components/bundle/StarknetDesk.tsx");
  assert.match(desk, /<DeskClaims (?:bare )?sn=\{sn\}/);
  assert.match(desk, /import \{ DeskClaims \} from "@\/components\/bundle\/DeskClaims"/);
  const emoji = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}]/u;
  for (const f of ["components/bundle/DeskClaims.tsx", "lib/starknet/deskClaims.ts"]) {
    assert.ok(!emoji.test(read(f)), `${f}: no emojis`);
    assert.ok(!/Pad|UniPad/.test(read(f)), `${f}: brand`);
    assert.ok(!/—/.test(read(f)), `${f}: no em dashes`);
  }
});
