// MEASUREMENT (needs the network): run the revoke app's own discovery → confirm on a real wallet and print what it
// lists, so the list can be compared with revoke.cash or a direct allowance() read.
//   node --experimental-strip-types scripts/revoke-live-check.mjs <chainKey> [owner]
// With no owner it takes one from a recent Approval log on that chain (a wallet that certainly approved something).
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
import { createPublicClient, defineChain, formatUnits, http } from "viem";
const { REVOKE_CHAINS } = await import("../lib/revoke/sources.ts");
const { chainLogs } = await import("../lib/revoke/logs.ts");
const D = await import("../lib/revoke/discover.ts");

const [key, given] = process.argv.slice(2);
const c = REVOKE_CHAINS.find((x) => x.key === key);
if (!c) throw new Error(`unknown chain ${key}`);
const rpcUrl = process.env.RPC ?? c.rpc;
const client = createPublicClient({ chain: defineChain({ id: c.chainId, name: c.name, nativeCurrency: { name: "x", symbol: "x", decimals: 18 }, rpcUrls: { default: { http: [rpcUrl] } }, contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } } }), transport: http(rpcUrl, { retryCount: 3 }) });
let owner = given;
if (!owner) {
  const head = await client.getBlockNumber();
  for (const w of [50n, 500n, 5000n]) {
    const logs = await client.request({ method: "eth_getLogs", params: [{ fromBlock: `0x${(head - w).toString(16)}`, toBlock: "latest", topics: [D.TOPICS.approval] }] }).catch(() => []);
    const l = logs.reverse().find((x) => x.topics.length === 3 && !/^0x0{64}$/.test(x.topics[1]) && BigInt(x.data || "0x0") > 0n);
    if (l) { owner = `0x${l.topics[1].slice(26)}`; break; }
  }
  if (!owner) throw new Error("no recent Approval log to take an owner from");
}
const callOf = (r) => (r.fn === "permit2Allowance" ? { address: r.to, abi: D.PERMIT2_ABI, functionName: "allowance", args: r.args } : { address: r.to, abi: D.READ_ABI, functionName: r.fn, args: r.args });
const one = (r) => client.readContract(callOf(r)).then((value) => ({ ok: true, value }), (e) => ({ ok: false, reverted: /revert|no data|returned no data/i.test(e.message) }));
const singles = async (reads) => { const out = []; for (let i = 0; i < reads.length; i += 8) out.push(...await Promise.all(reads.slice(i, i + 8).map(one))); return out; };
// same rule as lib/client/revoke.ts chainReader: a read that failed inside the multicall is asked again on its own
const read = async (reads) => {
  const out = [];
  for (let i = 0; i < reads.length; i += 100) {
    const part = reads.slice(i, i + 100);
    const res = await client.multicall({ contracts: part.map(callOf), allowFailure: true }).catch(() => null);
    if (!res) { out.push(...await singles(part)); continue; }
    const again = await singles(part.filter((_, k) => res[k].status !== "success"));
    let a = 0;
    out.push(...res.map((x) => (x.status === "success" ? { ok: true, value: x.result } : again[a++])));
  }
  return out;
};
const t = Date.now();
const logs = await chainLogs(c.key, c.chainId, owner, {});
console.log(`${c.name} ${owner}: logs ${logs.status}${logs.status === "ok" ? ` n=${logs.logs.length} full=${logs.full} via ${logs.source}` : logs.error ? ` (${logs.error})` : ""} in ${Date.now() - t}ms`);
if (logs.status !== "ok") process.exit(0);
const cands = D.candidatesFromLogs(owner, logs.logs).slice(0, 2500);
const { approvals, unchecked } = await D.confirmCandidates(owner, cands, read, Math.floor(Date.now() / 1000));
console.log(`candidates ${cands.length} → live ${approvals.length}, unchecked ${unchecked}`);
for (const a of approvals.slice(0, 25)) console.log(`  ${a.kind.padEnd(8)} ${String(a.symbol).padEnd(10)} token ${a.token} spender ${a.spender} ${a.unlimited ? "UNLIMITED" : a.amount != null && a.decimals != null ? formatUnits(a.amount, a.decimals) : a.tokenId ?? ""} bal ${a.balance != null && a.decimals != null ? formatUnits(a.balance, a.decimals) : a.balance} block ${a.block}`);
