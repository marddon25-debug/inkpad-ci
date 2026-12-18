// REHEARSAL ONLY (anvil fork, anvil's public key). Logs each launch's gas: on HyperEVM a tx above 3,000,000 needs a big block.
// Originally ../pad-v3-2026-09-26 smoke-v3.mjs: launchAt against a pairing asset, then check
// the pool opened at exactly CAP_UNITS * mcapUnitOf(asset), and that an opening buy lands.
import { register } from "node:module";
register(new URL("file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/scripts/ts-esm-hook.mjs"));
const { createPublicClient, createWalletClient, http, parseAbi, getAddress, parseEventLogs, defineChain, erc20Abi } = await import("file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/node_modules/viem/_esm/index.js");
const { privateKeyToAccount } = await import("file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/node_modules/viem/_esm/accounts/index.js");
const { launchpadAbi } = await import("file:///Users/shinshi/Desktop/Desktop/pushapp/launchpad/web/lib/generated/launchpad.abi.ts");
const { PK, RPC, PAD, QUOTE, CAP_UNITS, BUY_IN } = process.env;
const pub = createPublicClient({ transport: http(RPC) });
const id = await pub.getChainId();
const chain = defineChain({ id, name: "fork", nativeCurrency: { name: "n", symbol: "N", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });
const account = privateKeyToAccount(PK);
const wallet = createWalletClient({ account, chain, transport: http(RPC) });
const pad = getAddress(PAD);
const zero = "0x0000000000000000000000000000000000000000";
const quote = QUOTE && QUOTE !== zero ? getAddress(QUOTE) : zero;
const base = await pub.readContract({ address: pad, abi: launchpadAbi, functionName: "base" });
const q = quote === zero ? base : quote;
const unit = await pub.readContract({ address: pad, abi: launchpadAbi, functionName: "mcapUnitOf", args: [q] });
const units = BigInt(CAP_UNITS);
const want = units * unit;
const buyIn = BigInt(BUY_IN || "0");
const params = { name: "Smoke", symbol: "SMK", metadataURI: "data:,", mode: 0, category: 0, taxBps: 0, lpMode: 0, launchTaxBps: 0, launchTaxDuration: 0, quote, lockDuration: 0, holdersBps: 0, marketingBps: 0, marketing: zero };
const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600) + 10n ** 6n;
async function send(req) { const h = await wallet.writeContract(req); const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== "success") throw new Error("reverted " + h); return r; }
async function launch(amount) {
  if (amount > 0n) {
    if (quote === zero) await send({ address: base, abi: parseAbi(["function deposit() payable"]), functionName: "deposit", value: amount });
    await send({ address: q, abi: erc20Abi, functionName: "approve", args: [pad, amount] });
  }
  const r = await send({ address: pad, abi: launchpadAbi, functionName: "launchAt", args: [params, units, 0, amount, amount > 0n ? 1n : 0n, deadline] });
  console.log(`GAS launchAt (${amount > 0n ? "with opening buy" : "no buy"}) on ${q}: ${r.gasUsed}`);
  const ev = parseEventLogs({ abi: launchpadAbi, eventName: "Launched", logs: r.logs });
  return getAddress(ev[0].args.token);
}
const token = await launch(0n);
const pool = await pub.readContract({ address: pad, abi: launchpadAbi, functionName: "poolOf", args: [token] });
const poolAbi = parseAbi(["function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)", "function token0() view returns (address)"]);
const [sp] = await pub.readContract({ address: pool, abi: poolAbi, functionName: "slot0" });
const t0 = await pub.readContract({ address: pool, abi: poolAbi, functionName: "token0" });
const S = 10n ** 27n, Q96 = 1n << 96n, px = sp * sp;
const got = t0.toLowerCase() === token.toLowerCase() ? (px / Q96) * S / Q96 : S * Q96 / (px / Q96);
const diff = got > want ? got - want : want - got;
if (diff * 1000n > want) { console.error(`SMOKE FAIL: opened at ${got}, wanted ${want}`); process.exit(1); }
console.log(`SMOKE v3 open ok on ${q}: ${units} units x ${unit} = FDV raw ${want}, pool says ${got}`);
if (buyIn > 0n) {
  const t2 = await launch(buyIn);
  const bal = await pub.readContract({ address: t2, abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
  if (bal <= 0n) { console.error("SMOKE FAIL: opening buy bought nothing"); process.exit(1); }
  console.log(`SMOKE v3 open+buy ok: creator holds ${bal} of ${t2}`);
}
