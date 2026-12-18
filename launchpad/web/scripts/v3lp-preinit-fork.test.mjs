// AUDIT A-1 ON A MAINNET FORK (opt-in: PREINIT_FORK=robinhood | bsc-mainnet; anvil + network).
// The pre-initialized-pool attack, run against BOTH the pad live today and a fresh pad from the current Launchpad.sol,
// deployed on the fork by the /owner "Anti-snipe pad" card's own engine (scripts/evm-pad-deploy-rehearsal.mjs, which
// prints the pad-switch manifest lib/padNext.ts reads). For each pad: predict the next launch token from the pad's
// nonce, create + initialize its v3 pool at the extreme price as an attacker, then send the create form's V3/LP call
// (launchAt with a 0.01 opening buy, minOut = the same simulation less 2%), then a dust back-run.
//   live pad: the opening buy takes ~all of the supply (why lib/v3lpExposure.ts keeps V3/LP hidden there)
//   new pad:  the opening buy gets the same share as an untouched launch (~0.5%) - the fix holds
// Throwaway keys and addresses on a local anvil only; the rehearsal refuses any non-fork mainnet RPC.
//   PREINIT_FORK=bsc-mainnet PREINIT_FORK_RPC=https://bsc-mainnet.public.blastapi.io \
//     node --experimental-strip-types --test --test-force-exit scripts/v3lp-preinit-fork.test.mjs
import assert from "node:assert/strict";
import { test, before, after } from "node:test";
import { spawn, execFile } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import net from "node:net";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createPublicClient, createWalletClient, http, parseAbi, parseEther, encodeFunctionData, decodeFunctionResult, numberToHex, getContractAddress } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const CHAIN = process.env.PREINIT_FORK || "";
const PRESETS = {
  robinhood: { rpc: "https://rpc.mainnet.chain.robinhood.com", id: 4663, pad: "0xdFF74999Ae4B3D17ae987b9225fA9148B0B1f35E", router: "0x5d51ad1752Ed34409824a21c9f7956A1a50dCF8F", weth: "0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73", factory: "0x1f7d7550B1b028f7571E69A784071F0205FD2EfA" },
  "bsc-mainnet": { rpc: "https://bsc-mainnet.public.blastapi.io", id: 56, pad: "0xe359a4d558543FbFb3e7fa3767d57E612BBaf3B8", router: "0x462f51C081f4Ad191594C1083E8f7C4f39FcFa3C", weth: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", factory: "0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865" },
};
const P = PRESETS[CHAIN];
const skip = P ? false : "set PREINIT_FORK=robinhood | bsc-mainnet (forks that chain with anvil)";
const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const PAD = parseAbi([
  "struct P { string name; string symbol; string metadataURI; uint8 mode; uint8 category; uint16 taxBps; uint8 lpMode; uint16 launchTaxBps; uint32 launchTaxDuration; address quote; uint32 lockDuration; uint16 holdersBps; uint16 marketingBps; address marketing; }",
  "function launchAt(P p, uint256 openMcapUnits, uint32 allowlistWindow, uint256 baseIn, uint256 minTokensOut, uint256 deadline) returns (address,uint256)",
  "function FEE_TIER() view returns (uint24)", "function poolOf(address) view returns (address)", "function mcapUnitOf(address) view returns (uint256)",
]);
const F = parseAbi(["function createPool(address,address,uint24) returns (address)", "function getPool(address,address,uint24) view returns (address)"]);
const POOL = parseAbi(["function initialize(uint160)", "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)"]);
const W = parseAbi(["function deposit() payable", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const R = parseAbi(["function buy(address,uint256,uint256,address,uint256) returns (uint256)"]);
const MIN = 4295128739n + 1n, MAX = 1461446703485210103287273052203988822378723970342n - 1n;
const SUPPLY = 10n ** 27n;
const bps = (x) => Number((x * 100_000_000n) / SUPPLY) / 1_000_000; // percent of supply, 6 dp

let anvil, RPC, pub, manifest;
before(async () => {
  if (skip) return;
  const port = await new Promise((ok) => { const s = net.createServer(); s.listen(0, () => { const p = s.address().port; s.close(() => ok(p)); }); });
  RPC = `http://127.0.0.1:${port}`;
  anvil = spawn(`${process.env.HOME}/.foundry/bin/anvil`, ["--fork-url", process.env.PREINIT_FORK_RPC || P.rpc, "--chain-id", String(P.id), "--port", String(port), "--silent", "--auto-impersonate", "--retries", "20", "--fork-retry-backoff", "3000", "--compute-units-per-second", "150"], { stdio: "ignore" });
  for (let i = 0; ; i++) { try { await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: '{"jsonrpc":"2.0","id":1,"method":"eth_blockNumber","params":[]}' }).then((r) => r.json()); break; } catch { if (i > 240) throw new Error("anvil did not start"); await sleep(250); } }
  pub = createPublicClient({ transport: http(RPC, { timeout: 120_000 }) });
  // the /owner card's engine deploys the fixed pad stack with a throwaway key (funded on the fork only)
  const key = generatePrivateKey();
  await pub.request({ method: "anvil_setBalance", params: [privateKeyToAccount(key).address, numberToHex(parseEther("50"))] });
  const out = `${mkdtempSync(`${tmpdir()}/preinit-fork-`)}/manifest.json`;
  await new Promise((ok, no) => execFile(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/evm-pad-deploy-rehearsal.mjs", "--chain", CHAIN],
    { cwd: web, env: { ...process.env, RPC_URL: RPC, REHEARSAL_KEY: key, MANIFEST_OUT: out, KV_REST_API_URL: "", KV_REST_API_TOKEN: "" }, maxBuffer: 1 << 24, timeout: 900_000 },
    (e, stdout, stderr) => (e ? no(new Error(`rehearsal failed: ${e.message}\n${String(stdout).slice(-2000)}\n${String(stderr).slice(-1000)}`)) : ok())));
  manifest = JSON.parse(readFileSync(out, "utf8"))[CHAIN];
  console.log(`[preinit ${CHAIN}] fixed pad deployed by the /owner engine: ${manifest.launchpad} (router ${manifest.router}, replaces ${manifest.replaces})`);
});
process.on("exit", () => anvil?.kill());
after(() => anvil?.kill());

const wc = (a) => createWalletClient({ account: a, chain: { id: P.id, name: CHAIN, nativeCurrency: { name: "n", symbol: "n", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } }, transport: http(RPC, { timeout: 120_000 }) });
// gas: the estimate +50% (a launch into a pre-initialized pool crosses many ticks; an exact estimate ran out on the fork)
const send = async (from, to, data, value = 0n) => {
  const gas = await pub.estimateGas({ account: from, to, data, value }).catch(() => 8_000_000n);
  return pub.waitForTransactionReceipt({ hash: await wc(from).sendTransaction({ to, data, value, gas: (gas * 3n) / 2n }) });
};

/** One launch through the form's V3/LP call shape, optionally after the pre-initialization. Returns the shares. */
async function launch(pad, router, attack, n) {
  const creator = privateKeyToAccount(generatePrivateKey()).address, attacker = privateKeyToAccount(generatePrivateKey()).address;
  for (const a of [creator, attacker]) await pub.request({ method: "anvil_setBalance", params: [a, numberToHex(parseEther("10"))] });
  const token = getContractAddress({ from: pad, nonce: BigInt(await pub.getTransactionCount({ address: pad })) });
  const tier = await pub.readContract({ address: pad, abi: PAD, functionName: "FEE_TIER" });
  if (attack) {
    await send(attacker, P.factory, encodeFunctionData({ abi: F, functionName: "createPool", args: [token, P.weth, tier] }));
    const pool = await pub.readContract({ address: P.factory, abi: F, functionName: "getPool", args: [token, P.weth, tier] });
    const ini = await send(attacker, pool, encodeFunctionData({ abi: POOL, functionName: "initialize", args: [token.toLowerCase() < P.weth.toLowerCase() ? MIN : MAX] }));
    assert.equal(ini.status, "success", "the attacker could pre-initialize the next token's pool");
  }
  const Z = "0x0000000000000000000000000000000000000000", dl = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const p = { name: `PreInit ${n}`, symbol: `PRE${n}`, metadataURI: `data:application/json;utf8,{"description":"a1 ${n}"}`, mode: 0, category: 0, taxBps: 100, lpMode: 0, launchTaxBps: 0, launchTaxDuration: 0, quote: Z, lockDuration: 7776000, holdersBps: 0, marketingBps: 0, marketing: Z };
  const baseIn = parseEther("0.01");
  // 1000 opening-cap units of THIS pad's own unit (what the form sends for its default cap). The fixed pad's unit and
  // floor are higher than the live pad's, so its untouched share is smaller; the proof is attacked == untouched.
  const units = 1000n;
  await send(creator, P.weth, encodeFunctionData({ abi: W, functionName: "deposit" }), parseEther("1"));
  await send(creator, P.weth, encodeFunctionData({ abi: W, functionName: "approve", args: [pad, parseEther("1")] }));
  const probe = decodeFunctionResult({ abi: PAD, functionName: "launchAt", data: (await pub.call({ account: creator, to: pad, data: encodeFunctionData({ abi: PAD, functionName: "launchAt", args: [p, units, 0, baseIn, 1n, dl] }) })).data });
  const data = encodeFunctionData({ abi: PAD, functionName: "launchAt", args: [p, units, 0, baseIn, (probe[1] * 9800n) / 10000n, dl] });
  const r = await send(creator, pad, data);
  if (r.status !== "success") {
    const why = await pub.call({ account: creator, to: pad, data, blockNumber: r.blockNumber - 1n }).then(() => "no revert on replay", (e) => e.shortMessage ?? e.message);
    assert.fail(`the launch reverted (gas used ${r.gasUsed}): ${why}`);
  }
  const opening = await pub.readContract({ address: token, abi: W, functionName: "balanceOf", args: [creator] });
  const pool = await pub.readContract({ address: pad, abi: PAD, functionName: "poolOf", args: [token] });
  const inPool = await pub.readContract({ address: token, abi: W, functionName: "balanceOf", args: [pool] });
  // the dust back-run
  await send(attacker, P.weth, encodeFunctionData({ abi: W, functionName: "deposit" }), parseEther("1"));
  await send(attacker, P.weth, encodeFunctionData({ abi: W, functionName: "approve", args: [router, parseEther("1")] }));
  await send(attacker, router, encodeFunctionData({ abi: R, functionName: "buy", args: [token, 1_000_000n, 0n, attacker, dl] })).catch(() => null);
  const dust = await pub.readContract({ address: token, abi: W, functionName: "balanceOf", args: [attacker] });
  const res = { token, pool, opening: bps(opening), inPool: bps(inPool), dust: bps(dust) };
  console.log(`[preinit ${CHAIN}] ${pad.slice(0, 10)}… ${attack ? "ATTACKED" : "untouched"}: opening buy ${res.opening}% of supply, pool holds ${res.inPool}%, dust back-run ${res.dust}%`);
  return res;
}

test("the live pad: a pre-initialized pool hands the opening buy ~all of the supply (V3/LP stays hidden there)", { skip, timeout: 900_000 }, async () => {
  const hit = await launch(P.pad, P.router, true, 1);
  assert.ok(hit.opening > 90, `live pad, attacked: opening buy ${hit.opening}%`);
});

test("the fixed pad (current Launchpad.sol, deployed by the /owner engine): the attack changes nothing", { skip, timeout: 900_000 }, async () => {
  const clean = await launch(manifest.launchpad, manifest.router, false, 2);
  const hit = await launch(manifest.launchpad, manifest.router, true, 3);
  assert.ok(clean.opening > 0 && clean.opening < 5, `untouched launch: ${clean.opening}%`);
  assert.ok(Math.abs(hit.opening - clean.opening) <= Math.max(0.05, clean.opening * 0.05), `attacked ${hit.opening}% vs untouched ${clean.opening}%`);
  assert.ok(hit.inPool > 50, `the pool still holds the supply (${hit.inPool}%)`);
  assert.ok(hit.dust < 1, `a dust back-run takes a speck (${hit.dust}%)`);
});
