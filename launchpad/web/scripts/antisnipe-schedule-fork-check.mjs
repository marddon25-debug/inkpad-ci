// REHEARSAL (local fork only): the server seed's quote-side discriminator, the launch-time source and the whole tax schedule, against real chain state with time travel. MANIFEST=<switch manifest json> REHEARSAL_KEY=<fork key> node --experimental-strip-types scripts/antisnipe-schedule-fork-check.mjs
import fs from "node:fs";
import { register } from "node:module";
import { createPublicClient, createWalletClient, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const m = await import("../lib/padAntiSnipeMath.ts");
const FORK = "http://127.0.0.1:8651";
const manifest = JSON.parse(fs.readFileSync(process.env.MANIFEST, "utf8"))["bsc-mainnet"];
const account = privateKeyToAccount(process.env.REHEARSAL_KEY);
const read = createPublicClient({ transport: http(FORK) });
const chain = { id: 56, name: "f", nativeCurrency: { name: "n", symbol: "n", decimals: 18 }, rpcUrls: { default: { http: [FORK] } } };
const wallet = createWalletClient({ account, transport: http(FORK), chain });
const abi = parseAbi([
  "struct P { string name; string symbol; string metadataURI; uint8 mode; uint8 category; uint16 taxBps; uint8 lpMode; uint16 launchTaxBps; uint32 launchTaxDuration; address quote; uint32 lockDuration; uint16 holdersBps; uint16 marketingBps; address marketing; }",
  "function launch(P p) returns (address)", "function buy(address,uint256,uint256,uint256) returns (uint256)",
  "function antiSnipe() view returns (uint16,uint16,uint16,uint256,uint256)", "function launchTime() view returns (uint64)",
  "function premiumExemptCount(address) view returns (uint16)", "function setPremiumExempt(address,address[],bool)",
  "function deposit() payable", "function approve(address,uint256) returns (bool)", "function balanceOf(address) view returns (uint256)", "function feeRecipient() view returns (address)", "function base() view returns (address)",
]);
const Z = "0x0000000000000000000000000000000000000000";
const tx = async (o) => { const r = await read.waitForTransactionReceipt({ hash: await wallet.writeContract(o) }); if (r.status !== "success") throw new Error("reverted"); return r; };
const launch = async (pad, lt) => {
  const r = await tx({ address: pad, abi, functionName: "launch", args: [{ name: "D", symbol: "D", metadataURI: "", mode: 1, category: 0, taxBps: 100, lpMode: 0, launchTaxBps: lt, launchTaxDuration: 600, quote: Z, lockDuration: 0, holdersBps: 0, marketingBps: 0, marketing: Z }] });
  const token = r.logs.find((l) => l.address.toLowerCase() === pad.toLowerCase() && l.topics.length > 1).topics[1].replace(/^0x0{24}/, "0x");
  const ts = Number((await read.getBlock({ blockNumber: r.blockNumber })).timestamp);
  return { token, ts };
};
const facts = async (token) => ({ snipe: (await read.readContract({ address: token, abi, functionName: "antiSnipe" })).map(Number), launchTime: Number(await read.readContract({ address: token, abi, functionName: "launchTime" })) });
const oldT = await launch(manifest.replaces, 3000), newT = await launch(manifest.launchpad, 9990);
const fo = await facts(oldT.token), fn = await facts(newT.token);
console.log("OLD pad curve token: antiSnipe()", JSON.stringify(fo.snipe), "-> token carries the launch tax:", fo.snipe[2] > fo.snipe[1], "(not quote-side)");
console.log("NEW pad curve token: antiSnipe()", JSON.stringify(fn.snipe), "-> token carries none:", fn.snipe[2] <= fn.snipe[1], "(quote-side), launchTime == launch block time:", fn.launchTime === newT.ts);
if (!(fo.snipe[2] > fo.snipe[1]) || !(fn.snipe[2] <= fn.snipe[1]) || fn.launchTime !== newT.ts) throw new Error("discriminator assumptions do not hold");
// time travel: the pad's charge equals lib/padAntiSnipeMath at each step
const base = await read.readContract({ address: manifest.launchpad, abi, functionName: "base" }), fee = await read.readContract({ address: manifest.launchpad, abi, functionName: "feeRecipient" });
await tx({ address: base, abi, functionName: "deposit", value: 10n ** 16n });
await tx({ address: base, abi, functionName: "approve", args: [manifest.launchpad, 2n ** 255n] });
const pay = 10n ** 14n;
for (const at of [5, 61, 125, 299, 301, 540, 595, 600, 700]) {
  await read.request({ method: "evm_setNextBlockTimestamp", params: ["0x" + (newT.ts + at).toString(16)] });
  const f0 = await read.readContract({ address: base, abi, functionName: "balanceOf", args: [fee] });
  await tx({ address: manifest.launchpad, abi, functionName: "buy", args: [newT.token, pay, 0n, BigInt(newT.ts + 100000)] });
  const got = (await read.readContract({ address: base, abi, functionName: "balanceOf", args: [fee] })) - f0;
  const prem = m.premiumBpsAt({ startBps: 9990, baseBps: 100, durationSec: 600, startedAt: newT.ts }, newT.ts + at);
  const s = m.buySplit(pay, 10, prem);
  const ok = got - (s.fee + s.premium) <= 1n && (s.fee + s.premium) - got <= 1n;
  console.log(`  t+${String(at).padStart(3)}s  model total ${(prem + 100) / 100}%  coin tax+fee model ${s.fee + s.premium} chain ${got}  ${ok ? "MATCH" : "MISMATCH"}`);
  if (!ok) throw new Error("schedule mismatch");
}
console.log("DISCRIMINATOR + SCHEDULE ON CHAIN: PASS");
