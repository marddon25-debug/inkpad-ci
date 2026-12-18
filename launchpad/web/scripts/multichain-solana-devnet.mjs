// LIVE rehearsal of a Solana member, Solana DEVNET (Hyperlane domain solanadevnet 1399811151) + the testnet hub on
// Arbitrum Sepolia (home), OP Sepolia and Base Sepolia, with Hyperlane's REAL testnet relayer and validators.
// It runs the web app's own code: lib/client/multichainSolana.ts (with a keypair in place of the wallet) for Solana,
// and the hub's deployRoute (the app's deployMember call) for the EVM chains. Order as in the app: Solana first, then
// home, then the other EVM chains. Then a round trip, each leg waited to delivery:
//   Arbitrum Sepolia (lock) -> Solana (mint), Solana (burn) -> Base Sepolia (mint), Base Sepolia (burn) -> Solana (mint).
// (Not OP Sepolia: devnet's IGP has no gas price for it, so Solana -> OP reverts; see SOLANA_IGP_MISSING.)
// Keys (throwaway, testnet only): launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (EVM, the token's creator) and
// contracts/solana/.devnet/hyperlane/deployer.json (Solana creator). Page keys + state: contracts/crosschain/hub-testnet-solana.json.
//   node --experimental-strip-types scripts/multichain-solana-devnet.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { register } from "node:module";
import { createPublicClient, createWalletClient, http, erc20Abi, parseAbi, pad, parseEventLogs, formatUnits, defineChain, encodeFunctionData } from "viem";
import { privateKeyToAccount } from "viem/accounts";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const G = await import("../lib/generated/uniWarpHub.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");
const C = await import("../lib/multichain/core.ts");
const S = await import("../lib/multichain/solana.ts");
const M = await import("../lib/client/multichainSolana.ts");
const { solRpc } = await import("../lib/sol/padSol.ts");
const kit = await import("@solana/kit");

const root = new URL("../../", import.meta.url);
const key = readFileSync(new URL(".env.testnet.local", root), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const account = privateKeyToAccount(key);
const stateFile = process.env.STATE_FILE ? new URL(`file://${process.env.STATE_FILE}`) : new URL("contracts/crosschain/hub-testnet-solana.json", root);
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, `${JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2)}\n`);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// ── Solana side ──
const net = S.SOLANA_WARP.testnet;
const rpc = solRpc(process.env.SOLANA_DEVNET_RPC || net.rpcUrl);
const solKey = await kit.createKeyPairFromBytes(Uint8Array.from(JSON.parse(readFileSync(process.env.SOLANA_KEY || new URL("contracts/solana/.devnet/hyperlane/deployer.json", root), "utf8"))));
const solAddr = await kit.getAddressFromPublicKey(solKey.publicKey);
const signer = { address: solAddr, sign: (txs) => Promise.all(txs.map((tx) => kit.partiallySignTransaction([solKey], tx))) };
st.memberKeys = st.memberKeys ?? M.newMemberKeys(); // the page's keys (localStorage in the app)
save();
const keys = await M.loadKeys(st.memberKeys);
log("solana creator", solAddr, (Number(await rpc.getBalance(solAddr)) / 1e9).toFixed(4), "SOL; program", keys.program);

// ── EVM side ──
const RPC = { 421614: "https://sepolia-rollup.arbitrum.io/rpc", 11155420: "https://sepolia.optimism.io", 84532: "https://sepolia.base.org" };
const HOME = 421614;
const EVM = [421614, 11155420, 84532];
const N = Object.fromEntries(EVM.map((id) => {
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC[id]] } } });
  return [id, { pub: createPublicClient({ chain, transport: http(RPC[id]) }), wal: createWalletClient({ chain, account, transport: http(RPC[id]) }) }];
}));
const ROUTER = parseAbi([
  "function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)",
  "function quoteGasPayment(uint32 destination) view returns (uint256)",
  "function owner() view returns (address)",
  "function routers(uint32) view returns (bytes32)",
]);
const MAILBOX = parseAbi(["function delivered(bytes32) view returns (bool)", "event DispatchId(bytes32 indexed messageId)"]);
const TOKEN = "0xedad2a2b3e5e685f5ad2fa80a210eb8ed753d9c9"; // the hub's test home token (multichain-testnet.mjs)
const [name, symbol, decimals] = await Promise.all(["name", "symbol", "decimals"].map((f) => N[HOME].pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: f })));

// The spec carries the Solana program id BEFORE any EVM chain is on.
const spec = C.buildSpec({ home: HOME, token: TOKEN, name, symbol, decimals, deployer: account.address }, EVM,
  [{ domain: net.domain, router: S.programRouter(keys.program), gas: S.GAS_TO_SOLANA }], G.HUB_TESTNET_CHAINS.map((c) => c.domain));
const routers = C.hubRouterAddresses(spec, G.HUB_TESTNET_CHAINS, G.HUB_TESTNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
const members = S.solanaMembers(spec, routers);
Object.assign(st, { hub: G.HUB_TESTNET, token: TOKEN, program: keys.program, salt: C.specSalt(spec), routers, solanaCreator: solAddr });
save();

// 1. Solana first, through the app's own setup
const program = Uint8Array.from(readFileSync(new URL(`public/hyperlane/${S.SYNTHETIC_SO.file}`, new URL("../", import.meta.url))));
const t0 = Date.now();
await M.runSolanaSetup({
  rpc, net, signer, keys, program: await M.pinnedProgram(async () => program), name, symbol, evmDecimals: decimals, members,
  onProgress: (p) => { if (p.stage !== "write" || (p.done ?? 0) % 60 < 6) log(`[${p.stage}] ${p.text}`); },
});
const pdas = await S.warpPdas(keys.program, net.mailbox);
const check = await M.readSolanaMember(rpc, { net, program: keys.program, pdas, name, symbol, evmDecimals: decimals, members });
if (check.problems.length) throw new Error(check.problems.join(" | "));
st.solanaSetupSecs = st.solanaSetupSecs ?? Math.round((Date.now() - t0) / 1000);
st.mint = pdas.mint;
save();
log("solana member verified: immutable, ownerless, routers", members.map((m) => m.domain).join(","));
if (process.env.SOLANA_ONLY) process.exit(0); // local-validator rehearsal of the Solana half (no relayer there)

// 2. EVM chains, home first: exactly the app's deployMember call
const specArg = { ...spec, ext: spec.ext.map((m) => ({ ...m })) };
for (const id of [HOME, ...EVM.filter((d) => d !== HOME)]) {
  const code = await N[id].pub.getCode({ address: routers[id] });
  if (code && code !== "0x") { log("route already on", id); continue; }
  const hash = await N[id].wal.writeContract({ address: G.HUB_TESTNET, abi: G.HUB_ABI, functionName: "deployRoute", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, specArg] });
  const rc = await N[id].pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`deployRoute reverted on ${id}`);
  log("route on", id, routers[id], "gas", rc.gasUsed);
  st[`routeTx_${id}`] = hash;
  save();
}
for (const id of EVM) {
  const [owner, sol] = await Promise.all([
    N[id].pub.readContract({ address: routers[id], abi: ROUTER, functionName: "owner" }),
    N[id].pub.readContract({ address: routers[id], abi: ROUTER, functionName: "routers", args: [net.domain] }),
  ]);
  if (owner !== "0x0000000000000000000000000000000000000000") throw new Error(`router on ${id} has an owner`);
  if (sol.toLowerCase() !== S.programRouter(keys.program)) throw new Error(`router on ${id} enrolls ${sol} for Solana`);
}
log("every EVM router ownerless and enrolls the Solana program");

// 3. the round trip
const unit = 10n ** BigInt(decimals);
const solTo = `0x${S.hex(S.keyBytes(solAddr))}`;
async function evmToSolana(from, amount) {
  if (from === HOME) {
    const allowance = await N[from].pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "allowance", args: [account.address, routers[from]] });
    if (allowance < amount) {
      const h = await N[from].wal.sendTransaction({ to: TOKEN, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [routers[from], amount * 100n] }) });
      await N[from].pub.waitForTransactionReceipt({ hash: h });
    }
  }
  const fee = await N[from].pub.readContract({ address: routers[from], abi: ROUTER, functionName: "quoteGasPayment", args: [net.domain] });
  const hash = await N[from].wal.writeContract({ address: routers[from], abi: ROUTER, functionName: "transferRemote", args: [net.domain, solTo, amount], value: fee + fee / 10n });
  const rc = await N[from].pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`transferRemote reverted on ${from}`);
  const id = parseEventLogs({ abi: MAILBOX, logs: rc.logs, eventName: "DispatchId" })[0].args.messageId;
  const start = Date.now();
  log(`${from} -> solana: ${formatUnits(amount, decimals)} sent, fee ${formatUnits(fee, 18)} ETH, message ${id}`);
  while (!(await M.deliveredOnSolana(rpc, net, id).catch(() => false))) {
    if (Date.now() - start > 40 * 60_000) throw new Error(`not delivered in 40 min: ${id}`);
    await new Promise((r) => setTimeout(r, 10_000));
  }
  const secs = Math.round((Date.now() - start) / 1000);
  log(`  delivered on Solana in ${secs}s`);
  return { from, to: net.domain, amount, fee, tx: hash, messageId: id, secs };
}
async function solanaToEvm(to, amountLocal) {
  const before = await rpc.getBalance(solAddr);
  const r = await M.moveFromSolana({ rpc, net, program: keys.program, signer, destination: to, recipient: account.address, amount: amountLocal });
  const start = Date.now();
  const mb = G.HUB_TESTNET_CHAINS.find((c) => c.domain === to).mailbox;
  log(`solana -> ${to}: ${Number(amountLocal) / 1e9} sent (${r.signature}), message ${r.messageId}`);
  while (!(await N[to].pub.readContract({ address: mb, abi: MAILBOX, functionName: "delivered", args: [r.messageId] }).catch(() => false))) {
    if (Date.now() - start > 40 * 60_000) throw new Error(`not delivered in 40 min: ${r.messageId}`);
    await new Promise((res) => setTimeout(res, 10_000));
  }
  const secs = Math.round((Date.now() - start) / 1000);
  log(`  delivered on ${to} in ${secs}s`);
  return { from: net.domain, to, amount: amountLocal * 10n ** 9n, lamportsSpent: before - (await rpc.getBalance(solAddr)), tx: r.signature, messageId: r.messageId, secs };
}

st.legs = st.legs ?? [];
if (st.legs.length === 0) st.legs.push(await evmToSolana(HOME, 30n * unit)), save();
if (st.legs.length === 1) st.legs.push(await solanaToEvm(84532, 12n * 10n ** 9n)), save();
if (st.legs.length === 2) st.legs.push(await evmToSolana(84532, 5n * unit)), save();

// 4. one supply: locked on home == copies on OP + Base + Solana
const [locked, opSupply, baseSupply] = await Promise.all([
  N[HOME].pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "balanceOf", args: [routers[HOME]] }),
  N[11155420].pub.readContract({ address: routers[11155420], abi: erc20Abi, functionName: "totalSupply" }),
  N[84532].pub.readContract({ address: routers[84532], abi: erc20Abi, functionName: "totalSupply" }),
]);
const solSupply = (await M.readSolanaMember(rpc, { net, program: keys.program, pdas, name, symbol, evmDecimals: decimals, members })).supply;
st.final = { locked: formatUnits(locked, decimals), op: formatUnits(opSupply, decimals), base: formatUnits(baseSupply, decimals), solana: (Number(solSupply) / 1e9).toString() };
save();
if (locked !== opSupply + baseSupply + solSupply * 10n ** 9n) throw new Error(`supply broken: ${JSON.stringify(st.final)}`);
log("OK: locked on home == copies on OP + Base + Solana", st.final);

