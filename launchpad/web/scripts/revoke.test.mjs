// The all-chain revoke app's rules (lib/revoke): discovery → confirm, value at risk, the "not scanned" state and the
// batch plan. No network, no funds: chains and explorers are faked.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFile } from "node:fs/promises";
import { decodeFunctionData, erc20Abi, parseAbi } from "viem";

register(new URL("./alias-hook.mjs", import.meta.url));
const D = await import("../lib/revoke/discover.ts");
const L = await import("../lib/revoke/logs.ts");
const S = await import("../lib/revoke/sources.ts");
const LB = await import("../lib/revoke/labels.ts");
const SOL = await import("../lib/revoke/sol.ts");
const PX = await import("../lib/revoke/rpcProxy.ts");
L.RETRY.rpc = 0; L.RETRY.explorer = 0; L.RETRY.pace = 0; // no waiting between retries in tests

const addr = (n) => `0x${n.toString(16).padStart(40, "0")}`;
const pad = (a) => `0x${a.slice(2).padStart(64, "0")}`;
const OWNER = addr(0xa11ce), OTHER = addr(0xb0b), TOKEN = addr(0x70), NFT = addr(0x721), SPENDER = addr(0x5), SPENDER2 = addr(0x6);
const P2 = D.PERMIT2.toLowerCase();
let n = 0;
const log = (address, topics, block, extra = {}) => ({ address, topics, data: "0x", block, tx: `0x${(++n).toString(16).padStart(64, "0")}`, index: 0, ...extra });
const erc20Log = (token, owner, spender, block) => log(token, [D.TOPICS.approval, pad(owner), pad(spender)], block);

test("discovery: every approval kind becomes a candidate, the latest log wins, other owners are ignored", () => {
  const logs = [
    erc20Log(TOKEN, OWNER, SPENDER, 10),
    erc20Log(TOKEN, OWNER, SPENDER, 30), // same pair again: one candidate, at block 30
    erc20Log(TOKEN, OTHER, SPENDER, 11), // someone else's approval a sloppy source returned
    log(NFT, [D.TOPICS.approval, pad(OWNER), pad(SPENDER), pad(addr(7))], 12), // ERC-721 one token (4 topics)
    log(NFT, [D.TOPICS.approvalForAll, pad(OWNER), pad(SPENDER2)], 13),
    log(D.PERMIT2, [D.TOPICS.permit2Approval, pad(OWNER), pad(TOKEN), pad(SPENDER)], 14),
    log(D.PERMIT2, [D.TOPICS.permit2Permit, pad(OWNER), pad(TOKEN), pad(SPENDER2)], 15),
    log(addr(0xfa4e), [D.TOPICS.permit2Approval, pad(OWNER), pad(TOKEN), pad(SPENDER)], 16), // a fake "Permit2": ignored
  ];
  const c = D.candidatesFromLogs(OWNER, logs);
  assert.deepEqual(c.map((x) => `${x.kind}@${x.block}`).sort(), ["erc20@30", "nft-all@13", "nft-one@12", "permit2@14", "permit2@15"]);
  assert.equal(c.find((x) => x.kind === "nft-one").tokenId, "7");
  assert.equal(c.find((x) => x.kind === "permit2" && x.block === 14).token, TOKEN);
  assert.equal(c[0].block, 30, "newest first");
  // order of arrival does not matter: sources return spans in any order
  assert.deepEqual(D.candidatesFromLogs(OWNER, [...logs].reverse()).map(D.candidateKey).sort(), c.map(D.candidateKey).sort());
});

test("discovery: an approval handed to the zero address clears the pair", () => {
  const logs = [log(NFT, [D.TOPICS.approval, pad(OWNER), pad(SPENDER), pad(addr(9))], 5), log(NFT, [D.TOPICS.approval, pad(OWNER), pad(addr(0)), pad(addr(9))], 6)];
  assert.deepEqual(D.candidatesFromLogs(OWNER, logs), []);
});

/** A fake chain: answers reads from a table; `down` = the RPC cannot be reached for that contract. */
function chain({ allowance = {}, forAll = {}, approved = {}, ownerOf = {}, p2 = {}, meta = {}, down = new Set() }) {
  const calls = [];
  const read = async (reads) => reads.map((r) => {
    calls.push(r);
    if (down.has(r.to)) return { ok: false, reverted: false };
    const hit = (v) => (v === undefined ? { ok: false, reverted: true } : { ok: true, value: v });
    if (r.fn === "allowance") return hit(allowance[`${r.to}:${r.args[1]}`]);
    if (r.fn === "isApprovedForAll") return hit(forAll[`${r.to}:${r.args[1]}`]);
    if (r.fn === "getApproved") return hit(approved[`${r.to}:${r.args[0]}`]);
    if (r.fn === "ownerOf") return hit(ownerOf[`${r.to}:${r.args[0]}`]);
    if (r.fn === "permit2Allowance") return hit(p2[`${r.args[1]}:${r.args[2]}`]);
    return hit(meta[r.to]?.[r.fn]);
  });
  return { read, calls };
}
const NOW = 1_800_000_000;

test("confirm: only approvals a live read says are active are listed", async () => {
  const cands = D.candidatesFromLogs(OWNER, [
    erc20Log(TOKEN, OWNER, SPENDER, 1), // live, unlimited
    erc20Log(TOKEN, OWNER, SPENDER2, 2), // since revoked: allowance 0
    erc20Log(addr(0xdead), OWNER, SPENDER, 3), // the "token" refuses the read (self-destructed, not a token)
    log(NFT, [D.TOPICS.approvalForAll, pad(OWNER), pad(SPENDER)], 4), // still on
    log(NFT, [D.TOPICS.approvalForAll, pad(OWNER), pad(SPENDER2)], 5), // switched off since
    log(NFT, [D.TOPICS.approval, pad(OWNER), pad(SPENDER), pad(addr(7))], 6), // still approved AND still owned
    log(NFT, [D.TOPICS.approval, pad(OWNER), pad(SPENDER), pad(addr(8))], 7), // approved, but the NFT was sold
    log(D.PERMIT2, [D.TOPICS.permit2Approval, pad(OWNER), pad(TOKEN), pad(SPENDER)], 8), // live
    log(D.PERMIT2, [D.TOPICS.permit2Permit, pad(OWNER), pad(TOKEN), pad(SPENDER2)], 9), // expired
  ]);
  const { read } = chain({
    allowance: { [`${TOKEN}:${SPENDER}`]: 2n ** 256n - 1n, [`${TOKEN}:${SPENDER2}`]: 0n },
    forAll: { [`${NFT}:${SPENDER}`]: true, [`${NFT}:${SPENDER2}`]: false },
    approved: { [`${NFT}:7`]: SPENDER, [`${NFT}:8`]: SPENDER }, ownerOf: { [`${NFT}:7`]: OWNER, [`${NFT}:8`]: OTHER },
    p2: { [`${TOKEN}:${SPENDER}`]: [500n, NOW + 3600, 0], [`${TOKEN}:${SPENDER2}`]: [500n, NOW - 1, 0] },
    meta: { [TOKEN]: { symbol: "USDC", decimals: 6, balanceOf: 1_000_000n }, [NFT]: { symbol: "PUNK", balanceOf: 2n } },
  });
  const { approvals, unchecked } = await D.confirmCandidates(OWNER, cands, read, NOW);
  assert.equal(unchecked, 0);
  assert.deepEqual(approvals.map((a) => `${a.kind}:${a.spender === SPENDER ? "S1" : "S2"}${a.tokenId ? `#${a.tokenId}` : ""}`).sort(), ["erc20:S1", "nft-all:S1", "nft-one:S1#7", "permit2:S1"]);
  const e = approvals.find((a) => a.kind === "erc20");
  assert.equal(e.unlimited, true); assert.equal(e.symbol, "USDC"); assert.equal(e.decimals, 6); assert.equal(e.balance, 1_000_000n);
  const p = approvals.find((a) => a.kind === "permit2");
  assert.equal(p.amount, 500n); assert.equal(p.unlimited, false); assert.equal(p.expiration, NOW + 3600);
  assert.equal(approvals.find((a) => a.kind === "nft-all").decimals, null, "an NFT has no decimals to ask for");
});

test("confirm: a read that could not be made is counted as unchecked, never dropped and never clean", async () => {
  const cands = D.candidatesFromLogs(OWNER, [erc20Log(TOKEN, OWNER, SPENDER, 1), erc20Log(addr(0x71), OWNER, SPENDER, 2)]);
  const { read } = chain({ allowance: { [`${TOKEN}:${SPENDER}`]: 5n }, meta: { [TOKEN]: { symbol: "T", decimals: 18, balanceOf: 1n } }, down: new Set([addr(0x71)]) });
  const r = await D.confirmCandidates(OWNER, cands, read, NOW);
  assert.equal(r.approvals.length, 1);
  assert.equal(r.unchecked, 1);
  // a reader that returns too few answers (a bug, a cut-off response) is also "unchecked"
  const short = await D.confirmCandidates(OWNER, cands, async () => [], NOW);
  assert.deepEqual([short.approvals.length, short.unchecked], [0, 2]);
});

test("confirm: a token that does not say its symbol or decimals is still listed, with unknowns", async () => {
  const cands = D.candidatesFromLogs(OWNER, [erc20Log(TOKEN, OWNER, SPENDER, 1)]);
  const { read } = chain({ allowance: { [`${TOKEN}:${SPENDER}`]: 5n }, meta: {} });
  const [a] = (await D.confirmCandidates(OWNER, cands, read, NOW)).approvals;
  assert.deepEqual([a.symbol, a.decimals, a.balance], [null, null, null]);
  assert.equal(D.valueAtRisk(a, 1), null, "no decimals or balance: the value is unknown, not $0");
});

test("value at risk: min(allowance, balance) x price, and unknown stays unknown", () => {
  const a = (amount, balance, decimals = 6, kind = "erc20") => ({ kind, amount, balance, decimals });
  assert.equal(D.valueAtRisk(a(2n ** 256n - 1n, 1_500_000n), 1), 1.5, "unlimited allowance: the whole balance");
  assert.equal(D.valueAtRisk(a(400_000n, 1_500_000n), 1), 0.4, "small allowance: only the allowance");
  assert.equal(D.valueAtRisk(a(400_000n, 0n), 1), 0, "empty wallet: a known zero");
  assert.equal(D.valueAtRisk(a(10n ** 18n, 5n * 10n ** 18n, 18), 2500), 2500);
  assert.equal(D.valueAtRisk(a(400_000n, 1_500_000n, 6, "permit2"), 2), 0.8);
  assert.equal(D.valueAtRisk(a(400_000n, 1_500_000n), null), null, "no price");
  assert.equal(D.valueAtRisk(a(400_000n, 1_500_000n), undefined), null);
  assert.equal(D.valueAtRisk(a(400_000n, 1_500_000n), NaN), null);
  assert.equal(D.valueAtRisk(a(400_000n, null), 1), null, "no balance");
  assert.equal(D.valueAtRisk(a(undefined, 3n, null, "nft-all"), 100), null, "NFTs have no dollar value here");
});

test("span plan: whole chain within the budget is full, a longer chain is partial and says from where", () => {
  const full = D.planSpans(25_000, 10_000, 600);
  assert.deepEqual(full.spans, [[15_001, 25_000], [5_001, 15_000], [0, 5_000]]);
  assert.equal(full.full, true); assert.equal(full.fromBlock, 0);
  const part = D.planSpans(1_000_000, 10_000, 5);
  assert.equal(part.spans.length, 5); assert.equal(part.full, false); assert.equal(part.fromBlock, 950_001);
  // spans tile the range with no gap and no overlap
  for (let i = 1; i < part.spans.length; i++) assert.equal(part.spans[i][1] + 1, part.spans[i - 1][0]);
  assert.throws(() => D.planSpans(10, 0, 5));
});

// ── log sources ──
const json = (status, body) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const rpcLog = (block) => ({ address: TOKEN, topics: [D.TOPICS.approval, pad(OWNER), pad(SPENDER)], data: "0x", blockNumber: `0x${block.toString(16)}`, transactionHash: `0x${block.toString(16).padStart(64, "0")}`, logIndex: "0x0" });

test("log source: one whole-chain call, filtered to the four approval events and the owner", async () => {
  const seen = [];
  const f = async (url, init) => { const b = JSON.parse(init.body); seen.push(b); return json(200, { jsonrpc: "2.0", id: 1, result: [rpcLog(5)] }); };
  const r = await L.sourceLogs({ kind: "rpc", url: "https://x.example" }, 1, OWNER, { fetch: f });
  assert.equal(r.full, true); assert.equal(r.logs.length, 1); assert.equal(r.logs[0].block, 5);
  assert.deepEqual(seen[0].params[0].topics, [[...D.ALL_TOPICS], pad(OWNER)]);
  assert.equal(seen[0].params[0].address, undefined, "no address filter: every contract");
});

test("log source: an answer too big to return is read in halves until every piece fits", async () => {
  const head = 1000;
  const f = async (_url, init) => {
    const b = JSON.parse(init.body);
    if (b.method === "eth_blockNumber") return json(200, { result: `0x${head.toString(16)}` });
    const { fromBlock, toBlock } = b.params[0];
    const a = Number(BigInt(fromBlock)), z = toBlock === "latest" ? head : Number(BigInt(toBlock));
    if (z - a > 300) return json(200, { error: { code: -32602, message: "invalid params", data: "Query returned more than 20000 results. Try with this block range" } });
    return json(200, { result: [rpcLog(a)] });
  };
  const r = await L.sourceLogs({ kind: "rpc", url: "https://x.example" }, 1, OWNER, { fetch: f });
  assert.equal(r.full, true);
  const blocks = r.logs.map((l) => l.block).sort((x, y) => x - y);
  assert.equal(blocks[0], 0); assert.ok(blocks.length >= 4 && new Set(blocks).size === blocks.length, "every piece read once");
});

test("log source: a range-capped RPC is read span by span; one failed span fails the scan (never a silent gap)", async () => {
  let asked = 0;
  const ok = async (_url, init) => {
    const b = JSON.parse(init.body);
    if (b.method === "eth_blockNumber") return json(200, { result: "0x7530" }); // 30,000
    asked++;
    return json(200, { result: [rpcLog(Number(BigInt(b.params[0].fromBlock)))] });
  };
  const r = await L.sourceLogs({ kind: "rpc", url: "https://x.example", maxRange: 10_000 }, 1, OWNER, { fetch: ok });
  assert.equal(asked, 4); assert.equal(r.full, true); assert.equal(r.logs.length, 4);
  const partial = await L.sourceLogs({ kind: "rpc", url: "https://x.example", maxRange: 10_000 }, 1, OWNER, { fetch: ok, budget: 2 });
  assert.equal(partial.full, false); assert.equal(partial.fromBlock, 10_001);
  const gap = async (url, init) => {
    const b = JSON.parse(init.body);
    if (b.method === "eth_getLogs" && b.params[0].fromBlock === "0x2711") return json(200, { error: { code: -32000, message: "execution aborted" } });
    return ok(url, init);
  };
  await assert.rejects(L.sourceLogs({ kind: "rpc", url: "https://x.example", maxRange: 10_000 }, 1, OWNER, { fetch: gap }), /execution aborted/);
});

test("explorer source: pages of 1,000 are followed, 'no records' is an empty list, a refusal is an error", async () => {
  const row = (i, block) => ({ address: TOKEN, topics: [D.TOPICS.approval, pad(OWNER), pad(SPENDER), null], data: "0x", blockNumber: `0x${block.toString(16)}`, timeStamp: "0x6553f100", transactionHash: `0x${i.toString(16).padStart(64, "0")}`, logIndex: "0x1" });
  const urls = [];
  const f = async (url) => {
    urls.push(url);
    const q = new URL(url).searchParams;
    if (q.get("topic0") !== D.TOPICS.approval) return json(200, { status: "0", message: "No logs found", result: [] });
    const from = Number(q.get("fromBlock"));
    if (from === 0) return json(200, { status: "1", message: "OK", result: Array.from({ length: 1000 }, (_, i) => row(i, i < 999 ? 10 : 20)) });
    return json(200, { status: "1", message: "OK", result: [row(999, 20), row(5000, 21)] });
  };
  const logs = await L.scanStyleLogs(f, "https://explorer.example/api", "", OWNER, 5_000);
  assert.equal(logs.length, 1001, "page 2 repeats the last block's log; it is counted once");
  assert.equal(logs[0].time, 0x6553f100); assert.equal(logs[0].topics.length, 3, "null topics dropped");
  assert.ok(urls.some((u) => u.includes(`address=${D.PERMIT2}`)), "Permit2 events are asked of Permit2 only");
  assert.ok(urls.every((u) => u.includes(`topic1=${pad(OWNER)}`)));
  const refuse = async () => json(200, { status: "0", message: "NOTOK", result: "Max rate limit reached" });
  await assert.rejects(L.scanStyleLogs(refuse, "https://explorer.example/api", "", OWNER, 50), /rate limit/i);
});

test("not scanned: a chain without a keyless source is 'needs-key', a dead source is 'failed', neither is an empty ok", async () => {
  for (const key of ["bsc", "bas", "mon"]) {
    assert.equal(S.keylessScan(key), false, key);
    // no proxy configured, and a proxy that holds no key (501)
    assert.deepEqual(await L.chainLogs(key, 56, OWNER, {}), { status: "needs-key" });
    assert.deepEqual(await L.chainLogs(key, 56, OWNER, { proxy: "/api/revoke/logs", fetch: async () => json(501, { error: "needs-key" }) }), { status: "needs-key" });
  }
  assert.deepEqual(await L.chainLogs("phr", 1672, OWNER, {}), { status: "no-source" });
  assert.deepEqual(await L.chainLogs("nope", 1, OWNER, {}), { status: "no-source" });
  const dead = await L.chainLogs("arb", 42161, OWNER, { fetch: async () => json(503, null), timeoutMs: 50 });
  assert.equal(dead.status, "failed"); assert.match(dead.error, /503/);
  // with a key on the server the same chain scans
  const keyed = await L.chainLogs("bsc", 56, OWNER, { proxy: "/api/revoke/logs", fetch: async (url) => { assert.match(url, /^\/api\/revoke\/logs\?chain=56&module=logs/); return json(200, { status: "0", message: "No records found", result: [] }); } });
  assert.equal(keyed.status, "ok"); assert.equal(keyed.full, true); assert.deepEqual(keyed.logs, []);
});

test("sources: every listed EVM chain has an entry, and only origins on https", () => {
  for (const c of S.REVOKE_CHAINS) assert.ok(c.key in S.REVOKE_SOURCES, `${c.key} has no revoke source entry (use [] and it shows as not scanned)`);
  assert.ok(S.REVOKE_CHAINS.length >= 30);
  for (const k of ["arc", "eth", "arb", "elysium", "opt", "pol"]) assert.equal(S.keylessScan(k), true, k);
  for (const o of S.REVOKE_ORIGINS) assert.match(o, /^https:\/\//);
  // hosted Blockscout failed the control (missed logs, 15-call quota): it must not come back as a source
  assert.ok(!S.REVOKE_ORIGINS.some((o) => /\.blockscout\.com$/.test(o)));
});

// ── taking it back ──
const A = (kind, token, spender, extra = {}) => ({ kind, token, spender, block: 1, tx: "0x1", id: D.candidateKey({ kind, token, spender, ...extra }), unlimited: false, symbol: "T", decimals: 6, balance: 10n, amount: 1_000n, ...extra });
const nftAbi = parseAbi(["function setApprovalForAll(address operator, bool approved)", "function approve(address to, uint256 tokenId)"]);

test("revoke calls: the right function per kind, and Permit2 pairs share one lockdown", () => {
  const list = [A("erc20", TOKEN, SPENDER), A("nft-all", NFT, SPENDER), A("nft-one", NFT, SPENDER, { tokenId: "7" }), A("permit2", TOKEN, SPENDER), A("permit2", TOKEN, SPENDER2)];
  const calls = D.revokeCalls(list);
  assert.equal(calls.length, 4);
  const e = decodeFunctionData({ abi: erc20Abi, data: calls[0].data });
  assert.equal(calls[0].to, TOKEN); assert.equal(e.functionName, "approve"); assert.equal(e.args[0].toLowerCase(), SPENDER); assert.equal(e.args[1], 0n);
  const all = decodeFunctionData({ abi: nftAbi, data: calls[1].data });
  assert.deepEqual([all.functionName, all.args[1]], ["setApprovalForAll", false]);
  const one = decodeFunctionData({ abi: nftAbi, data: calls[2].data });
  assert.equal(one.functionName, "approve"); assert.equal(BigInt(one.args[0]), 0n); assert.equal(one.args[1], 7n);
  const lock = decodeFunctionData({ abi: D.PERMIT2_ABI, data: calls[3].data });
  assert.equal(calls[3].to.toLowerCase(), P2); assert.equal(lock.functionName, "lockdown"); assert.equal(lock.args[0].length, 2);
  assert.deepEqual(calls[3].ids, [list[3].id, list[4].id]);
  assert.deepEqual(calls.flatMap((c) => c.ids).sort(), list.map((a) => a.id).sort(), "every approval is covered exactly once");
});

test("batch plan: one wallet batch where the wallet offers it, else one transaction each", () => {
  const list = Array.from({ length: 5 }, (_, i) => A("erc20", TOKEN, addr(100 + i)));
  const seq = D.planBatch(list, { batch: false });
  assert.deepEqual([seq.mode, seq.groups.length, seq.signatures], ["sequential", 5, 5]);
  assert.ok(seq.groups.every((g) => g.length === 1));
  const one = D.planBatch(list, { batch: true });
  assert.deepEqual([one.mode, one.groups.length, one.signatures, one.groups[0].length], ["wallet-batch", 1, 1, 5]);
  const big = D.planBatch(Array.from({ length: 45 }, (_, i) => A("erc20", TOKEN, addr(200 + i))), { batch: true });
  assert.deepEqual(big.groups.map((g) => g.length), [20, 20, 5]); assert.equal(big.signatures, 3);
  // a single call is never wrapped in a batch
  assert.equal(D.planBatch([list[0]], { batch: true }).mode, "sequential");
  // three Permit2 pairs are one transaction even without wallet batching
  const p2 = D.planBatch([A("permit2", TOKEN, addr(1)), A("permit2", TOKEN, addr(2)), A("permit2", addr(0x71), addr(1))], { batch: false });
  assert.deepEqual([p2.signatures, p2.groups[0][0].ids.length], [1, 3]);
});

test("edit allowance: only downwards, with a reset first for tokens that need it", () => {
  const a = A("erc20", TOKEN, SPENDER);
  const [c] = D.editCalls(a, 400n);
  assert.equal(decodeFunctionData({ abi: erc20Abi, data: c.data }).args[1], 400n);
  const two = D.editCalls(a, 400n, true);
  assert.deepEqual(two.map((x) => decodeFunctionData({ abi: erc20Abi, data: x.data }).args[1]), [0n, 400n]);
  assert.throws(() => D.editCalls(a, 1_000n), /lower/); assert.throws(() => D.editCalls(a, 5_000n), /lower/);
  assert.throws(() => D.editCalls(a, 0n), /Revoke/);
  assert.throws(() => D.editCalls(A("nft-all", NFT, SPENDER), 1n), /Revoke this one/);
  const p = D.editCalls(A("permit2", TOKEN, SPENDER, { expiration: 1_900_000_000 }), 10n)[0];
  const d = decodeFunctionData({ abi: D.PERMIT2_ABI, data: p.data });
  assert.equal(d.functionName, "approve"); assert.equal(d.args[2], 10n); assert.equal(Number(d.args[3]), 1_900_000_000, "the expiry is kept");
});

test("revoked only on the chain's word: a row is gone only when a fresh read no longer finds it", () => {
  const a = A("erc20", TOKEN, SPENDER), b = A("erc20", TOKEN, SPENDER2);
  assert.deepEqual(D.settled([a, b], { approvals: [b], unchecked: 0 }).gone, [a.id], "a is gone, b is still there");
  assert.deepEqual(D.settled([a], { approvals: [{ ...a, amount: 400n }], unchecked: 0 }).changed.map((x) => x.amount), [400n]);
  // the re-read could not be made: nothing is claimed
  assert.deepEqual(D.settled([a, b], { approvals: [], unchecked: 2 }).gone, []);
});

test("labels: known contracts are named, UniPad's own are marked, a danger entry wins", () => {
  assert.equal(LB.spenderLabel(1, D.PERMIT2).tone, "known");
  assert.match(LB.spenderLabel(8453, "0xcF77a3Ba9A5CA399B7c97c74d54e5b1Beb874E43").name, /Aerodrome/);
  assert.equal(LB.spenderLabel(1, SPENDER), null, "an unknown spender gets no label");
  const own = new Map([[SPENDER, "UniPad router"]]), danger = new Map([[SPENDER, "Known sweeper"]]);
  assert.deepEqual(LB.spenderLabel(5042, SPENDER, { own }), { name: "UniPad router", tone: "unipad" });
  assert.equal(LB.spenderLabel(5042, SPENDER, { own, danger }).tone, "danger");
  assert.ok(LB.knownSpenders(56, own).includes(SPENDER) && LB.knownSpenders(56).includes(P2));
  for (const list of Object.values(LB.QUICK_TOKENS)) for (const t of list) assert.match(t, /^0x[0-9a-f]{40}$/);
});

test("Solana: only accounts with a delegate and a non-zero delegated amount", () => {
  const acct = (pubkey, info) => ({ pubkey, account: { data: { parsed: { info } } } });
  const list = SOL.delegatesFromAccounts([
    acct("A1", { mint: "M1", delegate: "D1", delegatedAmount: { amount: "500" }, tokenAmount: { amount: "900", decimals: 6 } }),
    acct("A2", { mint: "M2", tokenAmount: { amount: "900", decimals: 6 } }), // no delegate
    acct("A3", { mint: "M3", delegate: "D3", delegatedAmount: { amount: "0" }, tokenAmount: { amount: "1", decimals: 0 } }), // spent
    {},
  ], SOL.SOL_TOKEN_PROGRAMS[0]);
  assert.deepEqual(list, [{ account: "A1", mint: "M1", program: SOL.SOL_TOKEN_PROGRAMS[0], delegate: "D1", amount: 500n, balance: 900n, decimals: 6 }]);
  assert.deepEqual([...SOL.SOL_REVOKE_DATA], [5]);
});

test("the page: linked from the nav and Tools, says 'not scanned', charges no fee, UniPad copy", async () => {
  const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
  const [nav, catalog, app, client, cfg, route] = await Promise.all([read("components/Nav.tsx"), read("lib/tools/catalog.ts"), read("components/revoke/RevokeApp.tsx"), read("lib/client/revoke.ts"), read("next.config.js"), read("app/api/revoke/logs/route.ts")]);
  assert.match(nav, /href: "\/revoke", label: "Revoke approvals"/);
  assert.match(catalog, /id: "revoke"[^\n]*href: "\/revoke"/);
  assert.match(cfg, /source: "\/revoke", destination: `\$\{basePath\}\/revoke`/);
  assert.match(app, /Not scanned: needs an explorer key\./);
  assert.match(app, /Quick check only/);
  // "no approvals" is only said about a full, fully-read scan
  assert.match(app, /s\.coverage\.kind === "full" && !s\.unchecked && !s\.truncated/);
  assert.ok(!/[–—]/.test(app.replace(/\/\/.*$/gm, "")), "no en/em dashes in UI copy");
  assert.ok(!/Pad|0xvault/i.test(app + client), "brand is UniPad only");
  assert.ok(!/FEE_WALLET|feeWallet|appFee/i.test(app + client), "a revoke carries no UniPad fee");
  // a read that failed inside a multicall is asked again on its own before it may count as "nothing approved"
  assert.match(client, /again\[a\+\+\]/);
  assert.match(route, /status: 501/); assert.ok(!/NEXT_PUBLIC_[A-Z_]*KEY/.test(route), "the explorer key stays on the server");
});

test("log door: only the revoke scan's own reads pass, one call per request", () => {
  const logs = (over = {}) => ({ jsonrpc: "2.0", id: 1, method: "eth_getLogs", params: [{ fromBlock: "0x1", toBlock: "0x7530", topics: [[...D.ALL_TOPICS], pad(OWNER)], ...over }] });
  const ok = (b) => PX.proxyRefusal("robinhood", b);
  assert.equal(ok(logs()), null);
  assert.equal(ok({ method: "eth_blockNumber", params: [] }), null);
  assert.equal(ok({ method: "eth_call", params: [{ to: TOKEN, data: "0x70a08231" }, "latest"] }), null);
  assert.match(ok({ method: "eth_sendRawTransaction", params: ["0x00"] }), /not allowed/);
  assert.match(ok({ method: "eth_getBalance", params: [OWNER, "latest"] }), /not allowed/);
  assert.match(ok([logs(), logs()]), /One JSON-RPC call/, "no batches");
  assert.match(ok(logs({ toBlock: "0x7531" })), /at most 30,000 blocks/);
  assert.match(ok(logs({ toBlock: "latest" })), /numeric block span/);
  assert.match(ok(logs({ topics: [[...D.ALL_TOPICS]] })), /one owner/, "no owner filter: refused");
  assert.match(ok(logs({ topics: [["0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef"], pad(OWNER)] })), /approval events only/, "not a Transfer scanner");
  assert.match(PX.proxyRefusal("eth", logs()), /not served/);
  assert.ok(PX.PROXY_MAX_BODY <= 16 * 1024);
});

test("log door: a Robinhood call the browser cannot make directly is asked again through the door", async () => {
  const src = S.REVOKE_SOURCES.robinhood[0];
  assert.equal(src.sameOrigin, "/api/revoke/rpc?chain=robinhood"); assert.equal(src.rps, 4);
  const DIRECT = "https://rpc.mainnet.chain.robinhood.com", DOOR = "/launchpad/api/revoke/rpc?chain=robinhood";
  const urls = [];
  const answer = (b) => json(200, b.method === "eth_blockNumber" ? { result: "0xea60" } : { result: [rpcLog(Number(BigInt(b.params[0].fromBlock)))] });
  // the direct RPC refuses every second call the way a browser sees its 429: the fetch itself throws
  let k = 0;
  const flaky = async (url, init) => {
    urls.push(url); const b = JSON.parse(init.body);
    if (url === DIRECT && b.method === "eth_getLogs" && k++ % 2 === 0) throw new TypeError("Failed to fetch");
    if (url === DOOR) assert.equal(PX.proxyRefusal("robinhood", b), null, "every call sent to the door is one it passes");
    return answer(b);
  };
  const r = await L.sourceLogs(src, 4663, OWNER, { fetch: flaky, sameOriginBase: "/launchpad" });
  assert.equal(r.logs.length, 3, "all three spans read: no gap where the direct call failed");
  assert.ok(urls.includes(DOOR) && urls.includes(DIRECT));
  // outside a browser (no base path given) the door is never used
  urls.length = 0;
  await L.sourceLogs(src, 4663, OWNER, { fetch: async (url, init) => { urls.push(url); return answer(JSON.parse(init.body)); } });
  assert.ok(urls.length === 4 && urls.every((u) => u === DIRECT));
  // both ways down: the scan fails loudly instead of returning a partial list
  await assert.rejects(L.sourceLogs(src, 4663, OWNER, { fetch: async (url, init) => { const b = JSON.parse(init.body); if (b.method === "eth_getLogs") throw new TypeError("Failed to fetch"); return answer(b); }, sameOriginBase: "" }), /Failed to fetch/);
  const route = await readFile(new URL("../app/api/revoke/rpc/route.ts", import.meta.url), "utf8");
  assert.match(route, /notFromThisSite\(req\)/); assert.match(route, /fetchCache = "force-no-store"/); assert.match(route, /"cache-control": "no-store"/);
  assert.match(route, /Robinhood Chain is busy: too many requests\. Try again\./);
});
