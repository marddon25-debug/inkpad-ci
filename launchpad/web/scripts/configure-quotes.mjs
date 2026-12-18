#!/usr/bin/env node
// Allow-list a Launchpad's pairing assets and set each one's opening-cap unit, in ONE
// transaction, then read every one of them back.
//
// WHY NODE AND NOT A FORGE SCRIPT. Forge runs a script through its OWN local EVM before it
// sends anything, at the project's `evm_version` (berlin here). `setQuotes` asks each asset for
// `decimals()`, and a token compiled for Shanghai or later (Robinhood's USDe is one) executes
// PUSH0, which that local EVM refuses as `NotActivated` - so the forge run died before a single
// transaction left, on a call the real chain answers happily. Here the simulation IS the chain:
// `eth_call` on the real node, then the send.
//
// THE KEY comes from the environment (PK) and nowhere else - never an argument, never a file.
//
//   PK=… RPC=https://… EXPECT_CHAIN_ID=4663 PAD=0x… QUOTES=0xA,0xB UNITS=500000000000000,0 \
//     node scripts/configure-quotes.mjs
//
// UNITS[i] is the raw quote per opening-cap unit, 0 = one whole token. The deploy takes both
// lists from lib/generated/capUnits.json (scripts/cap-units.mjs), which the create page reads.
import { createPublicClient, createWalletClient, defineChain, getAddress, http, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const { PK, RPC, PAD, QUOTES, UNITS, EXPECT_CHAIN_ID } = process.env;
const VERIFY_ONLY = process.argv.includes("--verify-only");
const fail = (m) => { console.error(`configure-quotes: ${m}`); process.exit(1); };
if (!VERIFY_ONLY && (!PK || !/^0x[0-9a-fA-F]{64}$/.test(PK))) fail("PK must be set in the environment");
if (!RPC || !/^https?:\/\//.test(RPC)) fail("RPC must be an http(s) URL");
if (!PAD) fail("PAD is required");
const quotes = (QUOTES ?? "").split(",").filter(Boolean).map((a) => getAddress(a));
const units = (UNITS ?? "").split(",").filter((x) => x !== "").map((u) => BigInt(u));
if (!quotes.length || quotes.length !== units.length) fail("QUOTES and UNITS must pair up");

const abi = parseAbi([
  "function admin() view returns (address)",
  "function setQuotes(address[] quotes, bool allowed, uint256[] units)",
  "function quoteAllowed(address) view returns (bool)",
  "function mcapUnit(address) view returns (uint256)",
]);
const pub = createPublicClient({ transport: http(RPC, { timeout: 30_000 }) });
const chainId = await pub.getChainId();
if (chainId !== Number(EXPECT_CHAIN_ID)) fail(`RPC serves chain ${chainId}, expected ${EXPECT_CHAIN_ID}`);
// Multicall3 sits at the canonical address on all four served chains (3,808 bytes, measured):
// the read-back is ONE request. 192 separate reads tripped Robinhood's Cloudflare layer into
// 403 challenge pages on 2026-09-26, after the transaction itself had already landed.
const chain = defineChain({
  id: chainId, name: `chain-${chainId}`, nativeCurrency: { name: "native", symbol: "NATIVE", decimals: 18 },
  rpcUrls: { default: { http: [RPC] } },
  contracts: { multicall3: { address: "0xcA11bde05977b3631167028862bE2a173976CA11" } },
});
const pub2 = createPublicClient({ chain, transport: http(RPC, { timeout: 30_000 }) });
const pad = getAddress(PAD);
// A chain with NO Multicall3 (GenLayer Bradbury 4221, BNB New L1 devnet 1105, measured 2026-11-10): the
// multicall answered "0x" and the read-back died after setQuotes had landed. There the assets are read
// one by one (such a chain pairs against one or two). An unanswered eth_getCode is NOT "no Multicall3":
// only a clean, empty answer switches paths.
let hasMulticall3 = true;
try {
  const code = await pub.getCode({ address: "0xcA11bde05977b3631167028862bE2a173976CA11" });
  hasMulticall3 = !!code && code !== "0x";
} catch { /* keep the one-request path */ }

async function readBack() {
  for (let attempt = 1; ; attempt++) {
    try {
      const contracts = quotes.flatMap((q) => [
        { address: pad, abi, functionName: "quoteAllowed", args: [q] },
        { address: pad, abi, functionName: "mcapUnit", args: [q] },
      ]);
      let rows;
      if (hasMulticall3) rows = await pub2.multicall({ allowFailure: false, contracts });
      else { rows = []; for (const c of contracts) rows.push(await pub.readContract(c)); }
      let bad = 0;
      quotes.forEach((_, i) => { if (rows[2 * i] !== true || rows[2 * i + 1] !== units[i]) bad++; });
      return bad;
    } catch (e) {
      // An unanswered read is not a mismatch. Wait and ask again; give up only after a while.
      if (attempt >= 8) throw e;
      await new Promise((r) => setTimeout(r, 5_000 * attempt));
    }
  }
}

let rcpt = null;
let hash = null;
if (!VERIFY_ONLY) {
  const account = privateKeyToAccount(PK);
  const admin = await pub.readContract({ address: pad, abi, functionName: "admin" });
  if (admin.toLowerCase() !== account.address.toLowerCase()) fail(`signer ${account.address} is not the pad's admin ${admin}`);
  const { request } = await pub.simulateContract({ account, chain, address: pad, abi, functionName: "setQuotes", args: [quotes, true, units] });
  const wallet = createWalletClient({ account, chain, transport: http(RPC, { timeout: 30_000 }) });
  hash = await wallet.writeContract(request);
  console.log(`TX ${hash}`);
  rcpt = await pub.waitForTransactionReceipt({ hash, timeout: 300_000 });
  if (rcpt.status !== "success") fail(`setQuotes reverted in ${hash}`);
}

const bad = await readBack();
if (bad) fail(`${bad} of ${quotes.length} pairing assets did not read back as set`);
console.log(`CONFIGURED ${quotes.length} pairing assets`);
if (rcpt) console.log(`RECEIPT ${JSON.stringify({ hash, block: rcpt.blockNumber.toString(), gasUsed: rcpt.gasUsed.toString(), effectiveGasPrice: (rcpt.effectiveGasPrice ?? 0n).toString() })}`);
