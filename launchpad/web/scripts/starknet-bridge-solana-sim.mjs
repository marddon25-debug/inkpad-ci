// Opt-in (live, read-only):  node --conditions=react-server scripts/starknet-bridge-solana-sim.mjs [OWNER]
// The Solana side of the bridge, DRY-RUN on Solana mainnet (simulateTransaction, signatures
// not checked: nothing is signed or sent): Jupiter's swap (SOL -> USDC) and Layerswap's deposit
// (USDC) exactly as the app builds and checks them, from a wallet that holds both.
import { register } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
delete process.env.KV_REST_API_URL;
const R = await import(`${WEB}/lib/server/starknet/router.ts`);
const B = await import(`${WEB}/lib/server/starknet/bridge.ts`);
const OWNER = process.argv[2] ?? "2ojv9BAiHUrvsm9gxDe7fJSzbNZSJcxZvf8dqmWGHG8S";
const SN = "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
const USDC = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const sim = async (tx) => {
  for (const u of ["https://api.mainnet-beta.solana.com", "https://solana-rpc.publicnode.com"]) {
    const j = await (await fetch(u, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: [tx, { encoding: "base64", sigVerify: false, replaceRecentBlockhash: true }] }) })).json().catch(() => null);
    if (j?.result?.value) return j.result.value;
  }
  throw new Error("no Solana node answered");
};
let pass = 0, fail = 0;
const ok = (n, c, x = "") => (c ? pass++ : fail++, console.log(`${c ? "PASS" : "FAIL"} ${n} ${x}`));
const bal = await R.sourceBalance({ chain: "SOLANA_MAINNET", token: USDC, owner: OWNER });
const sol = await R.sourceBalance({ chain: "SOLANA_MAINNET", token: "11111111111111111111111111111111", owner: OWNER });
ok("balances read (USDC, SOL)", BigInt(bal.raw) > 0n && BigInt(sol.raw) > 0n, `${Number(bal.raw) / 1e6} USDC, ${Number(sol.raw) / 1e9} SOL`);
// 1. Jupiter swap leg, built + checked by the app, then simulated.
const solAmt = Math.min(Number(sol.raw) - 20_000_000, 50_000_000);
const leg = await R.srcLeg({ provider: "jup", fromChainId: R.SOLANA_LIFI_ID, toChainId: R.SOLANA_LIFI_ID, fromToken: "11111111111111111111111111111111", toToken: USDC, fromAmount: String(solAmt), toDecimals: 6, solanaAddress: OWNER });
const s1 = await sim(leg.tx);
ok("Jupiter SOL -> USDC swap simulates", !s1.err, s1.err ? JSON.stringify(s1.err) + " " + (s1.logs ?? []).slice(-3).join(" | ") : `min out ${leg.toAmountMin}`);
// 2. Layerswap's Solana deposit (wallet-signed), built + checked by the app, then simulated.
const amt = Math.floor(Math.min(Number(bal.raw) / 1e6, 3) * 1e6) / 1e6;
const made = await B.createBridge({ direction: "in", network: "SOLANA_MAINNET", sourceToken: "USDC", destinationToken: "USDC", amount: amt, starknetAddress: SN, otherAddress: OWNER, refuel: false });
ok("Layerswap deposit is a wallet-signed Solana tx", made.deposit.kind === "solana");
const s2 = await sim(made.deposit.tx);
ok("Layerswap USDC deposit simulates", !s2.err, s2.err ? JSON.stringify(s2.err) + " " + (s2.logs ?? []).slice(-3).join(" | ") : `${amt} USDC`);
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
