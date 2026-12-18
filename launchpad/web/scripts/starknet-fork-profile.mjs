// Opt-in (not in npm test), on the same MAINNET FORK as starknet-fork-e2e.mjs:
//   node --conditions=react-server scripts/starknet-fork-profile.mjs
// A launch with allocations (recipients paid in the launch tx), then a creator-signed profile
// checked by the creator's own account on chain; a stranger's signature and a replay refused.
import { register, createRequire } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
const require = createRequire(`${WEB}/package.json`);
const { Account, RpcProvider } = require("starknet");
process.env.STARKNET_RPC_URL = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
process.env.STARKNET_RPC_TIMEOUT_MS = process.env.STARKNET_RPC_TIMEOUT_MS ?? "180000";
delete process.env.KV_REST_API_URL;

const L = await import(`${WEB}/lib/server/starknet/launch.ts`);
const REG = await import(`${WEB}/lib/server/starknet/launches.ts`);
const R = await import(`${WEB}/lib/server/starknet/rpc.ts`);
const P = await import(`${WEB}/lib/starknet/profile.ts`);
const DEV = (process.env.SN_FORK_RPC || "http://127.0.0.1:5071/rpc");
const raw = async (method, params = {}) => { const j = await (await fetch(DEV, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json(); if (j.error) throw new Error(JSON.stringify(j.error)); return j.result; };
const accts = await raw("devnet_getPredeployedAccounts");
const provider = new RpcProvider({ nodeUrl: DEV });
const acct = (i) => new Account({ provider, address: accts[i].address, signer: accts[i].private_key });
const out = []; const check = (n, ok, x = "") => out.push(`${ok ? "PASS" : "FAIL"} ${n} ${x}`);
const errOf = async (p) => { try { await p; return ""; } catch (e) { return String(e.message); } };

const [c, a1, a2] = [accts[0].address, accts[1].address, accts[2].address];
const plan = await L.planLaunch({ creator: c, name: "Profile Test", symbol: "PROF", supply: 1_000_000_000, poolPct: 90, quote: "STRK", startMcapUsd: 4000, allocations: [{ to: a1, pct: 3 }, { to: a2, pct: 2.5 }] });
check("plan with 2 allocations dry-runs", plan.sim.ok && plan.calls.filter((x) => x.entry_point === "transfer").length === 3, plan.sim.revertReason ?? "");
check("allocations beyond the outside share refused", /at most 10%/.test(await errOf(L.planLaunch({ creator: c, name: "X", symbol: "X", supply: 1e9, poolPct: 90, quote: "STRK", startMcapUsd: 4000, allocations: [{ to: a1, pct: 11 }] }))));
const r = await acct(0).execute(plan.calls.map((x) => ({ contractAddress: x.contract_address, entrypoint: x.entry_point, calldata: x.calldata })));
await provider.waitForTransaction(r.transaction_hash);
const bal = async (who) => { const v = await R.snCall(plan.token, "balance_of", [who]); return BigInt(v[0]) + (BigInt(v[1]) << 128n); };
const S = 10n ** 27n;
check("allocation wallets paid in the launch tx", (await bal(a1)) === (S * 300n) / 10000n && (await bal(a2)) === (S * 250n) / 10000n, `${await bal(a1)} / ${await bal(a2)}`);
{ const got = await bal(c), want = S / 10n - (S * 550n) / 10000n; check("creator keeps the rest of the outside share (+ Ekubo's rounding dust refund)", got >= want && got - want < 10n ** 6n, `${got - want} wei over`); }
const reg = await REG.registerLaunch(r.transaction_hash);
check("registered with 90% pooled", reg.launch?.pooledPct === 90);

const png = "data:image/png;base64," + Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000" + "1f15c4890000000d49444154789c63f8cfc0f00f0005fe02fe0dc6a3b30000000049454e44ae426082", "hex").toString("base64");
const profile = { image: png, description: "A test token.", website: "example.com", x: "@starkpad", telegram: "starkpadtg" };
const clean = P.cleanProfile(profile);
let at = Date.now();
const sign = async (i, prof, t) => { const s = await acct(i).signMessage(P.profileTypedData(plan.token, prof, t)); return Array.isArray(s) ? s.map((x) => "0x" + BigInt(x).toString(16)) : ["0x" + s.r.toString(16), "0x" + s.s.toString(16)]; };
const saved = await REG.setProfile({ token: plan.token, profile, at, signature: await sign(0, clean, at) });
check("creator's signed profile saved (verified by the account on chain)", saved.profile?.description === "A test token." && saved.profile?.x === "https://x.com/starkpad" && saved.profile?.telegram === "https://t.me/starkpadtg" && saved.profile.website === "https://example.com/");
check("lists carry the logo as a URL, not the bytes", (await REG.listLaunches()).find((l) => l.token === plan.token)?.profile?.image?.includes("image="));
const img = await REG.launchImage(plan.token);
check("logo served back as image/png", img?.type === "image/png" && img.bytes[0] === 0x89);
const at2 = Date.now() + 1;
check("a stranger's signature is refused", /only the creator/.test(await errOf(REG.setProfile({ token: plan.token, profile: { description: "hijack" }, at: at2, signature: await sign(1, P.cleanProfile({ description: "hijack" }), at2) }))));
check("replaying the older profile is refused", /older/.test(await errOf(REG.setProfile({ token: plan.token, profile, at, signature: await sign(0, clean, at) }))));
check("a script tag in the description is stripped", !P.cleanProfile({ description: "<script>x</script>" }).description?.includes("<"));
console.log(out.join("\n"));
if (out.some((l) => l.startsWith("FAIL"))) process.exit(1);
