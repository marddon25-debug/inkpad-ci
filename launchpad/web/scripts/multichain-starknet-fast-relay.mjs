// MAINNET proof of the Starknet FAST LANE (lib/server/multichain/starknetRelay.ts): moves 1 dust token Arc -> Starknet on
// the route the --arc dust run built (contracts/crosschain/starknet-arc-dust.json), then delivers it ourselves the moment
// both Arc validators signed, racing Hyperlane's relayer. Prints when each signature appeared and who delivered.
// The dust Starknet account is the relayer here (it pays the process gas). Tokens stay on Starknet (moving back costs
// Hyperlane's flat 10.178 STRK). ARC_RPC overrides Arc's public endpoint; N=<runs> (default 1).
//   node --experimental-strip-types scripts/multichain-starknet-fast-relay.mjs
import { readFileSync } from "node:fs";
import { register, createRequire } from "node:module";
import { createPublicClient, createWalletClient, http, erc20Abi, parseAbi, defineChain, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const require = createRequire(new URL("../package.json", import.meta.url));
const { hash, ec } = require("starknet");
const root = new URL("../../", import.meta.url);
const st = JSON.parse(readFileSync(new URL("contracts/crosschain/starknet-arc-dust.json", root), "utf8"));
const snKey = JSON.parse(readFileSync(new URL("contracts/crosschain/.starknet-mainnet-dust/account.json", root), "utf8")).privateKey;
process.env.MULTICHAIN_STARKNET_RELAYER_ACCOUNT_MAINNET = st.starknetAccount;
process.env.MULTICHAIN_STARKNET_RELAYER_KEY_MAINNET = snKey;
const ARC_RPC = process.env.ARC_RPC || "https://rpc.mainnet.arc.io";
process.env.MULTICHAIN_RELAY_ARC_RPC = ARC_RPC;
const R = await import("../lib/server/multichain/starknetRelay.ts");
const SN = await import("../lib/multichain/starknet.ts");
const evm = privateKeyToAccount(readFileSync(new URL(".env.mainnet-dust.local", root), "utf8").match(/^DUST_EVM_KEY=(0x[0-9a-fA-F]{64})/m)[1]);
const chain = defineChain({ id: 5042, name: "Arc", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [ARC_RPC] } } });
const pc = createPublicClient({ chain, transport: http(ARC_RPC) });
const wc = createWalletClient({ chain, account: evm, transport: http(ARC_RPC) });
const ROUTER = parseAbi(["function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)", "function quoteGasPayment(uint32) view returns (uint256)"]);
const W = SN.STARKNET_WARP.mainnet;
const unit = 10n ** 18n / 1000n; // 0.001 token per run
const log = (...a) => console.log(new Date().toISOString().slice(11, 23), ...a);
const runs = Number(process.env.N ?? 1);
const out = [];
for (let i = 0; i < runs; i++) {
  if ((await pc.readContract({ address: st.token, abi: erc20Abi, functionName: "allowance", args: [evm.address, st.router] })) < unit) {
    const h = await wc.sendTransaction({ to: st.token, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [st.router, 10n ** 18n] }) });
    await pc.waitForTransactionReceipt({ hash: h });
  }
  const fee = await pc.readContract({ address: st.router, abi: ROUTER, functionName: "quoteGasPayment", args: [W.domain] });
  const t0 = Date.now();
  const h = await wc.writeContract({ address: st.router, abi: ROUTER, functionName: "transferRemote", args: [W.domain, SN.starknetRouter(st.starknetAccount), unit], value: fee + fee / 10n });
  const rc = await pc.waitForTransactionReceipt({ hash: h, pollingInterval: 250 });
  if (rc.status !== "success") throw new Error("transferRemote reverted");
  const sent = Date.now() - t0;
  log(`run ${i + 1}: Arc tx confirmed in ${sent} ms`, h);
  const r = await R.relayToStarknet(5042, h);
  const total = Date.now() - t0;
  log(`run ${i + 1}: delivered=${r.delivered} by=${r.by} signed after ${r.signedMs} ms of waiting, total ${total} ms`, r.tx ?? "", r.error ?? "");
  out.push({ arcMs: sent, signedMs: r.signedMs, totalMs: total, by: r.by, delivered: r.delivered, tx: h, process: r.tx });
}
console.log(JSON.stringify(out));
process.exit(out.every((o) => o.delivered) ? 0 : 1);
