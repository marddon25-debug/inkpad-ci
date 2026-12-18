#!/usr/bin/env node
// REHEARSE THE /owner SOLANA DEPLOY, with the card's own engine (lib/sol/programDeploy.ts) and throwaway keys made
// in this process: costs -> open the buffer -> upload -> read back -> deploy -> InitializeConfig -> checks ->
// the anti-snipe smoke test on the deployed program (99.9% for 10 minutes taken in SOL, a tax-exempt whitelist,
// sells never taxed) -> the upgrade-authority options (hand to another key; make immutable) -> buffer recovery.
//
//   solana-test-validator --reset --quiet &            # a local validator (unlimited faucet), or:
//   RPC_URL=https://api.devnet.solana.com node --experimental-strip-types scripts/sol-program-deploy-rehearsal.mjs
//
// REFUSES mainnet (genesis hash). Needs about 2.7 SOL from the cluster's faucet for the throwaway payer.
import { register } from "node:module";
import { readFileSync } from "node:fs";
import { generateKeyPair, getAddressFromPublicKey } from "@solana/kit";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const D = await import("../lib/sol/programDeploy.ts");
const S = await import("../lib/sol/padSol.ts");

const RPC = process.env.RPC_URL || "http://127.0.0.1:8899";
const MAINNET_GENESIS = "5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d";
const raw = async (method, params = []) => (await (await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json());
const genesis = (await raw("getGenesisHash")).result;
if (!genesis || genesis === MAINNET_GENESIS) throw new Error("This is mainnet (or no RPC). The rehearsal runs on a local validator, devnet or testnet only.");
const log = (...a) => console.log(...a);
const sol = (l) => (Number(l) / 1e9).toFixed(6);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const so = new Uint8Array(readFileSync(new URL("../../contracts/solana/pad_launch/target/deploy/pad_launch.so", import.meta.url)));
const rpc = D.deployRpc(RPC);
const srpc = S.solRpc(RPC);
const newKey = async () => { const kp = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]); return { kp, address: await getAddressFromPublicKey(kp.publicKey) }; };
const signer = (kp) => (txs) => Promise.all(txs.map((t) => S.addKeyPairSignatures(t, [kp])));
const fund = async (address, lamports) => {
  for (let i = 0; i < 12 && (await rpc.balance(address)) < lamports; i++) {
    await rpc.airdrop(address, lamports > 2_000_000_000n ? 2_000_000_000n : lamports).catch((e) => log("  faucet:", String(e.message).slice(0, 80)));
    await sleep(1500);
  }
  if ((await rpc.balance(address)) < lamports) throw new Error(`FAUCET: could not fund ${address} with ${sol(lamports)} SOL on this cluster.`);
};
const run = async (payer, ixs, extra = [], programId) => {
  const lifetime = await srpc.getLatestBlockhash();
  const tx = await S.addKeyPairSignatures(S.compileTx(payer.address, ixs, lifetime), [payer.kp, ...extra]);
  return S.sendAndConfirm(srpc, tx, lifetime, programId);
};

log(`cluster genesis ${genesis}  program ${so.length} bytes`);
const owner = await newKey(), treasury = await newKey();
const costs = await D.deployCosts(rpc, so.length);
if (costs.programDataRent !== D.rentFor(D.PROGRAMDATA_META + so.length)) throw new Error("rent formula drifted from the cluster");
log(`COSTS  buffer rent ${sol(costs.bufferRent)} (returned at deploy)  program rent ${sol(costs.programDataRent + costs.programRent)}  writes ${costs.writes}  fees ~${sol(costs.fees)}`);
log(`       hold at least ${sol(costs.needAtOnce)} SOL to start; ${sol(costs.netCost)} SOL stays spent`);
await fund(owner.address, costs.needAtOnce + 2_000_000_000n);
const bal0 = await rpc.balance(owner.address);

// ── buffer recovery first: open a buffer, abandon it, get the rent back ──
{
  const k = await D.newDeployKeys();
  await D.openBuffer(rpc, owner.address, k, so.length, signer(owner.kp));
  const mid = await rpc.balance(owner.address);
  await D.closeBuffer(rpc, owner.address, await D.restoreKeys(await D.serializeKeys(k))); // through the saved form, as after a closed tab
  const back = (await rpc.balance(owner.address)) - mid;
  if (back < costs.bufferRent) throw new Error("closing the buffer did not return its rent");
  log(`RECOVERY  abandoned buffer closed with the saved keys: ${sol(back)} SOL back (rent ${sol(costs.bufferRent)})`);
}

// ── the deploy ──
const keys = await D.newDeployKeys();
const a = await D.addrsOf(keys);
const t0 = Date.now();
if ((await D.deployStatus(rpc, a, so)).stage !== "none") throw new Error("fresh keys must start at none");
await D.openBuffer(rpc, owner.address, keys, so.length, signer(owner.kp));
log(`1 OPEN    buffer ${a.buffer}`);
// interrupt the upload once on purpose: the second call must finish from what the chain already has
let interrupted = false;
await D.writeBuffer(rpc, keys, so, (d, t) => { if (!interrupted && d > t / 3) { interrupted = true; throw new Error("interrupt"); } }).catch((e) => { if (e.message !== "interrupt") throw e; });
const part = await D.deployStatus(rpc, a, so);
log(`2 WRITE   interrupted with ${costs.writes - part.missing.length}/${costs.writes} pieces on-chain; resuming`);
await D.writeBuffer(rpc, keys, so);
const written = await D.deployStatus(rpc, a, so);
if (written.stage !== "buffer-written") throw new Error("the buffer does not match the program");
log(`          uploaded and read back: ${costs.writes}/${costs.writes} pieces match`);
await D.deployProgram(rpc, owner.address, keys, so.length, signer(owner.kp));
log(`3 DEPLOY  program ${a.program}`);
await D.initConfig(rpc, owner.address, a.program, treasury.address, signer(owner.kp));
const st = await D.deployStatus(rpc, a, so);
const checks = D.deployChecks(st, a, owner.address, treasury.address, { feeBps: 100n });
log(`4 INIT    config admin ${st.config?.admin}`);
for (const c of checks) log(`  ${c.ok ? "PASS" : "FAIL"}  ${c.label}: ${c.detail}`);
if (!checks.every((c) => c.ok)) throw new Error("checks failed");
const spent = bal0 - (await rpc.balance(owner.address));
log(`DEPLOYED in ${((Date.now() - t0) / 1000).toFixed(0)} s; owner spent ${sol(spent)} SOL net (estimate ${sol(costs.netCost)}); writer left with ${sol(await rpc.balance(a.writer))}`);
// a stranger cannot initialize or re-initialize
{
  const mallory = await newKey(); await fund(mallory.address, 100_000_000n);
  const refused = await D.initConfig(rpc, mallory.address, a.program, mallory.address, signer(mallory.kp)).then(() => false, () => true);
  if (!refused) throw new Error("a second InitializeConfig was accepted");
  log("  PASS  InitializeConfig cannot be run again, or by another key");
}

// ── the anti-snipe smoke test on the deployed program ──
const P = a.program;
const cfg = await S.readConfig(srpc, P);
const creator = await newKey(), listed = await newKey(), sniper = await newKey(), mint = await newKey();
for (const w of [creator, listed, sniper]) await fund(w.address, 3_000_000_000n);
const { sorted } = S.sortAllowlist([listed.address]);
const staging = await S.buildAllowlistStaging(P, creator.address, mint.address, S.allowlistPlan(sorted, []), true);
for (const [i, ixs] of staging.entries()) await run(creator, ixs, i === 0 ? [mint.kp] : [], P); // the init is co-signed by the mint key
const args = { name: "Smoke", symbol: "SMOKE", uri: "https://unipad.club/t.json", virtualSol: 0n, maxCreateFee: cfg.createFee,
  antiSnipeBps: S.MAX_ANTI_SNIPE_BPS, antiSnipeDurationS: S.MAX_ANTI_SNIPE_DURATION_S, allowlistDurationS: S.MAX_ANTI_SNIPE_DURATION_S, allowlistMode: S.ALLOWLIST_EXEMPT, maxBuyBps: 0n, maxBuyDurationS: 0n };
if (S.rulesProblem(args, sorted.length)) throw new Error(S.rulesProblem(args, sorted.length));
// over the caps is refused by the program
for (const bad of [{ antiSnipeBps: S.MAX_ANTI_SNIPE_BPS + 1n }, { antiSnipeDurationS: S.MAX_ANTI_SNIPE_DURATION_S + 1n, allowlistDurationS: S.MAX_ANTI_SNIPE_DURATION_S + 1n }]) {
  const m2 = await newKey();
  const plan = await S.buildLaunch({ programId: P, creator: creator.address, mint: m2.address, args: { ...args, allowlistDurationS: 0n, allowlistMode: 0, ...bad }, config: cfg });
  const ok = await run(creator, plan.instructions, [m2.kp], P).then(() => true, () => false);
  if (ok) throw new Error(`a launch over the cap was accepted: ${JSON.stringify(bad, (_k, v) => String(v))}`);
}
log("SMOKE  PASS  100% / 601 s launches refused (caps are 99.9% / 600 s)");
const plan = await S.buildLaunch({ programId: P, creator: creator.address, mint: mint.address, args, config: cfg });
await run(creator, plan.instructions, [mint.kp], P);
const buy = async (who, lamports) => {
  const q = await S.quoteBuyOnChain(srpc, P, mint.address, lamports, who.address);
  const ex = await run(who, [await S.createAtaIdempotentIx(who.address, who.address, mint.address), ...(await S.buildBuy(P, who.address, mint.address, S.buyBounds(q, lamports, 100)))], [], P);
  const ev = ex.events.find((e) => e.name === "Trade");
  return { quote: q, premium: ev?.premium, tokens: await S.readTokenBalance(srpc, who.address, mint.address) };
};
const pay = 1_000_000_000n;
// The tax accrues to the treasury INSIDE the market (claimable with ClaimFees), so it is read off the market
// account and the Trade event, then claimed to prove it really reaches the treasury wallet in SOL.
const owed = async () => (await S.readMarket(srpc, P, mint.address)).treasuryFeesUnclaimed;
const o0 = await owed();
const l = await buy(listed, pay);
const o1 = await owed();
const s = await buy(sniper, pay);
const o2 = await owed();
log(`  whitelisted buy of 1 SOL: ${l.tokens} tokens, anti-snipe tax in the event ${sol(l.premium ?? -1n)} SOL, treasury owed +${sol(o1 - o0)} SOL`);
log(`  other buy of 1 SOL:       ${s.tokens} tokens, anti-snipe tax in the event ${sol(s.premium ?? -1n)} SOL, treasury owed +${sol(o2 - o1)} SOL`);
if (!(l.tokens > 0n && s.tokens > 0n && s.tokens * 50n < l.tokens)) throw new Error("the taxed buy did not receive far fewer tokens than the whitelisted one");
if (l.premium !== 0n) throw new Error("the whitelisted buy paid the anti-snipe tax");
if (!(s.premium > (pay * 95n) / 100n) || !(o2 - o1 >= s.premium)) throw new Error("the anti-snipe tax was not taken in SOL for the treasury");
const tre0 = await rpc.balance(treasury.address);
await run(creator, [S.claimFeesIx(P, (await S.marketAddresses(P, mint.address)).market, creator.address, treasury.address)], [], P);
const claimed = (await rpc.balance(treasury.address)) - tre0;
if (!(claimed >= s.premium)) throw new Error(`the treasury wallet received ${sol(claimed)} SOL, less than the tax`);
log(`SMOKE  PASS  tax taken in SOL from a non-whitelisted buy (${sol(s.premium)} of 1 SOL); the whitelisted wallet paid none; treasury wallet received ${sol(claimed)} SOL on claim`);
// sells inside the window: open, and no anti-snipe tax
{
  const before = await rpc.balance(listed.address);
  const q = await S.quoteSellOnChain(srpc, P, mint.address, l.tokens, listed.address);
  await run(listed, await S.buildSell(P, listed.address, mint.address, l.tokens, S.withSlippage(q.solOut, 100)), [], P);
  const got = (await rpc.balance(listed.address)) - before;
  if (!(got > (pay * 90n) / 100n)) throw new Error(`the sell returned only ${sol(got)} SOL`);
  log(`SMOKE  PASS  sell inside the window returned ${sol(got)} SOL of the 1 SOL paid (fees only, no anti-snipe tax)`);
}
// the market's rules are what was signed, and stay that
{
  const m = await S.readMarket(srpc, P, mint.address);
  if (m.antiSnipeBps !== S.MAX_ANTI_SNIPE_BPS || m.antiSnipeDurationS !== S.MAX_ANTI_SNIPE_DURATION_S) throw new Error("market rules differ from the launch");
  log(`SMOKE  PASS  market records ${Number(m.antiSnipeBps) / 100}% for ${m.antiSnipeDurationS} s, allowlist mode ${m.allowlistMode}`);
}

// ── upgrade authority options ──
const multisig = await newKey();
await D.setUpgradeAuthority(rpc, owner.address, P, multisig.address, signer(owner.kp));
let now = await D.deployStatus(rpc, a, so);
if (now.upgradeAuthority !== multisig.address) throw new Error("authority did not move");
log(`AUTHORITY  PASS  moved to another key (${multisig.address.slice(0, 8)}...), as for a multisig`);
const ownerAgain = await D.setUpgradeAuthority(rpc, owner.address, P, owner.address, signer(owner.kp)).then(() => true, () => false);
if (ownerAgain) throw new Error("the old authority still had power");
await fund(multisig.address, 50_000_000n);
await D.setUpgradeAuthority(rpc, multisig.address, P, null, signer(multisig.kp));
now = await D.deployStatus(rpc, a, so);
if (!now.immutable || now.upgradeAuthority !== null || !now.bytesMatch) throw new Error("the program is not immutable");
log("AUTHORITY  PASS  made immutable: no upgrade authority, bytes still equal the build");
log("\nSOLANA REHEARSAL PASS");
