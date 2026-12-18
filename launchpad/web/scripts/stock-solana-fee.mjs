// Live, read-only proof of the Solana stock-trade fee leg (lib/stockSolanaTx.ts). Nothing is signed:
// each transaction is built for a real funded holder and SIMULATED (sigVerify off), and the fee
// wallet's balance after the simulation must have risen by exactly the fee.
//
//   node --experimental-strip-types scripts/stock-solana-fee.mjs [feeWallet]
//
// The fee wallet defaults to a wallet that already holds a USDC account (found from recent Jupiter
// swaps), since a USDC fee needs the recipient's associated account to exist.
import { buildSwapWithFee, parseLookupTable, associatedTokenAddress, WSOL } from "../lib/stockSolanaTx.ts";

const RPCS = [process.env.SOLANA_RPC_URL, "https://solana-rpc.publicnode.com", "https://api.mainnet-beta.solana.com"].filter(Boolean);
const JUP = "https://lite-api.jup.ag/swap/v1";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TSLAX = "XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB";
// publicnode refuses some heavy reads (getTokenLargestAccounts): fall through to the next endpoint.
const rpc = async (method, params) => {
  let last = "";
  for (let attempt = 0; attempt < 4; attempt++) {
    for (const url of RPCS) {
      const j = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }).then((r) => r.json()).catch(() => ({ error: { message: "bad response" } }));
      if (!j.error) return j.result;
      last = j.error.message;
    }
    await sleep(2000 * (attempt + 1)); // public endpoints throttle bursts: back off and retry
  }
  throw new Error(`${method}: ${last}`);
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const jget = async (url, init) => { for (let i = 0; i < 5; i++) { const r = await fetch(url, init); if (r.status !== 429) return r.json(); await sleep(2500); } throw new Error("Jupiter 429"); };

// A plain wallet (with SOL for fees) holding at least `minRaw` of `mint`, found among recent
// TSLAx traders (getTokenLargestAccounts is refused or throttled on the public endpoints).
let traders = null;
async function holderOf(mint, minRaw) {
  traders ??= (await rpc("getSignaturesForAddress", [TSLAX, { limit: 60 }])).map((s) => s.signature);
  for (const sig of traders) {
    const t = await rpc("getTransaction", [sig, { maxSupportedTransactionVersion: 0, encoding: "jsonParsed" }]).catch(() => null);
    const owner = t?.transaction?.message?.accountKeys?.[0]?.pubkey;
    if (!owner) continue;
    const oi = await rpc("getAccountInfo", [owner, { encoding: "base64" }]);
    if (oi?.value?.owner !== "11111111111111111111111111111111" || oi.value.lamports < 30_000_000) continue;
    const r = await rpc("getTokenAccountsByOwner", [owner, { mint }, { encoding: "jsonParsed" }]);
    const ok = (r?.value ?? []).some((a) => a.account.data.parsed.info.state !== "frozen" && BigInt(a.account.data.parsed.info.tokenAmount.amount) >= minRaw);
    if (ok) return owner;
  }
  return null;
}

async function feeWalletWithUsdc() {
  const sigs = await rpc("getSignaturesForAddress", ["JUP6LkbZbjS1jKKwapdHNy74zcZ3tLUZoi5QNyVTaV4", { limit: 40 }]);
  for (const s of sigs) {
    const t = await rpc("getTransaction", [s.signature, { maxSupportedTransactionVersion: 0, encoding: "jsonParsed" }]);
    const o = t?.transaction?.message?.accountKeys?.[0]?.pubkey;
    if (!o) continue;
    const r = await rpc("getAccountInfo", [await associatedTokenAddress(o, USDC), { encoding: "base64" }]);
    if (r?.value) return o;
  }
  throw new Error("no fee wallet with a USDC account found");
}

async function run({ label, user, inMint, outMint, amount, feeMint, feeDecimals, feeTo, side }) {
  const bps = 30n;
  const tradeAmount = side === "buy" ? amount - (amount * bps) / 10_000n : amount;
  const q = await jget(`${JUP}/quote?inputMint=${inMint}&outputMint=${outMint}&amount=${tradeAmount}&slippageBps=100&restrictIntermediateTokens=true`);
  if (!q.outAmount) throw new Error(`${label}: no quote ${JSON.stringify(q).slice(0, 200)}`);
  const fee = side === "buy" ? (amount * bps) / 10_000n : (BigInt(q.otherAmountThreshold) * bps) / 10_000n;
  const ixs = await jget(`${JUP}/swap-instructions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ quoteResponse: q, userPublicKey: user, dynamicComputeUnitLimit: true, prioritizationFeeLamports: "auto" }) });
  if (!ixs.swapInstruction) throw new Error(`${label}: ${JSON.stringify(ixs).slice(0, 200)}`);
  const alts = ixs.addressLookupTableAddresses ?? [];
  const accs = alts.length ? (await rpc("getMultipleAccounts", [alts, { encoding: "base64" }])).value : [];
  const lookupTables = Object.fromEntries(alts.map((a, i) => [a, parseLookupTable(accs[i].data[0])]));
  const bh = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])).value;
  const bytes = await buildSwapWithFee({ user, ixs, fee: { mint: feeMint, decimals: feeDecimals, amount: fee, to: feeTo }, blockhash: { blockhash: bh.blockhash, lastValidBlockHeight: BigInt(bh.lastValidBlockHeight) }, lookupTables });
  const watch = feeMint === WSOL ? feeTo : await associatedTokenAddress(feeTo, feeMint);
  const before = await rpc("getAccountInfo", [watch, { encoding: "jsonParsed" }]);
  const sim = await rpc("simulateTransaction", [Buffer.from(bytes).toString("base64"), { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true, accounts: { encoding: "jsonParsed", addresses: [watch] } }]);
  const after = sim.value.accounts?.[0];
  const bal = (a) => (feeMint === WSOL ? BigInt(a?.lamports ?? 0) : BigInt(a?.data?.parsed?.info?.tokenAmount?.amount ?? 0));
  const delta = bal(after) - bal(before?.value);
  const ok = !sim.value.err && delta === fee;
  console.log(`${ok ? "PASS" : "FAIL"} ${label}: fee ${fee} → +${delta} at ${watch.slice(0, 6)}…, err ${JSON.stringify(sim.value.err)}, ${bytes.length} bytes, ${sim.value.unitsConsumed} CU`);
  if (!ok) console.log((sim.value.logs ?? []).slice(-6).join("\n"));
  return ok;
}

const feeTo = process.argv[2] || (await feeWalletWithUsdc());
console.log("fee wallet", feeTo);
const buyer = await holderOf(USDC, 2_000_000n);
const seller = await holderOf(TSLAX, 1_000_000n);
console.log("buyer", buyer, "seller", seller);
let pass = true;
if (buyer) {
  pass = (await run({ label: "buy TSLAx with SOL, fee in SOL", user: process.env.SOL_BUYER || seller || buyer, inMint: WSOL, outMint: TSLAX, amount: 20_000_000n, feeMint: WSOL, feeDecimals: 9, feeTo, side: "buy" })) && pass;
  await sleep(1500);
  pass = (await run({ label: "buy TSLAx with USDC, fee in USDC", user: buyer, inMint: USDC, outMint: TSLAX, amount: 2_000_000n, feeMint: USDC, feeDecimals: 6, feeTo, side: "buy" })) && pass;
}
if (seller) {
  await sleep(1500);
  pass = (await run({ label: "sell TSLAx for USDC, fee in USDC", user: seller, inMint: TSLAX, outMint: USDC, amount: 1_000_000n, feeMint: USDC, feeDecimals: 6, feeTo, side: "sell" })) && pass;
  await sleep(1500);
  pass = (await run({ label: "sell TSLAx for SOL, fee in SOL", user: seller, inMint: TSLAX, outMint: WSOL, amount: 1_000_000n, feeMint: WSOL, feeDecimals: 9, feeTo, side: "sell" })) && pass;
}
if (!buyer || !seller) { console.log("FAIL: no funded holder found to simulate with"); pass = false; }
process.exit(pass ? 0 : 1);
