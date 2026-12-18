// One-shot (2026-10-30): applies the queued v4 quorum restore (cosigner back in, 2 of 2) the moment its 2-day wait ends,
// from the guardian key (applyPending is callable by anyone; it only applies what the OWNER queued in public). The
// courier sweeper then sells the stuck landed burn (nonce 3) on its next tick. Exits 0 once both quorums have the
// cosigner again; launchd keeps it alive until then.
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const contracts = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const req = createRequire(path.join(contracts, "../web/package.json"));
const { createPublicClient, createWalletClient, http, parseAbi } = req("viem");
const { privateKeyToAccount } = req("viem/accounts");

const key = readFileSync(process.env.GUARDIAN_KEY_FILE || path.join(contracts, ".secrets/mirrors-guardian.key"), "utf8").match(/0x[0-9a-fA-F]{64}/)[0];
const me = privateKeyToAccount(key);
const COSIGNER = "0x46e9Eebb191B9b4a040D463DC3248142e5E0eEC7";
const abi = parseAbi(["function pendingAt() view returns (uint256)", "function applyPending()", "function isSigner(address) view returns (bool)"]);
const QUORUMS = [
  { name: "arc", id: 5042, rpc: "https://rpc.mainnet.arc.io", q: "0x62b441E933DA0bb9367D2207c01b898b83c2d9dd" },
  { name: "robinhood", id: 4663, rpc: "https://rpc.mainnet.chain.robinhood.com", q: "0xCa3BFF304Ac25Fdcf0B0FbD30C6631c673B7e5D2" },
];
const log = (m) => console.log(`${new Date().toISOString().slice(0, 19)} ${m}`);

async function tick() {
  let done = 0;
  for (const x of QUORUMS) {
    const chain = { id: x.id, name: x.name, nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [x.rpc] } } };
    const c = createPublicClient({ chain, transport: http(x.rpc) });
    if (await c.readContract({ address: x.q, abi, functionName: "isSigner", args: [COSIGNER] })) { done++; continue; }
    const at = await c.readContract({ address: x.q, abi, functionName: "pendingAt" });
    if (at === 0n) { log(`${x.name}: nothing queued (vetoed or cancelled?) - re-queue from the cleanup page`); continue; }
    const now = BigInt(Math.floor(Date.now() / 1000));
    if (now < at + 5n) { log(`${x.name}: applies in ${Number(at - now)} s`); continue; }
    const w = createWalletClient({ account: me, chain, transport: http(x.rpc) });
    const h = await w.writeContract({ address: x.q, abi, functionName: "applyPending" });
    const r = await c.waitForTransactionReceipt({ hash: h });
    log(`${x.name}: applyPending ${r.status} ${h}`);
    if (r.status === "success") done++;
  }
  return done === QUORUMS.length;
}

for (;;) {
  const ok = await tick().catch((e) => { log(`tick failed: ${e.shortMessage ?? e.message}`); return false; });
  if (ok) {
    // the v5 server can't sell a v4 burn: the one-off legacy seller does (exit 0 = sold or already sold)
    const r = spawnSync(process.execPath, [path.join(contracts, "script/mirror-v4-legacy-sell.mjs")], { encoding: "utf8", timeout: 300_000 });
    log(`cosigner restored on both quorums; legacy sale: ${(r.stdout + r.stderr).trim().split("\n").slice(-2).join(" | ")}`);
    if (r.status === 0) process.exit(0);
  }
  await new Promise((r) => setTimeout(r, 10 * 60_000));
}
