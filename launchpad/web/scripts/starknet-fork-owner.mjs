// Opt-in e2e (not in npm test): STARKPad's owner-only launch options on a local MAINNET FORK
// (v2 contracts deployed there by cairo/scripts/deploy.mjs --rpc http://127.0.0.1:5071/rpc).
// The owner's account is IMPERSONATED on the fork (devnet_impersonateAccount): no key involved.
//   node --conditions=react-server scripts/starknet-fork-owner.mjs
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider } = require("starknet");
process.env.STARKNET_RPC_URL = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
process.env.STARKNET_RPC_TIMEOUT_MS = "120000";
process.env.KV_REST_API_URL = "";
process.env.KV_REST_API_TOKEN = "";
const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const C = await import(`${WEB}/lib/starknet/constants.ts`);
const { V2 } = await import(`${WEB}/lib/starknet/v2.ts`);
const DEV = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
const provider = new RpcProvider({ nodeUrl: DEV });
const owner = V2.platformRecipient;
await raw("devnet_impersonateAccount", { account_address: owner });
const acct = (addr, key) => new Account({ provider, address: addr, signer: key });
const exec = async (a, calls) => {
  try {
    const r = await a.execute(calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata })), { skipValidate: true });
    const rc = await provider.waitForTransaction(r.transaction_hash);
    return { ok: rc.execution_status === "SUCCEEDED", reason: rc.revert_reason ?? "", rc };
  } catch (e) { return { ok: false, reason: String(e?.message ?? e) }; }
};
const out = [];
const check = (n, ok, x = "") => { out.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${n} ${x}`); };
const u = (r, i = 0) => BigInt(r[i]) + (BigInt(r[i + 1]) << 128n);
// fund the owner on the fork for gas and the opening buy
await exec(acct(accts[5].address, accts[5].private_key), [{ contract_address: C.STRK.address, entry_point: "transfer", calldata: [owner, "0x" + (20000n * 10n ** 18n).toString(16), "0x0"] }]);
const ownerAcct = acct(owner, "0x1"); // impersonated: the signature is not checked

const reserveWallet = accts[3].address; // stands in for the owner's multisig
const plan = await L.planLaunch({ creator: owner, name: "Owner Reserve", symbol: "OWN", supply: 1_000_000_000, poolPct: 50, quote: "STRK", startMcapUsd: 300, devBuy: "1000", protection: "standard", holdersPct: 50, allocations: [{ to: reserveWallet, pct: 50, reserve: true }] });
check("owner may pool 50%, open at $300 and buy over 5%", plan.version === 2 && plan.price.startMcapUsd >= 300 && plan.price.startMcapUsd < 400 && BigInt(plan.devBuyOut) * 100n > BigInt(plan.supplyRaw) * 5n, `mcap ${plan.price.startMcapUsd.toFixed(0)} buy ${(Number(plan.devBuyOut) / 1e25).toFixed(2)}%`);
check("no platform fee on the platform's own launch", plan.platformFee === null);
const res = await exec(ownerAcct, plan.calls);
check("owner launch lands (the locker accepts the 50% pool for the platform)", res.ok, res.reason.slice(0, 200));
const tok = plan.token;
check("reserve wallet holds 50% and earns no rewards", u(await R.snCall(tok, "balance_of", [reserveWallet])) === BigInt(plan.supplyRaw) / 2n && BigInt((await R.snCall(tok, "is_excluded", [reserveWallet]))[0]) === 1n);

const creator = accts[0].address;
const bad = await L.planLaunch({ creator, name: "Nope", symbol: "NOPE", supply: 1_000_000_000, poolPct: 50, quote: "STRK", startMcapUsd: 5000 }).catch((e) => ({ err: e.message }));
check("anyone else: 80% pool minimum", !!bad.err && /80-100%/.test(bad.err), bad.err);
const low = await L.planLaunch({ creator, name: "Nope", symbol: "NOPE", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 300 }).catch((e) => ({ err: e.message }));
check("anyone else: $1,000 floor", !!low.err && /1,000/.test(low.err), low.err);
const big = await L.planLaunch({ creator, name: "Nope", symbol: "NOPE", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "20000" }).catch((e) => ({ err: e.message }));
check("anyone else: first buy capped at 5% (with the max shown)", !!big.err && /at most 5%/.test(big.err), big.err);

const mkt = accts[4].address;
const p2 = await L.planLaunch({ creator, name: "Mkt Wallet", symbol: "MKT", supply: 1_000_000_000, poolPct: 95, quote: "STRK", startMcapUsd: 5000, devBuy: "100", feeWallet: mkt });
const r2 = await exec(acct(creator, accts[0].private_key), p2.calls);
check("a creator's launch with a marketing wallet lands", r2.ok, r2.reason.slice(0, 200));
const pos = await R.snCall(V2.locker, "position", [BigInt(p2.nftId)]);
check("the creator's fee share goes to the marketing wallet", BigInt(pos[11]) === BigInt(mkt), pos[11]);
console.log(`\n${out.filter((x) => !x).length} failed of ${out.length}`);
process.exit(out.every(Boolean) ? 0 : 1);
