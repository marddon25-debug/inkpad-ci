// The bulk mover's chain list and route planner (lib/bulk/chains.ts, lib/bulk/route.ts). No network, no funds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";

register(new URL("./alias-hook.mjs", import.meta.url));
const C = await import("../lib/bulk/chains.ts");
const R = await import("../lib/bulk/route.ts");

const sol = C.bulkChain("solana"), arc = C.bulkChain("arc"), base = C.bulkChain("bas"), eth = C.bulkChain("eth");
const evm = (n) => `0x${n.toString(16).padStart(40, "0")}`;

test("chains: Solana, Arc and every Circle EVM chain, each with a unique domain", () => {
  assert.equal(C.BULK_CHAINS[0].key, "solana");
  assert.equal(C.BULK_CHAINS[1].key, "arc");
  assert.ok(C.BULK_CHAINS.length >= 20);
  assert.equal(new Set(C.BULK_CHAINS.map((c) => c.domain)).size, C.BULK_CHAINS.length, "one chain per Circle domain");
  assert.deepEqual([sol.domain, arc.domain, base.domain, eth.domain], [5, 26, 6, 0]);
  assert.equal(C.BULK_CHAINS[2].key, "eth", "popular chains first");
  for (const c of C.BULK_CHAINS) if (c.family === "evm") { assert.ok(c.chainId && c.usdc, c.key); assert.match(c.rpc, /^https:\/\//); }
  assert.ok(arc.gasInUsdc && !base.gasInUsdc);
  assert.ok(C.BULK_RPC_ORIGINS.includes("https://solana-rpc.publicnode.com") && C.BULK_RPC_ORIGINS.includes("https://mainnet.base.org"));
});

test("within-one-chain extras: real EVM chains, not Circle domains, BNB's USDC is 18 dp, Robinhood is coin-only", () => {
  assert.ok(C.LOCAL_CHAINS.length >= 9);
  for (const c of C.LOCAL_CHAINS) { assert.equal(c.localOnly, true, c.key); assert.ok(c.chainId > 0 && c.domain < 0, c.key); assert.ok(!C.BULK_CHAINS.some((x) => x.key === c.key), c.key); }
  assert.equal(C.bulkChain("bsc").usdcDecimals, 18);
  assert.equal(C.bulkChain("robinhood").usdc, null);
  assert.equal(C.WITHIN_CHAINS.length, C.BULK_CHAINS.length + C.LOCAL_CHAINS.length);
});

test("the /tools CSP lets the mover reach every chain's RPC", async () => {
  const { readFile } = await import("node:fs/promises");
  const cfg = await readFile(new URL("../next.config.js", import.meta.url), "utf8");
  for (const o of C.BULK_RPC_ORIGINS) assert.ok(cfg.includes(o + " ") || cfg.includes(o + '"'), `${o} missing from the /tools connect-src`);
});

test("route: between chains every recipient gets its own wallet-to-wallet Circle transfer (no hub), to Arc too", () => {
  const to = [evm(1), evm(2), evm(3)];
  const arcRun = R.planRoute({ from: sol, to: arc, senders: ["me"], recipients: to, sizing: { kind: "same", amount: 5_000_000n }, oneSender: true });
  assert.equal(arcRun.shape, "one-many"); assert.equal(arcRun.strategy, "direct"); assert.deepEqual(arcRun.legs.map((l) => [l.from, l.to]), to.map((t) => ["me", t]));
  const direct = R.planRoute({ from: sol, to: base, senders: ["me"], recipients: to, sizing: { kind: "same", amount: 5_000_000n }, oneSender: true });
  assert.equal(direct.strategy, "direct");
  assert.deepEqual(direct.legs.map((l) => l.deliver), [5_000_000n, 5_000_000n, 5_000_000n]);
});

test("route: many → many pairs #k → #k, extra senders wrap round the recipients, extra recipients are named; many → one sends everyone to the one", () => {
  const p = R.planRoute({ from: base, to: arc, senders: [evm(1), evm(2), evm(3)], recipients: [evm(9), evm(8)], sizing: { kind: "all" }, oneSender: false });
  assert.equal(p.shape, "many-many");
  assert.deepEqual(p.legs.map((l) => [l.from, l.to, l.deliver]), [[evm(1), evm(9), null], [evm(2), evm(8), null], [evm(3), evm(9), null]]);
  assert.deepEqual(p.skipped, []);
  const fewer = R.planRoute({ from: base, to: arc, senders: [evm(1)], recipients: [evm(9), evm(8)], sizing: { kind: "all" }, oneSender: false });
  assert.deepEqual(fewer.legs.map((l) => [l.from, l.to]), [[evm(1), evm(9)]]);
  assert.deepEqual(fewer.skipped.map((s) => s.wallet), [evm(8)]);
  const one = R.planRoute({ from: eth, to: sol, senders: [evm(1), evm(2)], recipients: ["9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"], sizing: { kind: "all" }, oneSender: false });
  assert.equal(one.shape, "many-one"); assert.equal(one.legs.length, 2); assert.equal(one.strategy, "direct");
});

test("route: refusals", () => {
  const base1 = { from: base, to: arc, senders: [evm(1)], recipients: [evm(2)], sizing: { kind: "same", amount: 1n }, oneSender: true };
  assert.equal(R.planRoute({ ...base1, to: base }).strategy, "local", "same chain: plain transfers");
  assert.throws(() => R.planRoute({ ...base1, recipients: [evm(2), evm(2).toUpperCase().replace("0X", "0x")] }), /listed twice/);
  assert.throws(() => R.planRoute({ ...base1, recipients: [] }), /who receives/);
  assert.throws(() => R.planRoute({ ...base1, sizing: { kind: "all" } }), /Everything/);
  assert.throws(() => R.planRoute({ ...base1, recipients: Array.from({ length: 201 }, (_, i) => evm(i + 10)) }), /200/);
});

test("amounts: a forwarded leg delivers exactly what was asked; a whole-balance leg keeps Circle's fee out of it", () => {
  const { burn, maxFee } = R.legBurn(5_000_000n, 1, 53_528n);
  assert.ok(burn - maxFee >= 5_000_000n && burn - maxFee <= 5_000_002n);
  const w = R.wholeLeg(10_000_000n, 1.3, 53_528n);
  assert.equal(w.burn, 10_000_000n); assert.equal(w.deliver, 10_000_000n - w.maxFee);
  assert.equal(R.wholeLeg(50_000n, 1, 53_528n), null, "below Circle's fee: nothing to send");
  assert.equal(R.runFee(100_000_000n), 1_000_000n, "1%");
});

test("routing wallet: one per chain, derived, never an Arc or Solana wallet key", async () => {
  const P = await import("../lib/solarc/plan.ts");
  const seed = "0x" + "ab".repeat(32);
  assert.equal(R.stageKeyAt(seed, "bas"), R.stageKeyAt(seed, "bas"));
  assert.notEqual(R.stageKeyAt(seed, "bas"), R.stageKeyAt(seed, "eth"));
  for (let i = 0; i < 50; i++) assert.notEqual(R.stageKeyAt(seed, "bas"), P.arcKeyAt(seed, i));
});

test("any-token instructions: same account as the USDC helper, transferChecked layout, Token-2022 aware", async () => {
  const T = await import("../lib/solarc/tokenIx.ts");
  const S = await import("../lib/solarc/solCctp.ts");
  const owner = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin", other = "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe";
  assert.equal(await T.ataOf(owner, S.SOLANA_USDC_MINT, T.SPL_TOKEN), await S.usdcAta(owner), "USDC through the generic path = the USDC helper");
  assert.notEqual(await T.ataOf(owner, S.SOLANA_USDC_MINT, T.TOKEN_2022), await S.usdcAta(owner), "the program is part of the address");
  const ix = await T.tokenTransferIx(owner, other, S.SOLANA_USDC_MINT, T.SPL_TOKEN, 1_500_000n, 6);
  assert.deepEqual([...ix.data], [12, 0x60, 0xe3, 0x16, 0, 0, 0, 0, 0, 6], "transferChecked: tag 12, u64 LE amount, decimals");
  assert.equal(ix.accounts.length, 4);
  const usdcIx = await S.usdcTransferIx(owner, other, 1_500_000n);
  assert.deepEqual([...ix.data], [...usdcIx.data], "same bytes as the USDC transfer");
  const create = await T.createAtaIx(owner, other, S.SOLANA_USDC_MINT, T.SPL_TOKEN);
  assert.deepEqual([...create.data], [1], "idempotent create");
});

test("owner wallets pay no UniPad fee on bulk runs; everyone else pays 1%", async () => {
  const F = await import("../lib/bulk/feeFree.ts");
  const P = await import("../lib/solarc/plan.ts");
  assert.ok(F.isFeeFree("0xa6274c9b22c127143b201294eddc51c344444444"), "owner EVM, any case");
  assert.ok(F.isFeeFree(null, "GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe"), "owner Solana");
  assert.ok(!F.isFeeFree("Crvx5dAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgjMo", evm(7), undefined));
  assert.equal(F.feeBpsFor(evm(7)), P.SOLARC_FEE_BPS);
  assert.equal(F.feeBpsFor("GvTGoGupJyEEVyM1LgieXuc5hD7g6bDRTWxMafx9DhTe"), 0);
  assert.equal(F.feeBpsFor("2e1RZT4YMtwH2Jnzm8dNduM9MyCCiNo6Qnmut7GjiUE1"), 0, "owner Phantom");
  assert.equal(R.runFee(100_000_000n), 1_000_000n);
  assert.equal(R.runFee(100_000_000n, 0), 0n);
  assert.equal(P.planSolToArc([{ to: evm(1), amount: 5_000_000n }], evm(2), 0).fee, 0n);
});

test("airdrop lists: every proof verifies like OpenZeppelin MerkleProof, and the packed list round-trips", async () => {
  const M = await import("../lib/tools/merkle.ts");
  const { keccak256, concat } = await import("viem");
  const verify = (proof, root, leaf) => proof.reduce((h, p) => (BigInt(h) < BigInt(p) ? keccak256(concat([h, p])) : keccak256(concat([p, h]))), leaf) === root;
  for (const n of [1, 2, 3, 7, 8, 37]) {
    const list = Array.from({ length: n }, (_, i) => ({ account: evm(i + 11), amount: BigInt(i + 1) * 10n ** 18n }));
    const root = M.merkleRoot(list);
    for (let i = 0; i < n; i++) assert.ok(verify(M.merkleProof(list, i), root, M.leafOf(i, list[i])), `n=${n} i=${i}`);
    assert.ok(!verify(M.merkleProof(list, 0), root, M.leafOf(0, { ...list[0], amount: list[0].amount + 1n })), "a changed amount fails");
    assert.deepEqual(M.unpackList(M.packList(list)), list.map((d) => ({ ...d, account: d.account.toLowerCase() })));
  }
});

test("tools catalog: every in-page tool has a screen, links are UniPad pages, ids unique", async () => {
  const { TOOLS } = await import("../lib/tools/catalog.ts");
  const fs = await import("node:fs");
  const hub = fs.readFileSync(new URL("../components/tools/ToolsHub.tsx", import.meta.url), "utf8");
  assert.equal(new Set(TOOLS.map((t) => t.id)).size, TOOLS.length);
  for (const t of TOOLS) {
    if (t.href) assert.match(t.href, /^\/[a-z]/, t.id);
    else assert.ok(hub.includes(`case "${t.id}":`), `${t.id} has no screen`);
    assert.ok(!/—/.test(`${t.name}${t.desc}${(t.steps ?? []).join("")}${(t.faq ?? []).flat().join("")}`), `${t.id}: no em dashes in UniPad copy`);
  }
  for (const page of TOOLS.filter((t) => t.href)) assert.ok(fs.existsSync(new URL(`../app/(site)${page.href}/page.tsx`, import.meta.url)), `${page.href} exists`);
});

// ── audit 2026-11-02 (bundle-tools-1/2/5) ──
test("pasted list lines: thousands separators read right, extra values refused", async () => {
  const { splitListLine } = await import("../lib/tools/listLine.ts");
  assert.deepEqual(splitListLine("0xabc, 1,000", 1), ["0xabc", "1000"]);
  assert.deepEqual(splitListLine("0xabc\t2,500.50", 1), ["0xabc", "2500.50"]);
  assert.deepEqual(splitListLine("0xabc;7.5", 1), ["0xabc", "7.5"]);
  assert.deepEqual(splitListLine("0xabc 1000", 1), ["0xabc", "1000"]);
  assert.deepEqual(splitListLine("0xabc", 1), ["0xabc", undefined]);
  assert.deepEqual(splitListLine("0xabc,", 1), ["0xabc", undefined]);
  assert.throws(() => splitListLine("0xabc, 1, 000", 3), /Line 3/);
  assert.throws(() => splitListLine("0xabc 5 6", 2), /not one amount/);
});

test("Arc 'Everything' keeps its own gas back (Arc gas is USDC)", async () => {
  const B = await import("../lib/bulk/gas.ts");
  for (const gp of [20_000_000_000n, 160_000_000_000n, 1_000_000_000_000n]) {
    const keep = B.arcGasKeep(gp); // 6 dp
    const need = B.gasNeed(gp, 1, true); // 18 dp
    assert.ok(keep * 10n ** 12n >= need, "reserve covers approve + burn + fee transfer");
    assert.ok(keep * 10n ** 12n - need < 10n ** 12n, "rounded up by less than one micro-USDC");
    // a wallet holding 10 USDC sends at most 10 - keep, so gas is always left
    const bal = 10_000_000n;
    assert.ok((bal - keep) * 10n ** 12n + need <= bal * 10n ** 12n);
  }
});

test("Collect: a smart-account destination gets more than 21,000 gas", async (t) => {
  const { coinGasTo } = await import("../lib/bulk/gas.ts");
  const { createPublicClient, http } = await import("viem");
  const pub = createPublicClient({ transport: http("https://arc-mainnet.drpc.org") });
  const from = "0x000000000000000000000000000000000000dEaD";
  let smart, plain;
  try {
    smart = await coinGasTo(pub, from, "0xa6274c9b22C127143B201294EDdc51C344444444"); // 7702 wallet
    plain = await coinGasTo(pub, from, "0x1111111111111111111111111111111111111111");
  } catch (e) { t.skip(`Arc RPC unreachable: ${e.message}`); return; }
  assert.equal(plain, 21_000n);
  // a node that cannot answer getCode: estimated, never assumed to be a plain wallet
  const flaky = { getCode: async () => { throw new Error("timeout"); }, estimateGas: async () => 21_220n };
  assert.equal(await coinGasTo(flaky, from, "0xa6274c9b22C127143B201294EDdc51C344444444"), 23_342n);
  assert.ok(smart > 21_220n, `7702 destination got ${smart}`);
});

// ── Elysium: transfers posted through the HyperEVM inbox (lib/client/inbox.ts) ──
test("inbox post: one tx is 0x04 ++ raw, a wave is one 0x03 batch, and it fits a HyperEVM block", async (t) => {
  const { inboxCall, INBOX_PER_POST } = await import("../lib/client/inbox.ts");
  const v = await import("viem");
  const { privateKeyToAccount, generatePrivateKey } = await import("viem/accounts");
  const INBOX = "0xce59f8b65ad41c9dae4c07a0571a39824bd92cff";
  const acct = privateKeyToAccount(generatePrivateKey());
  const raws = await Promise.all(Array.from({ length: INBOX_PER_POST }, (_, i) => acct.signTransaction({ chainId: 99901, type: "legacy", nonce: i, to: acct.address, value: 0n, gas: 21000n, gasPrice: 200000000n })));
  const one = inboxCall(INBOX, [raws[0]]);
  assert.equal(one.to, INBOX);
  assert.equal(one.data.slice(0, 10), "0xb75436bb", "sendL2Message selector");
  const [msg] = v.decodeFunctionData({ abi: v.parseAbi(["function sendL2Message(bytes)"]), data: one.data }).args;
  assert.equal(msg, v.concat(["0x04", raws[0]]), "kind 0x04 = one signed tx");
  const wave = inboxCall(INBOX, raws);
  assert.equal(wave.to, INBOX, "a wave is one sendL2Message");
  const [batch] = v.decodeFunctionData({ abi: v.parseAbi(["function sendL2Message(bytes)"]), data: wave.data }).args;
  assert.equal(batch.slice(0, 4), "0x03", "kind 0x03 = batch");
  // walk the batch: u64 big-endian length, then 0x04 ++ raw, for every tx in order
  let at = 1; const bytes = v.hexToBytes(batch);
  for (const raw of raws) {
    const len = Number(new DataView(bytes.buffer, bytes.byteOffset + at, 8).getBigUint64(0));
    assert.equal(v.bytesToHex(bytes.slice(at + 8, at + 8 + len)), v.concat(["0x04", raw]));
    at += 8 + len;
  }
  assert.equal(at, bytes.length, "nothing after the last tx");
  const pub = v.createPublicClient({ transport: v.http("https://rpc.hyperliquid.xyz/evm") });
  let gas;
  try { gas = await pub.estimateGas({ account: "0xa6274c9b22C127143B201294EDdc51C344444444", to: wave.to, data: wave.data }); }
  catch (e) { t.skip(`HyperEVM RPC unreachable: ${e.shortMessage ?? e.message}`); return; }
  assert.ok(gas < 3_000_000n, `a wave of ${INBOX_PER_POST} needs ${gas} gas; HyperEVM blocks hold 3M`);
});
