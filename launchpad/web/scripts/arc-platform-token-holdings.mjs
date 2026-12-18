// READ-ONLY report: how much the platform currently holds PER TOKEN in-kind on Arc, i.e. the platform+creator fee the
// afterSwap hook took in the launch TOKEN (exact-input buys) instead of USDC. No key, no wallet, no writes, no sells.
//   node scripts/arc-platform-token-holdings.mjs            (human table)
//   node scripts/arc-platform-token-holdings.mjs --json     (machine)
// Platform's token holdings = the hook's escrowed platform fee (feesOf.pendingPlatformToken, claimable via redeemEscrow)
// PLUS whatever has already been redeemed to the fee wallet (its ERC-20 balance of the token). The lifetime figure is
// feesOf.platformInToken. Sells pay fees in USDC, and the 0.3% app + 3% bundle fees are already USDC, so this is the
// only in-kind pile. ARC_RPC overrides the endpoint.
import { createPublicClient, http, getAddress, parseAbi, formatUnits } from "viem";

const RPC = process.env.ARC_RPC || "https://rpc.mainnet.arc.io";
const CHAIN_ID = 5042;
const FEE_WALLET = getAddress("0xa6274c9b22C127143B201294EDdc51C344444444");
// Every Arc v4 launcher family (current + legacy). Each owns one afterSwap fee hook (launcher.hook()).
const LAUNCHERS = [
  "0x9D8dE010ABCeF3D2f5F24170Bfb94995ba28aD40", // ASX (current default)
  "0x39A8F2ca509596e60C10bE200c98a87E4484A52e", // AS
  "0x58d8Bc87215010AB1693C3e96506f133F44190E9", // Pair
  "0x401761735b64b70e64424dc833615873b6ff4ccc", // v1 (legacy)
  "0x99c09120d75a822b5dcdf1341d2400bc3ea5db34", // Dyn (legacy)
].map(getAddress);

const LAUNCHER_ABI = parseAbi([
  "function hook() view returns (address)",
  "function tokenCount() view returns (uint256)",
  "function allTokens(uint256) view returns (address)",
]);
const HOOK_ABI = parseAbi([
  "function feesOf(address) view returns (uint256 platformInToken, uint256 creatorInToken, uint256 platformInQuote, uint256 creatorInQuote, uint256 pendingPlatformToken, uint256 pendingCreatorToken, uint256 pendingPlatformQuote, uint256 pendingCreatorQuote)",
]);
const ERC20 = parseAbi([
  "function symbol() view returns (string)",
  "function decimals() view returns (uint8)",
  "function balanceOf(address) view returns (uint256)",
]);

const pub = createPublicClient({ chain: { id: CHAIN_ID, name: "Arc", nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } }, transport: http(RPC) });

// Bounded sequential-ish reads: Arc's public RPC drops parallel bursts (see memory: Arc RPC quota throttle).
async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) { const idx = i++; if (idx >= items.length) return; out[idx] = await fn(items[idx], idx); }
  }));
  return out;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Arc's public RPC drops bursts, so a null can be throttling, not a real zero: retry a few times with backoff.
async function read(address, abi, functionName, args = []) {
  for (let i = 0; i < 4; i++) {
    try { return await pub.readContract({ address, abi, functionName, args }); }
    catch { await sleep(300 * (i + 1)); }
  }
  return null;
}

async function main() {
  const json = process.argv.includes("--json");
  const rows = [];
  for (const launcher of LAUNCHERS) {
    const hook = await read(launcher, LAUNCHER_ABI, "hook");
    const n = await read(launcher, LAUNCHER_ABI, "tokenCount");
    if (!hook || BigInt(hook) === 0n || n == null) { if (!json) console.error(`skip ${launcher} (no hook/tokenCount)`); continue; }
    const count = Number(n > 5000n ? 5000n : n);
    const idxs = Array.from({ length: count }, (_, i) => i);
    const tokens = (await mapLimit(idxs, 2, (i) => read(launcher, LAUNCHER_ABI, "allTokens", [BigInt(i)]))).filter(Boolean);
    await mapLimit(tokens, 2, async (token) => {
      const [fees, sym, dec, bal] = await Promise.all([
        read(hook, HOOK_ABI, "feesOf", [token]),
        read(token, ERC20, "symbol"),
        read(token, ERC20, "decimals"),
        read(token, ERC20, "balanceOf", [FEE_WALLET]),
      ]);
      if (!fees) return;
      const pendingPlatformToken = fees[4];
      const lifetimePlatformToken = fees[0];
      const inWallet = bal ?? 0n;
      const held = pendingPlatformToken + inWallet; // claimable escrow + already redeemed to the fee wallet
      if (held === 0n && lifetimePlatformToken === 0n) return;
      const d = Number(dec ?? 18);
      rows.push({ launcher, hook, token: getAddress(token), symbol: sym || "?", decimals: d,
        escrowed: pendingPlatformToken.toString(), inFeeWallet: inWallet.toString(), lifetimeInToken: lifetimePlatformToken.toString(),
        heldHuman: formatUnits(held, d) });
    });
  }
  rows.sort((a, b) => Number(b.heldHuman) - Number(a.heldHuman));
  if (json) { console.log(JSON.stringify({ feeWallet: FEE_WALLET, rpc: RPC, tokens: rows }, null, 2)); return; }
  console.log(`\nPlatform in-kind token holdings on Arc (fee wallet ${FEE_WALLET})\n`);
  if (!rows.length) { console.log("No token-denominated platform fees found (every pool paid its platform fee in USDC)."); return; }
  console.log("SYMBOL           HELD (token)        escrowed(claimable)  inFeeWallet         lifetime     token");
  for (const r of rows) {
    console.log(`${(r.symbol).padEnd(16)} ${r.heldHuman.padEnd(19)} ${formatUnits(BigInt(r.escrowed), r.decimals).padEnd(20)} ${formatUnits(BigInt(r.inFeeWallet), r.decimals).padEnd(19)} ${formatUnits(BigInt(r.lifetimeInToken), r.decimals).padEnd(12)} ${r.token}`);
  }
  console.log(`\n${rows.length} token(s) hold platform fees in-kind. 'escrowed' is redeemable now via the hook's redeemEscrow; nothing is sold by this script.`);
}
main().catch((e) => { console.error(e?.shortMessage || e?.message || e); process.exit(1); });
