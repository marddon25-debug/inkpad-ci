// Opt-in (live, read-only):  node --conditions=react-server scripts/starknet-bridge-out-sim.mjs [NETWORK,...]
// Builds the REAL one-signature out-of-Starknet transaction (fee + AVNU swap when needed +
// Layerswap deposit) for many tokens and destinations, and DRY-RUNS each on Starknet mainnet
// from a large holder (simulation only: nothing is signed or sent). Checks the transaction
// succeeds and that Layerswap's deposit receives exactly what its swap expects.
import { register } from "node:module";
const WEB = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
register(new URL(`file://${WEB}/scripts/ts-esm-hook.mjs`));
delete process.env.KV_REST_API_URL;
const O = await import(`${WEB}/lib/server/starknet/bridgeOut.ts`);
const SIM = await import(`${WEB}/lib/server/starknet/sim.ts`);
// A large exchange hot wallet on Starknet: holds STRK, ETH, USDC, USDT (dry runs only).
const HOLDER = process.env.HOLDER ?? "0x0213c67ed78bc280887234fe5ed5e77272465317978ae86c25a71531d9332a2d";
const T = {
  STRK: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
  ETH: "0x049d36570d4e46f48e99674bd3fcc84644ddd6b96f7c741b1562b82f9e004dc7",
  USDC: "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb",
  USDT: "0x068f5c6a61780768455de69077e07e89787839bf8166decfbf92b645209c0fb8",
};
const DEST = { evm: "0x000000000000000000000000000000000000dEaD", solana: "9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM", tron: "TQn9Y2khEsLJW1ChVWFMSMeRDow5KcbLSE" };
const CASES = [
  ["BASE_MAINNET", "USDC", "USDC", "20"], ["BASE_MAINNET", "STRK", "USDC", "200"], ["BASE_MAINNET", "ETH", "ETH", "0.006"],
  ["ARBITRUM_MAINNET", "ETH", "ETH", "0.006"], ["ARBITRUM_MAINNET", "USDT", "USDC", "20"], ["ARBITRUM_MAINNET", "STRK", "ETH", "200"],
  ["BSC_MAINNET", "USDC", "USDC", "20"], ["BSC_MAINNET", "STRK", "USDT", "200"], ["ETHEREUM_MAINNET", "USDC", "USDC", "40"],
  ["SOLANA_MAINNET", "USDC", "USDC", "20"], ["SOLANA_MAINNET", "STRK", "USDC", "200"], ["TRON_MAINNET", "USDT", "USDT", "20"],
  ["POLYGON_MAINNET", "USDC", "USDC", "20"], ["OPTIMISM_MAINNET", "ETH", "ETH", "0.006"], ["PLASMA_MAINNET", "USDT", "USDT0", "20"],
];
const only = process.argv[2] ? process.argv[2].split(",") : null;
const nets = await O.outNetworks();
let pass = 0, fail = 0;
for (const [network, from, to, amount] of CASES) {
  if (only && !only.includes(network)) continue;
  const n = nets.find((x) => x.name === network);
  const req = { token: T[from], amount, network, destToken: to, destAddress: DEST[n?.type] ?? DEST.evm, starknetAddress: HOLDER };
  try {
    if (!n) throw new Error("network not offered");
    const plan = await O.planOut(req);
    const r = plan.routes[0];
    const built = await O.createOut({ ...req, via: r.bridgeToken });
    const sim = await SIM.simulateCalls(HOLDER, built.calls);
    if (!sim.ok) throw new Error("reverts: " + String(sim.revertReason).slice(0, 160));
    // The Layerswap transfer is the call right before `watch`: it must move exactly its amount.
    const wi = built.calls.findIndex((c) => c.entry_point === "watch");
    const dep = built.calls[wi - 1];
    const amt = BigInt(dep.calldata[1]) + (BigInt(dep.calldata[2]) << 128n);
    const got = SIM.tokenDeltas(sim.events, dep.calldata[0]);
    const moved = [...got.entries()].some(([tok, v]) => BigInt(tok) === BigInt(dep.contract_address) && v === amt);
    console.log(`PASS ${network} ${amount} ${from} -> ${r.receive.toFixed(6)} ${to} via ${r.via} | ${built.calls.map((c) => c.entry_point).join(",")} | deposit ${amt}${moved ? " = received by Layerswap" : ""}`);
    if (!moved) throw new Error("Layerswap's deposit address did not receive exactly the deposit amount");
    pass++;
  } catch (e) {
    console.log(`FAIL ${network} ${amount} ${from} -> ${to}: ${e.message}`);
    fail++;
  }
}
console.log(`\n${pass} passed, ${fail} failed`);
