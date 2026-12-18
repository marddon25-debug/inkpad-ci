// MEASUREMENT, not a unit test (it needs the network): does each revoke log source return a wallet's WHOLE approval
// history? For every chain it plants a control: it takes real Approval logs from old, middle and recent blocks, then
// asks the source for that log's owner and requires the log to come back. A source that answers "0 logs" for a wallet
// that has some would make the app say "no approvals": such a source must not be listed in lib/revoke/sources.ts.
//   node --experimental-strip-types scripts/revoke-source-check.mjs [chainKey ...]
import { register } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
const { REVOKE_SOURCES, REVOKE_CHAINS } = await import("../lib/revoke/sources.ts");
const { sourceLogs } = await import("../lib/revoke/logs.ts");
const { TOPICS } = await import("../lib/revoke/discover.ts");

const only = process.argv.slice(2);
const rpc = async (url, method, params) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(30_000) });
  const j = await r.json().catch(() => null);
  if (!j || j.error || j.result === undefined) throw new Error(j?.error?.message ?? `HTTP ${r.status}`);
  return j.result;
};
const hex = (n) => `0x${n.toString(16)}`;
/** A real ERC-20 Approval log near `at`, widening the window on quiet chains. */
async function sample(url, at, head) {
  for (const w of [3, 30, 300, 900]) {
    const to = Math.min(head, at + w);
    try {
      const logs = await rpc(url, "eth_getLogs", [{ fromBlock: hex(at), toBlock: hex(to), topics: [TOPICS.approval] }]);
      const l = logs.find((x) => x.topics.length === 3 && !/^0x0{64}$/.test(x.topics[1]));
      if (l) return l;
    } catch (e) { return { error: e.message.slice(0, 70) }; }
  }
  return null;
}

for (const c of REVOKE_CHAINS) {
  if (only.length && !only.includes(c.key)) continue;
  const sources = (REVOKE_SOURCES[c.key] ?? []).filter((s) => s.kind !== "etherscan");
  if (!sources.length) { console.log(`${c.key.padEnd(10)} no keyless source`); continue; }
  for (const s of sources) {
    const sampler = s.kind === "rpc" ? s.url : c.rpc;
    let line = `${c.key.padEnd(10)} ${s.kind.padEnd(10)} ${new URL(s.url).host.padEnd(44)}`;
    try {
      const head = Number(BigInt(await rpc(sampler, "eth_blockNumber", [])));
      for (const [name, frac] of [["old", 0.12], ["mid", 0.5], ["new", 0.995]]) {
        const l = await sample(sampler, Math.floor(head * frac), head);
        if (!l) { line += ` ${name}:no-sample`; continue; }
        if (l.error) { line += ` ${name}:sample-err(${l.error})`; continue; }
        const owner = `0x${l.topics[1].slice(26)}`;
        const t = Date.now();
        try {
          const got = await sourceLogs(s, c.chainId, owner, { timeoutMs: 60_000 });
          const hit = got.logs.some((x) => x.tx === l.transactionHash && x.index === Number(BigInt(l.logIndex)));
          line += ` ${name}:${hit ? "PASS" : "MISS"}(n=${got.logs.length}${got.full ? "" : `,from ${got.fromBlock}`},${Date.now() - t}ms)`;
        } catch (e) { line += ` ${name}:ERR(${String(e.message).slice(0, 60)})`; }
      }
    } catch (e) { line += ` head-err(${String(e.message).slice(0, 60)})`; }
    console.log(line);
  }
}
