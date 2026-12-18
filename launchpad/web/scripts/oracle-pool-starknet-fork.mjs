// Opt-in proof (not in npm test): the Cairo UniOraclePool (cairo/oracle_pool) on a local Starknet MAINNET FORK, against
// real STRK, with quotes signed in TypeScript exactly as the keeper signs them (viem signTypedData over the Starknet
// EIP-712 types). Build first: (cd cairo/oracle_pool && scarb build).
//   starknet-devnet --seed 0 --port 5083 --host 127.0.0.1 --accounts 4 \
//     --fork-network https://starknet-rpc.publicnode.com --fork-block <head-2> --initial-balance 1000000000000000000000000
//   node --experimental-strip-types scripts/oracle-pool-starknet-fork.mjs          (SN_FORK_RPC to override)
// Checks: the class (Scarb 2.15, Sierra 1.7) declares; the pool deploys; an LP deposits copy + STRK; a viem-signed buy
// and sell fill at the home curve; a replay, a stranger and a tampered quote are refused; the keeper settles both fills
// and the LPs end with their inventory plus their fee; measured fees.
import { register, createRequire } from "node:module";
import fs from "node:fs";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider, hash, json } = require("starknet");
const { privateKeyToAccount } = require("viem/accounts");
const E = await import(`${WEB}/lib/starknet/encode.ts`);

const DEV = process.env.SN_FORK_RPC || "http://127.0.0.1:5083/rpc";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const OUT = `${WEB}/cairo/oracle_pool/target/dev`;
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error).slice(0, 500)); return j.result; };
const call = (to, fn, cd = []) => raw("starknet_call", { request: { contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata: cd.map((x) => E.hexFelt(BigInt(x))) }, block_id: "latest" });
const u256 = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
const provider = new RpcProvider({ nodeUrl: DEV });
const accts = await raw("devnet_getPredeployedAccounts");
const mk = (i) => ({ addr: "0x" + BigInt(accts[i].address).toString(16).padStart(64, "0"), a: new Account({ provider, address: accts[i].address, signer: accts[i].private_key }) });
const [lp, taker, keeper, owner] = [0, 1, 2, 3].map(mk);
const stranger = mk(0); // reuses lp's account as "not the taker"
const exec = async (who, calls) => {
  try {
    const r = await who.a.execute(calls.map((c) => ({ contractAddress: c.to, entrypoint: c.fn, calldata: c.cd.map((x) => E.hexFelt(BigInt(x))) })), { tip: 0n });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const results = [];
const check = (name, ok, extra = "") => { results.push({ name, ok }); console.log(`${ok ? "PASS" : "FAIL"} ${name}${extra ? `  (${extra})` : ""}`); };
const fee = (r) => (r?.rc ? Number(BigInt(r.rc.actual_fee.amount)) / 1e18 : null);
const bal = async (tok, who) => u256(await call(tok, "balance_of", [who]));
const E18 = 10n ** 18n;

// ── declare + deploy ──
async function declareClass(name) {
  const contract = json.parse(fs.readFileSync(`${OUT}/oracle_pool_${name}.contract_class.json`, "utf8"));
  const casm = json.parse(fs.readFileSync(`${OUT}/oracle_pool_${name}.compiled_contract_class.json`, "utf8"));
  const classHash = hash.computeContractClassHash(contract);
  const known = await raw("starknet_getClass", { block_id: "latest", class_hash: classHash }).then(() => true).catch(() => false);
  if (!known) {
    const r = await owner.a.declare({ contract, casm });
    await provider.waitForTransaction(r.transaction_hash);
  }
  return classHash;
}
const poolClass = await declareClass("UniOraclePool");
const tokClass = await declareClass("MockErc20");
check("1 the pool class (Scarb 2.15 / Sierra 1.7) declares on a mainnet fork", !!poolClass, poolClass);
const ba = (s) => E.byteArray(s);
const salt = BigInt(Date.now());
const dep = async (who, classHash, cd) => {
  const r = await who.a.deploy({ classHash, constructorCalldata: cd.map((x) => E.hexFelt(BigInt(x))), salt: E.hexFelt(salt), unique: true });
  await provider.waitForTransaction(r.transaction_hash);
  return "0x" + BigInt(r.contract_address[0]).toString(16).padStart(64, "0");
};
const copy = await dep(lp, tokClass, [...ba("Fork Copy"), ...ba("FCOPY"), ...E.u256(10n ** 9n * E18), lp.addr]);
const signer = privateKeyToAccount("0x" + "42".repeat(32));
const LIM = { maxFillTokens: 10n ** 7n * E18, maxFillQuote: 20_000n * E18, windowTokensOut: 2n * 10n ** 7n * E18, windowQuoteOut: 40_000n * E18, window: 3600n, maxTtl: 30n, maxImpactBps: 500n, minFeeBps: 100n, lpFeeBps: 30n };
const pool = await dep(owner, poolClass, [copy, STRK, owner.addr, signer.address, keeper.addr, LIM.maxFillTokens, LIM.maxFillQuote, LIM.windowTokensOut, LIM.windowQuoteOut, LIM.window, LIM.maxTtl, LIM.maxImpactBps, LIM.minFeeBps, LIM.lpFeeBps]);
check("2 the pool deploys with real STRK as its quote", BigInt((await call(pool, "strk"))[0]) === BigInt(STRK), pool);

// ── LP inventory + the taker's tokens ──
const d = await exec(lp, [
  { to: copy, fn: "approve", cd: [pool, ...E.u256(50_000_000n * E18)] },
  { to: STRK, fn: "approve", cd: [pool, ...E.u256(1_000n * E18)] },
  { to: pool, fn: "deposit", cd: [...E.u256(50_000_000n * E18), ...E.u256(1_000n * E18), ...E.u256(0n)] },
  { to: copy, fn: "transfer", cd: [taker.addr, ...E.u256(1_000_000n * E18)] },
]);
check("3 an LP deposits copy + STRK in one multicall", d.ok && (await bal(copy, pool)) === 50_000_000n * E18, d.reason || `fee ${fee(d)} STRK`);

// ── quotes signed like the keeper does ──
const chainId = BigInt(await raw("starknet_chainId"));
const pad = (a) => "0x" + BigInt(a).toString(16).padStart(64, "0");
const domain = { name: "UniOraclePool", version: "1", chainId, verifyingContract: pad(pool) };
const types = {
  EIP712Domain: [{ name: "name", type: "string" }, { name: "version", type: "string" }, { name: "chainId", type: "uint256" }, { name: "verifyingContract", type: "bytes32" }],
  Quote: [{ name: "taker", type: "bytes32" }, { name: "tokenReserve", type: "uint256" }, { name: "quoteReserve", type: "uint256" }, { name: "mirrored", type: "uint64" }, { name: "issuedAt", type: "uint64" }, { name: "expiry", type: "uint64" }, { name: "feeBps", type: "uint16" }, { name: "side", type: "uint8" }, { name: "maxIn", type: "uint256" }, { name: "nonce", type: "uint256" }],
};
const T_HOME = 10n ** 9n * E18, Q_HOME = 2_000_000n * E18;
const now = async () => BigInt((await raw("starknet_getBlockWithTxHashes", { block_id: "latest" })).timestamp);
let nonce = 1n;
async function signed(side, mirrored, extra = {}) {
  const t = await now();
  const q = { taker: pad(taker.addr), tokenReserve: T_HOME, quoteReserve: Q_HOME, mirrored, issuedAt: t - 2n, expiry: t + 25n, feeBps: 100, side, maxIn: 10n ** 9n * E18, nonce: nonce++, ...extra };
  const sig = await signer.signTypedData({ domain, types, primaryType: "Quote", message: q });
  const r = BigInt(sig.slice(0, 66)), s = BigInt("0x" + sig.slice(66, 130)), v = BigInt("0x" + sig.slice(130, 132));
  return { q, cd: [q.taker, ...E.u256(q.tokenReserve), ...E.u256(q.quoteReserve), q.mirrored, q.issuedAt, q.expiry, q.feeBps, q.side, ...E.u256(q.maxIn), ...E.u256(q.nonce)], sig: [...E.u256(r), ...E.u256(s), v] };
}
const digestOnChain = u256(await call(pool, "quote_digest", (await signed(1, 0n)).cd));
check("4 the pool's digest is computable (on-chain view answers)", digestOnChain > 0n);

// buy
const BUY = 100n * E18;
const b = await signed(1, 0n);
const tb0 = await bal(copy, taker.addr);
const rb = await exec(taker, [
  { to: STRK, fn: "approve", cd: [pool, ...E.u256(BUY)] },
  { to: pool, fn: "buy", cd: [...b.cd, ...b.sig, ...E.u256(BUY), ...E.u256(0n), taker.addr] },
]);
const net = BUY - BUY / 100n;
const wantOut = (T_HOME * net) / (Q_HOME + net);
const gotOut = (await bal(copy, taker.addr)) - tb0;
check("5 a viem-signed BUY fills at the home curve", rb.ok && gotOut === wantOut, rb.reason || `${Number(gotOut) / 1e18} tokens for 100 STRK, fee ${fee(rb)} STRK`);
const replay = await exec(taker, [{ to: STRK, fn: "approve", cd: [pool, ...E.u256(BUY)] }, { to: pool, fn: "buy", cd: [...b.cd, ...b.sig, ...E.u256(BUY), ...E.u256(0n), taker.addr] }]);
// Starknet reports a Cairo error string hex-encoded (the short string 'BadQuote: used')
const said = (r, msg) => r.reason.includes(msg) || r.reason.toLowerCase().includes(Buffer.from(msg).toString("hex"));
check("6 the same quote twice is refused ('BadQuote: used')", !replay.ok && said(replay, "BadQuote: used"), replay.ok ? "it filled" : replay.reason.slice(-160));
const b2 = await signed(1, 0n);
const st = await exec(stranger, [{ to: STRK, fn: "approve", cd: [pool, ...E.u256(BUY)] }, { to: pool, fn: "buy", cd: [...b2.cd, ...b2.sig, ...E.u256(BUY), ...E.u256(0n), stranger.addr] }]);
check("7 a quote used by someone other than its taker is refused ('BadQuote: taker')", !st.ok && said(st, "BadQuote: taker"));
const tam = [...b2.cd]; tam[3] = E.hexFelt(Q_HOME * 2n); // quote_reserve.low changed after signing
const rt = await exec(taker, [{ to: STRK, fn: "approve", cd: [pool, ...E.u256(BUY)] }, { to: pool, fn: "buy", cd: [...tam, ...b2.sig, ...E.u256(BUY), ...E.u256(0n), taker.addr] }]);
check("8 a tampered quote is refused ('BadQuote: signer')", !rt.ok && said(rt, "BadQuote: signer"));

// sell (fill 1 not mirrored: priced after the buy)
const SELL = 100_000n * E18;
const s = await signed(2, 0n);
const qs0 = await bal(STRK, taker.addr);
const rs = await exec(taker, [
  { to: copy, fn: "approve", cd: [pool, ...E.u256(SELL)] },
  { to: pool, fn: "sell", cd: [...s.cd, ...s.sig, ...E.u256(SELL), ...E.u256(0n), taker.addr] },
]);
const t1 = T_HOME - wantOut, q1 = Q_HOME + net;
const gross = (q1 * SELL) / (t1 + SELL);
const wantS = gross - gross / 100n;
const gasS = rs.ok ? BigInt(rs.rc.actual_fee.amount) : 0n; // the taker pays its gas in STRK too
const gotS = (await bal(STRK, taker.addr)) + gasS - qs0;
check("9 a viem-signed SELL fills at the home curve, after the unmirrored buy", rs.ok && gotS === wantS, rs.reason || `${Number(gotS) / 1e18} STRK for 100k tokens, fee ${fee(rs)} STRK`);

// keeper settles both fills
// Cairo returns a negative i128 as the felt P - |x| (not two's complement)
const P = (1n << 251n) + 17n * (1n << 192n) + 1n;
const i128 = (f) => { const v = BigInt(f); return v > P / 2n ? v - P : v; };
const owedT = i128((await call(pool, "owed_tokens"))[0]);
const owedQ = i128((await call(pool, "owed_quote"))[0]);
const lpT0 = 50_000_000n * E18, lpQ0 = 1_000n * E18;
const calls = [];
if (owedT > 0n) calls.push({ to: copy, fn: "approve", cd: [pool, ...E.u256(owedT)] });
if (owedQ < 0n) calls.push({ to: STRK, fn: "approve", cd: [pool, ...E.u256(-owedQ)] });
calls.push({ to: pool, fn: "settle", cd: [2] });
// the keeper needs copy tokens to pay what it owes: it bought them on home (here: given by the LP's account)
await exec(lp, [{ to: copy, fn: "transfer", cd: [keeper.addr, ...E.u256(1_000_000n * E18)] }]);
const rk = await exec(keeper, calls);
const lpFee = (BUY * 30n) / 10000n + (gross * 30n) / 10000n;
check("10 the keeper settles both fills; the LPs keep their inventory plus their fee", rk.ok && (await bal(copy, pool)) === lpT0 && (await bal(STRK, pool)) === lpQ0 + lpFee,
  rk.reason || `owed tokens ${Number(owedT) / 1e18}, owed STRK ${Number(owedQ) / 1e18}; LP fee ${Number(lpFee) / 1e18} STRK`);

const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} passed`);
console.log(JSON.stringify({ pool, poolClass, buyFee: fee(rb), sellFee: fee(rs), settleFee: fee(rk), depositFee: fee(d) }));
process.exit(failed.length ? 1 : 0);
