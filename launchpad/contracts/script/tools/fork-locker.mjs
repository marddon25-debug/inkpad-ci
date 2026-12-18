// Runs test/tools/UniLockerFork.t.sol on a fork of every chain the /tools locker offers, with the exact initcode the
// site ships. Usage: node script/tools/fork-locker.mjs [chainKey…]   (no spending: forks only)
import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { promisify } from "node:util";
const run = promisify(execFile);
const here = new URL("../..", import.meta.url).pathname;
const gen = readFileSync(new URL("../../../web/lib/generated/uniTools.ts", import.meta.url), "utf8");
const pick = (name) => gen.match(new RegExp(`export const ${name} = "(0x[0-9a-fA-F]+)"`))[1];
const SALT = pick("UNI_TOOLS_SALT"), INIT = pick("UNI_LOCKER_INITCODE"), ADDR = pick("UNI_LOCKER_ADDRESS");
const chains = JSON.parse(readFileSync(process.env.CHAINS_JSON, "utf8"));
const only = process.argv.slice(2);
// Uniswap v3 NonfungiblePositionManager, where it is deployed (from Uniswap's deployment list)
const NPM = {
  eth: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", arb: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88",
  opt: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88", pol: "0xC36442b4a4522E871399CD717aBDD847Ab11FE88",
  bas: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1", bsc: "0x7b8A01B39D58278b5DE7e48c8449c9f4F5170613",
};
const USDT = { eth: "0xdAC17F958D2ee523a2206206994597C13D831ec7" };
const list = chains.filter((c) => !only.length || only.includes(c.key));
const results = [];
let next = 0;
async function worker() {
  while (next < list.length) {
    const c = list[next++];
    const env = { ...process.env, FORK_URL: c.rpc, TOOLS_SALT: SALT, LOCKER_INITCODE: INIT, LOCKER_ADDRESS: ADDR, USDC: c.usdc ?? "", USDT: USDT[c.key] ?? "", NPM: NPM[c.key] ?? "" };
    if (!c.usdc) delete env.USDC; if (!USDT[c.key]) delete env.USDT; if (!NPM[c.key]) delete env.NPM;
    try {
      const { stdout } = await run("forge", ["test", "--match-path", "test/tools/UniLockerFork.t.sol", "-vv"], { cwd: here, env, timeout: 300_000, maxBuffer: 1 << 24 });
      const pass = (stdout.match(/\[PASS\] (\w+)/g) ?? []).map((s) => s.slice(7));
      const skip = (stdout.match(/\[SKIP[^\]]*\] (\w+)/g) ?? []).map((s) => s.replace(/.*\] /, ""));
      results.push({ chain: c.key, ok: true, pass, skip });
    } catch (e) {
      const out = String(e.stdout ?? "") + String(e.stderr ?? "");
      const fails = [...out.matchAll(/\[FAIL[^\]]*\] (\w+)|\[FAIL: ([^\]]+)\]/g)].map((m) => m[0]).slice(0, 4);
      results.push({ chain: c.key, ok: false, fails, tail: out.split("\n").filter((l) => /\[FAIL|Error:|error:/.test(l) && !/shadow/i.test(l)).slice(0, 4) });
    }
    const r = results[results.length - 1];
    console.log(r.ok ? `ok   ${c.key}: ${r.pass.join(", ")}${r.skip.length ? ` (skipped ${r.skip.join(", ")})` : ""}` : `FAIL ${c.key}: ${r.tail.join(" | ").slice(0, 400)}`);
  }
}
await Promise.all(Array.from({ length: 4 }, worker));
console.log(`\n${results.filter((r) => r.ok).length}/${results.length} chains passed`);
