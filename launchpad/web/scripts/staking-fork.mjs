// Rehearse the staking pool on a local fork of Arc mainnet, for the /stocks/arc Stake card and the /owner panel:
//   anvil --fork-url https://arc.drpc.org --port 8547 &   then   node scripts/staking-fork.mjs
// Deploys UniStockStaking at its real CREATE2 address (the committed artifact, impersonating the owner), lists every
// live Uni token, streams 1,000 USDC to UniTSLA over 30 days and gives anvil account 0 some UniTSLA to stake.
// Arc's USDC runs on a native-coin precompile anvil can't execute, so the fork's USDC is swapped for a plain 6-dp
// ERC-20 (contracts test StakeTok), as the Foundry fork tests do.
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createTestClient, createWalletClient, createPublicClient, http, encodeAbiParameters, keccak256, concatHex, encodeDeployData, parseAbi, toHex } from "viem";
import { stakingAddress, OWNER, USDC } from "./staking-plan.mjs";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (p) => JSON.parse(readFileSync(path.join(web, p), "utf8"));
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8547";
const USER = process.env.STAKER ?? "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // anvil account 0
const chain = { id: 5042, name: "Arc fork", nativeCurrency: { name: "USDC", symbol: "USDC", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });
const test = createTestClient({ chain, mode: "anvil", transport: http(RPC) });
const as = (account) => createWalletClient({ chain, account, transport: http(RPC) });
const art = json("lib/generated/stakingArtifact.json");
const assets = json("lib/generated/mirrors-mainnet.json").assets;
const abi = parseAbi(["function listTokens(address[])", "function notifyReward(address,uint256,uint256)", "function mint(address,uint256)", "function approve(address,uint256) returns (bool)"]);
const ok = async (h) => { const r = await pub.waitForTransactionReceipt({ hash: h }); if (r.status !== "success") throw new Error(`reverted ${h}`); };

// 1. a plain ERC-20 at Arc's USDC address
const tok = json("../contracts/out/UniStockStaking.t.sol/StakeTok.json");
await test.setBalance({ address: USER, value: 10n ** 21n });
const h = await as(USER).deployContract({ abi: tok.abi, bytecode: tok.bytecode.object, args: ["USDC", 6] });
const mock = (await pub.waitForTransactionReceipt({ hash: h })).contractAddress;
await test.setCode({ address: USDC, bytecode: await pub.getCode({ address: mock }) });

// 2. the pool at its mainnet address, from the owner
const { address } = stakingAddress(art);
await test.impersonateAccount({ address: OWNER });
await test.setBalance({ address: OWNER, value: 10n ** 21n });
const owner = as(OWNER);
if (((await pub.getCode({ address })) ?? "0x") === "0x") {
  const args = [USDC, OWNER, "0x9b5353970960A6092A5654CAb52502E30a1a1F80", [30n, 90n, 365n].map((d) => d * 86_400n), [10_000n, 15_000n, 25_000n]];
  const init = encodeDeployData({ abi: art.abi, bytecode: art.bytecode, args });
  await ok(await owner.sendTransaction({ to: "0x4e59b44847b379578588920cA78FbF26c0B4956C", data: concatHex([keccak256(toHex("unipad.mirrors.v1:staking.v1")), init]), gas: 6_000_000n }));
}
if (((await pub.getCode({ address })) ?? "0x") === "0x") throw new Error("deploy did not land at the planned address");
const tokens = Object.values(assets).map((a) => a.token);
await ok(await owner.writeContract({ address, abi, functionName: "listTokens", args: [tokens] }));

// 3. 1,000 USDC to UniTSLA over 30 days
await ok(await owner.writeContract({ address: USDC, abi, functionName: "mint", args: [OWNER, 1_000_000_000n] }));
await ok(await owner.writeContract({ address: USDC, abi, functionName: "approve", args: [address, 1_000_000_000n] }));
await ok(await owner.writeContract({ address, abi, functionName: "notifyReward", args: [assets.TSLA.token, 1_000_000_000n, 30n * 86_400n] }));

// 4. 5 UniTSLA for the staker (OpenZeppelin ERC20 balances live at slot 0)
const slot = keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [USER, 0n]));
await test.setStorageAt({ address: assets.TSLA.token, index: slot, value: toHex(5n * 10n ** 18n, { size: 32 }) });
console.log({ staking: address, staker: USER, rpc: RPC });
