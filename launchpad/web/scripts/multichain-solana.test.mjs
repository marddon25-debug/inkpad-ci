// lib/multichain/solana.ts, the Solana member of a multi-chain route. The account fixtures are NOT hand-made: they are
// what Hyperlane's real programs (the pinned synthetic build + devnet's Mailbox / IGP / ISM / Token-2022) left behind in
// the litesvm rehearsal (contracts/solana/hyperlane_warp/tests/rehearsal.rs), which replays the transactions this module
// builds. So "checkSolanaMember returns no problem" here means: on what the real chain produces.
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const S = await import("../lib/multichain/solana.ts");
const C = await import("../lib/multichain/core.ts");
const G = await import("../lib/generated/uniWarpHub.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");
const { compileTx, txWireBytes } = await import("../lib/sol/padSol.ts");
const { address } = await import("@solana/kit");

const fx = (n) => JSON.parse(readFileSync(new URL(`./fixtures/multichain-solana/${n}.json`, import.meta.url), "utf8"));
const raw = (a) => (a ? { owner: address(a.owner), lamports: BigInt(a.lamports), executable: a.executable, data: Buffer.from(a.data, "base64") } : null);
const sha = (b) => createHash("sha256").update(b).digest("hex");

function snapshot(f) {
  const programData = raw(f.accounts.programData);
  return {
    program: raw(f.accounts.program), programData, token: raw(f.accounts.token), mint: raw(f.accounts.mint),
    codeSha256: programData ? sha(programData.data.subarray(S.PROGRAMDATA_HEADER, S.PROGRAMDATA_HEADER + S.SYNTHETIC_SO.size)) : null,
  };
}
function expected(f) {
  return {
    net: S.SOLANA_WARP.testnet, program: address(f.plan.program),
    pdas: Object.fromEntries(Object.entries(f.plan.pdas).map(([k, v]) => [k, address(v)])),
    name: "Hub Home", symbol: "HUBH", evmDecimals: 18,
    members: f.plan.members.map((m) => ({ domain: m.domain, router: Buffer.from(m.router, "hex"), gas: BigInt(m.gas) })),
  };
}
const clone = (s) => ({ ...s, program: s.program && { ...s.program, data: Buffer.from(s.program.data) }, programData: s.programData && { ...s.programData, data: Buffer.from(s.programData.data) }, token: s.token && { ...s.token, data: Buffer.from(s.token.data) }, mint: s.mint && { ...s.mint, data: Buffer.from(s.mint.data) } });

test("the served program is the pinned Hyperlane build", () => {
  const so = readFileSync(new URL(`../public/hyperlane/${S.SYNTHETIC_SO.file}`, import.meta.url));
  assert.equal(so.length, S.SYNTHETIC_SO.size);
  assert.equal(sha(so), S.SYNTHETIC_SO.sha256);
  assert.ok(S.SYNTHETIC_SO.file.includes(S.SYNTHETIC_SO.sha256.slice(0, 8)), "the file name carries the hash (cache-busting)");
});

test("a member the real programs set up passes every check", () => {
  for (const n of ["after-setup", "after-inbound"]) {
    const f = fx(n);
    assert.deepEqual(S.checkSolanaMember(snapshot(f), expected(f)), [], n);
  }
});

test("the decoders read what the programs wrote", () => {
  const f = fx("after-setup");
  const t = S.decodeWarpToken(raw(f.accounts.token).data);
  assert.equal(t.owner, null);
  assert.equal(t.ism, null);
  assert.equal(t.decimals, 9);
  assert.equal(t.remoteDecimals, 18);
  assert.equal(t.routers.size, 3);
  assert.equal(t.gas.get(421614), S.SOLANA_GAS_TO_HOME);
  assert.equal(t.gas.get(84532), S.SOLANA_GAS_TO_REMOTE);
  const m = S.decodeMint2022(raw(f.accounts.mint).data);
  assert.equal(m.mintAuthority, f.plan.pdas.mint);
  assert.equal(m.freezeAuthority, null);
  assert.deepEqual(m.extensions, [18, 19]);
  assert.deepEqual(m.pointer, { authority: null, metadata: f.plan.pdas.mint });
  assert.equal(m.metadata.updateAuthority, null);
  assert.equal(m.metadata.name, "Hub Home");
  assert.equal(S.decodeProgramData(raw(f.accounts.programData).data).authority, null);
  assert.equal(S.decodeMint2022(raw(fx("after-inbound").accounts.mint).data).supply, 10_000_000_001n);
});

test("every way a member can be unsafe is named", () => {
  const f = fx("after-setup");
  const base = snapshot(f);
  const e = expected(f);
  const has = (s, re) => assert.ok(S.checkSolanaMember(s, e).some((p) => re.test(p)), `expected ${re}: ${S.checkSolanaMember(s, e).join(" | ")}`);

  let s = clone(base); s.programData.data[12] = 1; s.programData.data.set(Buffer.alloc(32, 9), 13); has(s, /can still be upgraded/);
  s = clone(base); s.codeSha256 = "00".repeat(32); has(s, /not Hyperlane's pinned build/);
  s = clone(base); s.program = null; has(s, /not deployed/);
  s = clone(base); s.mint.data.set(Buffer.alloc(32, 5), 4); has(s, /other than the program can mint/);
  s = clone(base); s.mint.data[46] = 1; s.mint.data.set(Buffer.alloc(32, 5), 50); has(s, /freeze/);
  // token owner: rebuild the token account with owner = Some(key)
  const t = raw(f.accounts.token).data;
  const ownerAt = 1 + 1 + 32 + 32 + 1 + 1 + 1;
  s = clone(base); s.token.data = Buffer.concat([t.subarray(0, ownerAt), Buffer.from([1]), Buffer.alloc(32, 3), t.subarray(ownerAt + 1)]); has(s, /still has an owner/);
  // a route the program does not match: one member short / a different router / different gas
  assert.ok(S.checkSolanaMember(base, { ...e, members: e.members.slice(1) }).some((p) => /enrolls 3 chains; the route has 2/.test(p)));
  const other = e.members.map((m, i) => (i === 0 ? { ...m, router: Buffer.alloc(32, 1) } : m));
  assert.ok(S.checkSolanaMember(base, { ...e, members: other }).some((p) => /router for chain/.test(p)));
  assert.ok(S.checkSolanaMember(base, { ...e, members: e.members.map((m) => ({ ...m, gas: m.gas + 1n })) }).some((p) => /Delivery gas/.test(p)));
  assert.ok(S.checkSolanaMember(base, { ...e, name: "Other" }).some((p) => /name or symbol/.test(p)));
  assert.ok(S.checkSolanaMember(base, { ...e, net: S.SOLANA_WARP.mainnet }).some((p) => /another Hyperlane mailbox/.test(p)));
});

test("the Solana dispatch decodes to the message the EVM side receives", async () => {
  const d = fx("dispatched");
  const { message } = S.dispatchedMessage(Buffer.from(d.data, "base64"));
  const { keccak256 } = await import("viem");
  assert.equal(keccak256(message).slice(2), d.messageId);
  assert.equal(message[0], 3);
});

test("setup transactions fit Solana's 1232-byte limit for the largest route", async () => {
  const kit = await import("@solana/kit");
  const k = async (n) => kit.getAddressFromPublicKey((await kit.createKeyPairFromPrivateKeyBytes(new Uint8Array(32).fill(n))).publicKey);
  const [creator, writer, buffer, program] = await Promise.all([k(1), k(2), k(3), k(4)]);
  const members = Array.from({ length: 15 }, (_, i) => ({ domain: 1000 + i, router: new Uint8Array(32).fill(i + 1), gas: 250_000n }));
  const plan = await S.solanaSetupPlan({ net: S.SOLANA_WARP.mainnet, program, creator, writer, buffer, name: "A".repeat(32), symbol: "B".repeat(10), evmDecimals: 18, members });
  const life = { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0n };
  for (const t of [plan.fundWriter, plan.createBuffer, plan.deploy(123n), ...plan.setup]) {
    const n = txWireBytes(compileTx(t.feePayer, t.instructions, life)).length;
    assert.ok(n <= 1232, `${t.label}: ${n} bytes`);
  }
  const w = txWireBytes(compileTx(writer, [plan.write(0, new Uint8Array(S.WRITE_CHUNK))], life)).length;
  assert.ok(w <= 1232 && w > 1200, `write tx uses the budget: ${w} bytes`);
  assert.equal(plan.setup.length, 1 + 2 + 1, "init, two enroll batches (8 + 7), finalize");
});

test("amounts: what Solana can hold and the dust rule", () => {
  assert.equal(S.localDecimals(18), 9);
  assert.equal(S.localDecimals(6), 6);
  assert.equal(S.solanaStep(18), 10n ** 9n);
  assert.equal(S.solanaStep(6), 1n);
  assert.equal(S.maxToSolana(18), S.U64_MAX * 10n ** 9n);
});

test("cost: the program's rent dominates and matches what the chain charged", () => {
  const c = S.solanaSetupCost({ members: 3, name: "Hub Home", symbol: "HUBH" });
  assert.equal(c.writes, Math.ceil(S.SYNTHETIC_SO.size / S.WRITE_CHUNK));
  // getMinimumBalanceForRentExemption(402,901) on mainnet AND devnet, 2026-10-29
  assert.equal(S.rentExempt(S.PROGRAMDATA_HEADER + S.SYNTHETIC_SO.size), 2_047_387_320n);
  assert.equal(S.rentExempt(0), 650_240n);
  // live devnet run (scripts/multichain-solana-devnet.mjs, program BVzgUhB9…): the creator went from 5 SOL to
  // 2.90998998 after setup + one Solana->Base move (3,012,460 lamports); the setup includes ~200 extra writes resent
  // after an HTTP 429 cut the first attempt short, so the estimate sits just under it
  const measured = 5_000_000_000n - 2_909_989_980n - 3_012_460n;
  assert.ok(c.total <= measured && measured - c.total < 2_000_000n, `estimate ${c.total} vs live ${measured}`);
  assert.ok(c.fees < 3_000_000n);
});

test("the route's members as the Solana program enrolls them", () => {
  const sol = S.SOLANA_WARP.testnet;
  const token = { home: 421614, token: "0xedad2a2b3e5e685f5ad2fa80a210eb8ed753d9c9", name: "Hub Home", symbol: "HUBH", decimals: 18, deployer: "0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72" };
  const f = fx("after-setup");
  const spec = C.buildSpec(token, [421614, 11155420, 84532], [{ domain: sol.domain, router: S.programRouter(address(f.plan.program)), gas: S.GAS_TO_SOLANA }], G.HUB_TESTNET_CHAINS.map((c) => c.domain));
  const routers = C.hubRouterAddresses(spec, G.HUB_TESTNET_CHAINS, G.HUB_TESTNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
  const members = S.solanaMembers(spec, routers);
  assert.deepEqual(members.map((m) => S.hex(m.router)), f.plan.members.map((m) => m.router), "the routers the rehearsal enrolled are the hub's");
  assert.equal(members.find((m) => m.domain === 421614).gas, S.SOLANA_GAS_TO_HOME);
  assert.throws(() => S.solanaMembers({ home: 1, evm: [1] }, {}), /no router/);
});

test("the devnet IGP snapshot prices exactly the chains SOLANA_IGP_MISSING leaves out", () => {
  const snap = JSON.parse(readFileSync(new URL("../../contracts/solana/hyperlane_warp/tests/fixtures/devnet-accounts.json", import.meta.url), "utf8"));
  const d = Buffer.from(snap.accounts.igp.data, "base64");
  assert.equal(d.subarray(1, 9).toString(), "IGP_____");
  let p = 1 + 8 + 1 + 32; if (d[p++]) p += 32; p += 32;
  const priced = new Set();
  for (let i = 0, n = d.readUInt32LE(p), q = (p += 4); i < n; i++) { priced.add(d.readUInt32LE(p)); p += 4 + 1 + 33; void q; }
  for (const dom of [97, 84532, 421614, 11155111, 11155420]) assert.equal(S.solanaCanSendTo("testnet", dom), priced.has(dom), `domain ${dom}`);
  assert.equal(S.solanaRouteProblem("testnet", [11155420, 97]) !== null, true);
  assert.equal(S.solanaRouteProblem("testnet", [11155420, 421614]), null);
  assert.ok(S.solanaRouteProblem("mainnet", [5042, 4663]), "an Arc + Robinhood route: Solana could not send anywhere");
  assert.equal(S.solanaRouteProblem("mainnet", [5042, 8453]), null);
});

test("supply cap: copies minted before home is on are unbacked; never more than is locked", () => {
  const f = fx("after-inbound"); // 10e9 + 1 copies minted through the Mailbox
  const s = snapshot(f), e = expected(f);
  assert.ok(S.checkSolanaMember(s, e, { supplyCap: 0n }).some((p) => /nothing locked behind them/.test(p)));
  assert.ok(S.checkSolanaMember(s, e, { supplyCap: 10_000_000_000n }).some((p) => /More copies exist on Solana/.test(p)));
  assert.deepEqual(S.checkSolanaMember(s, e, { supplyCap: 10_000_000_001n }), []);
  assert.deepEqual(S.checkSolanaMember(snapshot(fx("after-setup")), expected(fx("after-setup")), { supplyCap: 0n }), []);
});

test("stage ready: the creator may still hold owner + upgrade, nobody else; routers optional only on request", () => {
  const f = fx("after-setup");
  const base = snapshot(f), e = expected(f);
  const creator = address(f.plan.pdas.mint); // any key works as "the creator" for the comparison
  const t = raw(f.accounts.token).data;
  const ownerAt = 1 + 1 + 32 + 32 + 1 + 1 + 1;
  const withOwner = (k) => ({ ...base, token: { ...base.token, data: Buffer.concat([t.subarray(0, ownerAt), Buffer.from([1]), Buffer.from(S.keyBytes(k)), t.subarray(ownerAt + 1)]) } });
  assert.deepEqual(S.checkSolanaMember(withOwner(creator), e, { stage: "ready", creator }), []);
  assert.ok(S.checkSolanaMember(withOwner(creator), e).some((p) => /still has an owner/.test(p)), "final stage refuses it");
  const stranger = address(f.plan.program);
  assert.ok(S.checkSolanaMember(withOwner(stranger), e, { stage: "ready", creator }).some((p) => /still has an owner/.test(p)));
  assert.ok(S.checkSolanaMember(base, { ...e, members: e.members.slice(1) }, { stage: "ready", creator }).length > 0);
  assert.deepEqual(S.checkSolanaMember(base, { ...e, members: [] }, { stage: "ready", creator, routers: false }), []);
});

test("rollout: Solana is turned on first, then home; its seed and pool come after every route", async () => {
  const R = await import("../lib/multichain/rollout.ts");
  const f = fx("after-setup");
  const spec = { ...f.plan.spec, ext: f.plan.spec.ext.map((m) => ({ ...m, gas: BigInt(m.gas) })) };
  const sol = spec.ext[0].domain;
  let r = R.newRollout(spec, "testnet", 1, { [sol]: 100, 84532: 100 });
  assert.equal(r.steps[0].domain, sol);
  assert.equal(r.steps[1].domain, spec.home);
  assert.deepEqual(R.nextAction(r), { domain: sol, kind: "route" });
  r = R.setStep(r, sol, { state: "live" });
  assert.deepEqual(R.nextAction(r), { domain: spec.home, kind: "route" });
  for (const d of spec.evm) r = R.setStep(r, d, { state: "live" });
  assert.deepEqual(R.nextAction(r), { domain: sol, kind: "move" }, "the Solana seed after every route is on");
});

test("the pool: one transaction under the size limit, priced at home, decoders", async () => {
  const P = await import("../lib/multichain/solanaPool.ts");
  const kit = await import("@solana/kit");
  const k = async (n) => kit.getAddressFromPublicKey((await kit.createKeyPairFromPrivateKeyBytes(new Uint8Array(32).fill(n))).publicKey);
  const [creator, mint] = await Promise.all([k(9), k(10)]);
  for (const net of ["mainnet", "testnet"]) {
    const c = P.CPMM[net];
    const s = await P.cpmmSeedIxs({ net: c, config: c.configs[0].address, creator, copyMint: mint, tokens: 1n, lamports: 1n });
    const n = txWireBytes(compileTx(creator, s.instructions, { blockhash: "11111111111111111111111111111111", lastValidBlockHeight: 0n })).length;
    assert.ok(n <= 1232, `${net} seed tx ${n} bytes`);
  }
  const a = P.seedAmounts(500, 0.002, 200, 9); // $500 a side, token $0.002, SOL $200
  assert.equal(a.tokens, 250_000n * 10n ** 9n);
  assert.equal(a.lamports, 2_500_000_000n);
  assert.equal(P.cpmmPriceUsd(a.tokens, a.lamports, 9, 200).toFixed(6), "0.002000");
  assert.equal(P.lamportsFor(a.tokens, 9, 0.002, 200), a.lamports);
  const pool = JSON.parse(readFileSync(new URL("./fixtures/multichain-solana/pool.json", import.meta.url), "utf8"));
  assert.ok(P.CPMM_ACCOUNTS_RENT >= BigInt(pool.accountsRent), "the rent budget covers what Raydium's program took");
});

test("regression: a front-runner's pre-mint handed to the creator is refused at every stage", () => {
  const f = fx("premint"); // written by the litesvm rehearsal: attacker inited, minted 1e15 to himself, handed over
  const s = snapshot(f), e = expected(f);
  // what the runner checks before the configure prompt on a token it did not init, and again before giving up control
  const t = S.decodeWarpToken(raw(f.accounts.token).data);
  const ready = S.checkSolanaMember(s, e, { stage: "ready", creator: t.owner, supplyCap: 0n, routers: false });
  assert.ok(ready.some((p) => /nothing locked behind them/.test(p)), ready.join(" | "));
  // and what the panel shows everyone afterwards
  assert.ok(S.checkSolanaMember(s, e, { supplyCap: 0n }).some((p) => /nothing locked behind them/.test(p)));
});

test("regression: every earlier failure has its guard", () => {
  // 1. the writer key fell below rent-exempt at write 222 (InsufficientFundsForRent): it now keeps its own minimum
  assert.ok(S.writerFunding() >= S.rentExempt(S.BUFFER_HEADER + S.SYNTHETIC_SO.size) + S.rentExempt(0) + BigInt(Math.ceil(S.SYNTHETIC_SO.size / S.WRITE_CHUNK)) * 5_000n);
  // 2. Solana -> OP Sepolia / Arc / Robinhood revert at PayForGas: never offered
  for (const [net, d] of [["testnet", 11155420], ["testnet", 97], ["mainnet", 5042], ["mainnet", 4663]]) assert.equal(S.solanaCanSendTo(net, d), false);
  // 3. moving out ran out of compute on mainnet's OverheadIgp: the move carries a 400k limit (tests/mainnet.rs measures 254-266k)
  return (async () => {
    const kit = await import("@solana/kit");
    const k = async (n) => kit.getAddressFromPublicKey((await kit.createKeyPairFromPrivateKeyBytes(new Uint8Array(32).fill(n))).publicKey);
    const ixs = await S.transferOutIxs(await k(1), S.SOLANA_WARP.mainnet, await k(2), await k(3), 1, new Uint8Array(32), 1n);
    assert.equal(ixs[0].programAddress, S.COMPUTE_BUDGET);
    assert.equal(new DataView(ixs[0].data.buffer, ixs[0].data.byteOffset).getUint32(1, true), 400_000);
    // 4. dust on the writer blocked the deploy: the deploy no longer sweeps (the page sweeps in its own transaction)
    const plan = await S.solanaSetupPlan({ net: S.SOLANA_WARP.testnet, program: await k(4), creator: await k(5), writer: await k(6), buffer: await k(7), name: "A", symbol: "A", evmDecimals: 18, members: [{ domain: 421614, router: new Uint8Array(32).fill(1), gas: 1n }] });
    assert.equal(plan.deploy(0n).instructions.length, 3, "buffer authority, program account, deploy: no sweep");
  })();
});

test("regression: a rate-limited RPC (HTTP 429 mid-write in the live devnet run) is retried, a program error is not", async () => {
  register(new URL("./ts-esm-hook.mjs", import.meta.url));
  const M = await import("../lib/client/multichainSolana.ts");
  const { SolRpcError } = await import("../lib/sol/padSol.ts");
  let n = 0;
  const flaky = { url: "x", getLatestBlockhash: async () => { if (++n < 4) throw new SolRpcError("getLatestBlockhash: HTTP 429", 429, null); return { blockhash: "b", lastValidBlockHeight: 1n }; } };
  const r = M.resilientRpc(flaky, { baseMs: 1 });
  assert.deepEqual(await r.getLatestBlockhash(), { blockhash: "b", lastValidBlockHeight: 1n });
  assert.equal(n, 4, "three 429s, then the answer");
  let m = 0;
  const failing = { send: async () => { m++; throw new SolRpcError("Transaction simulation failed", -32002, { err: "x" }); } };
  await assert.rejects(M.resilientRpc(failing, { baseMs: 1 }).send(), /simulation failed/);
  assert.equal(m, 1, "a refused transaction is not resent");
  let k = 0;
  const down = { getBalance: async () => { k++; throw new SolRpcError("getBalance: HTTP 429", 429, null); } };
  await assert.rejects(M.resilientRpc(down, { baseMs: 1, tries: 3 }).getBalance(), /429/);
  assert.equal(k, 3, "gives up after its tries");
});
