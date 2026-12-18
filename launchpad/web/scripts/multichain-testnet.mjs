// TESTNET rehearsal of a multi-chain launch on UniWarpHub with Hyperlane's REAL public-testnet relayers and validators:
// hub on Arbitrum Sepolia, OP Sepolia and Base Sepolia (deterministic deployer, same address), a test home token on
// Arbitrum Sepolia, one deployRoute per chain (the same calls the app sends), then a full loop
// Arb -> OP (lock/mint), OP -> Base (burn/mint), Base -> Arb (burn/release), each waited to delivery.
// Key: launchpad/.env.testnet.local DEPLOYER_PRIVATE_KEY (throwaway, testnet only). State: contracts/crosschain/hub-testnet.json.
//   node --experimental-strip-types scripts/multichain-testnet.mjs
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { createPublicClient, createWalletClient, http, erc20Abi, parseAbi, pad, parseEventLogs, formatUnits, defineChain } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const G = await import("../lib/generated/uniWarpHub.ts");
const H = await import("../lib/generated/hyperlaneCode.ts");
const C = await import("../lib/multichain/core.ts");

const root = new URL("../../", import.meta.url);
const key = readFileSync(new URL(".env.testnet.local", root), "utf8").match(/^DEPLOYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})/m)[1];
const account = privateKeyToAccount(key);
const stateFile = new URL("contracts/crosschain/hub-testnet.json", root);
const st = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : {};
const save = () => writeFileSync(stateFile, JSON.stringify(st, (k, v) => (typeof v === "bigint" ? v.toString() : v), 2));

const RPC = { 421614: "https://sepolia-rollup.arbitrum.io/rpc", 11155420: "https://sepolia.optimism.io", 84532: "https://sepolia.base.org" };
const HOME = 421614;
const MEMBERS = [84532, 421614, 11155420];
const net = (id) => {
  const chain = defineChain({ id, name: String(id), nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 }, rpcUrls: { default: { http: [RPC[id]] } } });
  return { pub: createPublicClient({ chain, transport: http(RPC[id]) }), wal: createWalletClient({ chain, account, transport: http(RPC[id]) }) };
};
const N = Object.fromEntries(MEMBERS.map((id) => [id, net(id)]));
const hubChain = (id) => G.HUB_TESTNET_CHAINS.find((c) => c.domain === id);
const ROUTER = parseAbi([
  "function transferRemote(uint32 destination, bytes32 recipient, uint256 amount) payable returns (bytes32)",
  "function quoteGasPayment(uint32 destination) view returns (uint256)",
  "function owner() view returns (address)",
  "function routers(uint32) view returns (bytes32)",
]);
const MAILBOX = parseAbi(["function delivered(bytes32) view returns (bool)", "event DispatchId(bytes32 indexed messageId)"]);
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

async function send(id, req) {
  const hash = await N[id].wal.sendTransaction(req);
  const rc = await N[id].pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`reverted on ${id}: ${hash}`);
  return rc;
}

// 1. hub on every chain
st.hub = G.HUB_TESTNET;
for (const id of MEMBERS) {
  const code = await N[id].pub.getCode({ address: G.HUB_TESTNET });
  if (code && code !== "0x") { log("hub already on", id); continue; }
  const rc = await send(id, { to: G.HUB_DEPLOYER, data: G.HUB_TESTNET_DEPLOY_DATA });
  log("hub deployed on", id, rc.transactionHash, "gas", rc.gasUsed);
  st[`hubTx_${id}`] = rc.transactionHash;
  save();
}

// 2. a test home token on the home chain (fixed supply, minted to the deployer)
if (!st.token) {
  const art = JSON.parse(readFileSync(new URL("contracts/out/UniWarpHubFork.t.sol/HomeToken.json", root), "utf8"));
  const hash = await N[HOME].wal.deployContract({ abi: art.abi, bytecode: art.bytecode.object });
  const rc = await N[HOME].pub.waitForTransactionReceipt({ hash });
  st.token = rc.contractAddress;
  save();
  log("home token", st.token);
}
const [name, symbol, decimals] = await Promise.all(["name", "symbol", "decimals"].map((f) => N[HOME].pub.readContract({ address: st.token, abi: erc20Abi, functionName: f })));
const spec = C.buildSpec({ home: HOME, token: st.token, name, symbol, decimals, deployer: account.address }, MEMBERS, [], G.HUB_TESTNET_CHAINS.map((c) => c.domain));
const routers = C.hubRouterAddresses(spec, G.HUB_TESTNET_CHAINS, G.HUB_TESTNET, H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE);
st.salt = C.specSalt(spec);
st.routers = routers;
save();

// 3. turn on every chain (home first), exactly the app's deployMember call
const HUB = G.HUB_ABI;
const specArg = { ...spec, ext: [] };
for (const id of [HOME, ...MEMBERS.filter((d) => d !== HOME)]) {
  const code = await N[id].pub.getCode({ address: routers[id] });
  if (code && code !== "0x") { log("route already on", id); continue; }
  const hash = await N[id].wal.writeContract({ address: G.HUB_TESTNET, abi: HUB, functionName: "deployRoute", args: [H.HYP_COLLATERAL_CODE, H.HYP_SYNTHETIC_CODE, specArg] });
  const rc = await N[id].pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`deployRoute reverted on ${id}`);
  log("route on", id, routers[id], "gas", rc.gasUsed);
  st[`routeTx_${id}`] = hash;
  save();
}
for (const id of MEMBERS) {
  const owner = await N[id].pub.readContract({ address: routers[id], abi: ROUTER, functionName: "owner" });
  if (owner !== "0x0000000000000000000000000000000000000000") throw new Error(`router on ${id} has an owner`);
}
log("every router ownerless");

// 4. the loop, each leg waited to delivery by Hyperlane's relayer
const me = pad(account.address, { size: 32 });
async function move(from, to, amount) {
  if (from === HOME) {
    const allowance = await N[from].pub.readContract({ address: st.token, abi: erc20Abi, functionName: "allowance", args: [account.address, routers[from]] });
    if (allowance < amount) await send(from, { to: st.token, data: (await import("viem")).encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [routers[from], amount * 100n] }) });
  }
  const fee = await N[from].pub.readContract({ address: routers[from], abi: ROUTER, functionName: "quoteGasPayment", args: [to] });
  const hash = await N[from].wal.writeContract({ address: routers[from], abi: ROUTER, functionName: "transferRemote", args: [to, me, amount], value: fee + fee / 10n });
  const rc = await N[from].pub.waitForTransactionReceipt({ hash });
  const id = parseEventLogs({ abi: MAILBOX, logs: rc.logs, eventName: "DispatchId" })[0].args.messageId;
  const t0 = Date.now();
  log(`${from} -> ${to}: ${formatUnits(amount, decimals)} sent, fee ${formatUnits(fee, 18)} ETH, message ${id}`);
  while (!(await N[to].pub.readContract({ address: hubChain(to).mailbox, abi: MAILBOX, functionName: "delivered", args: [id] }).catch(() => false))) {
    if (Date.now() - t0 > 40 * 60_000) throw new Error(`not delivered in 40 min: ${id}`);
    await new Promise((r) => setTimeout(r, 10_000));
  }
  const secs = Math.round((Date.now() - t0) / 1000);
  log(`  delivered on ${to} in ${secs}s`);
  return { from, to, amount, fee, tx: hash, messageId: id, secs };
}
const bal = (id) => N[id].pub.readContract({ address: id === HOME ? st.token : routers[id], abi: erc20Abi, functionName: "balanceOf", args: [account.address] });
const unit = 10n ** BigInt(decimals);
st.legs = st.legs ?? [];
if (st.legs.length === 0) st.legs.push(await move(HOME, 11155420, 100n * unit)), save();
if (st.legs.length === 1) st.legs.push(await move(11155420, 84532, 40n * unit)), save();
if (st.legs.length === 2) st.legs.push(await move(84532, HOME, 40n * unit)), save();

const [locked, op, base, opSupply, baseSupply] = await Promise.all([
  N[HOME].pub.readContract({ address: st.token, abi: erc20Abi, functionName: "balanceOf", args: [routers[HOME]] }),
  bal(11155420), bal(84532),
  N[11155420].pub.readContract({ address: routers[11155420], abi: erc20Abi, functionName: "totalSupply" }),
  N[84532].pub.readContract({ address: routers[84532], abi: erc20Abi, functionName: "totalSupply" }),
]);
st.final = { locked: formatUnits(locked, decimals), opBalance: formatUnits(op, decimals), baseBalance: formatUnits(base, decimals) };
save();
if (locked !== opSupply + baseSupply) throw new Error(`supply broken: locked ${locked} != remote ${opSupply + baseSupply}`);
log("OK: locked on home == minted elsewhere ==", formatUnits(locked, decimals), st.final);
