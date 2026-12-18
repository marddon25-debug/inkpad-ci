"use client";
// Browser deploy of the SCANNER-CLEAN pair launcher stack from the owner's own wallet on /owner (no server key), step
// for step what the clean pair launcher deploy broadcasts: ArcCleanLib + ArcPairLib (forge CREATE2, salt 0) ->
// ArcSplitVaultExpiry impl -> ArcV4LauncherPairClean -> PadV4Venue -> ArcDynFeeHookAS (CREATE2, salt mined here for its
// flag bits) -> venue.setHook -> PadFeeRouter -> venue.setFeeRouter -> launcher.wireVenue. The clean pair launcher mints
// a scanner-plain immutable UniPadToken (no transfer hook / owner / setters / limits) paired with USDC or an
// owner-allow-listed Uni stock; the anti-snipe premium + fees live on the hook, the LP locks 90 days then releases to
// the platform. The connected owner wallet keeps ownership. Resumable: addresses are kept per wallet in localStorage and
// each wiring call is skipped when the chain shows it done. After deploy the owner enables Uni-stock quotes with the
// "Allow stocks as pairs" step (setQuote per stock) - a FRESH launcher starts with none allowed.
// Bytecode: lib/generated/arcPairCleanDeploy.bytecode.ts (scripts/gen-arc-pairclean-deploy.mjs), loaded only when this runs.
import { deployContract, readContract, sendTransaction, waitForTransactionReceipt, writeContract, getBytecode } from "wagmi/actions";
import { concat, encodeAbiParameters, getContractAddress, keccak256, parseAbi, padHex, toHex, type Address, type Hex } from "viem";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const ARC_USDC: Address = "0x3600000000000000000000000000000000000000";
const POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const CREATE2: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
export const PAIRCLEAN_FEE_WALLET: Address = "0xa6274c9b22C127143B201294EDdc51C344444444";
const PLATFORM_FEE_BPS = 100;
const APP_FEE_BPS = 30;
const HOOK_FLAGS = (1n << 13n) | (1n << 6n) | (1n << 2n);
const HOOK_MASK = (1n << 14n) - 1n;

const LAUNCHER = parseAbi([
  "constructor(address usdc_, address feeRecipient_, uint16 platformFeeBps_, uint256 creationFeeUsdc_, address splitVaultImpl_)",
  "function venue() view returns (address)",
  "function wireVenue(address venue_)",
]);
const VENUE = parseAbi([
  "constructor(address pad_, address pm_)",
  "function hook() view returns (address)",
  "function feeRouter() view returns (address)",
  "function setHook(address h)",
  "function setFeeRouter(address r)",
]);
const FEE_ROUTER = parseAbi(["constructor(address feeRecipient_, uint16 appFeeBps_)"]);

type Saved = { splitImpl?: Address; launcher?: Address; venue?: Address; hook?: Address; feeRouter?: Address };
const KEY = (owner: Address) => `arcPairCleanDeploy:v1:${owner.toLowerCase()}`;
function load(owner: Address): Saved {
  try { return JSON.parse(localStorage.getItem(KEY(owner)) || "{}") as Saved; } catch { return {}; }
}
function save(owner: Address, s: Saved) {
  try { localStorage.setItem(KEY(owner), JSON.stringify(s)); } catch { /* resume then re-deploys that piece */ }
}
/** Forget a half-finished run (the card's "start over"). */
export function resetArcPairCleanDeploy(owner: Address) {
  try { localStorage.removeItem(KEY(owner)); } catch { /* nothing kept */ }
}

const hasCode = async (address: Address) => {
  const c = await getBytecode(wagmiConfig, { address, chainId: CHAIN_ID });
  return !!c && c !== "0x";
};
async function mined(hash: Hex): Promise<void> {
  const r = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: CHAIN_ID });
  if (r.status !== "success") throw new Error(`Transaction ${hash.slice(0, 10)}… reverted.`);
}
async function create(account: Address, bytecode: Hex): Promise<Address> {
  const hash = await deployContract(wagmiConfig, { account, chainId: CHAIN_ID, abi: [], bytecode });
  const r = await waitForTransactionReceipt(wagmiConfig, { hash, chainId: CHAIN_ID });
  if (r.status !== "success" || !r.contractAddress) throw new Error("Contract creation reverted.");
  return r.contractAddress;
}
/** Through the deterministic CREATE2 deployer forge uses: `salt ++ initCode`. */
async function create2(account: Address, salt: Hex, init: Hex, expect: Address): Promise<Address> {
  await mined(await sendTransaction(wagmiConfig, { account, chainId: CHAIN_ID, to: CREATE2, data: concat([salt, init]) }));
  if (!(await hasCode(expect))) throw new Error("The CREATE2 deploy left no code.");
  return expect;
}
/** The first salt (0, 1, 2…) whose CREATE2 address carries the hook's permission bits. */
function mineHookSalt(init: Hex): { salt: Hex; address: Address } {
  const initHash = keccak256(init);
  for (let i = 0; i < 400_000; i++) {
    const salt = padHex(toHex(i), { size: 32 });
    const address = getContractAddress({ opcode: "CREATE2", from: CREATE2, salt, bytecodeHash: initHash });
    if ((BigInt(address) & HOOK_MASK) === HOOK_FLAGS) return { salt, address };
  }
  throw new Error("No hook salt found.");
}

export type PairCleanDeployResult = { launcher: Address; venue: Address; hook: Address; feeRouter: Address };

/** Runs (or resumes) the whole clean-pair-launcher deploy. `onStep` gets a short line per step for the card. */
export async function deployArcPairCleanLauncher(account: Address, onStep: (s: string) => void): Promise<PairCleanDeployResult> {
  const B = await import("@/lib/generated/arcPairCleanDeploy.bytecode");
  const s = load(account);
  const put = (patch: Saved) => { Object.assign(s, patch); save(account, s); };
  // A kept address whose code is gone (wrong chain, a reverted tx) is redone.
  for (const k of ["splitImpl", "launcher", "venue", "hook", "feeRouter"] as const) {
    if (s[k] && !(await hasCode(s[k]!))) delete s[k];
  }

  // Linked libraries (ArcCleanLib, ArcPairLib): deploy any not already at their CREATE2 salt-0 address.
  for (const lib of B.ARC_PAIRCLEAN_LIBS) {
    if (!(await hasCode(lib.address as Address))) {
      onStep(`Deploying ${lib.name}`);
      await create2(account, padHex("0x0", { size: 32 }), lib.code as Hex, lib.address as Address);
    }
  }
  if (!s.splitImpl) {
    onStep("Deploying the split vault");
    put({ splitImpl: await create(account, B.SPLIT_VAULT_CODE as Hex) });
  }
  if (!s.launcher) {
    onStep("Deploying the clean pair launcher");
    const args = encodeAbiParameters(LAUNCHER[0].inputs, [ARC_USDC, PAIRCLEAN_FEE_WALLET, PLATFORM_FEE_BPS, 0n, s.splitImpl!]);
    put({ launcher: await create(account, concat([B.LAUNCHER_PAIRCLEAN_CODE as Hex, args])) });
  }
  const launcher = s.launcher!;
  const wiredVenue = (await readContract(wagmiConfig, { address: launcher, abi: LAUNCHER, functionName: "venue", chainId: CHAIN_ID })) as Address;
  if (!s.venue && BigInt(wiredVenue) !== 0n) put({ venue: wiredVenue });
  if (!s.venue) {
    onStep("Deploying the pool venue");
    const args = encodeAbiParameters(VENUE[0].inputs, [launcher, POOL_MANAGER]);
    put({ venue: await create(account, concat([B.PAD_V4_VENUE_CODE as Hex, args])) });
  }
  const venue = s.venue!;
  if (!s.hook) {
    onStep("Finding the hook address");
    const init = concat([B.DYN_FEE_HOOK_AS_CODE as Hex, encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [POOL_MANAGER, venue, PAIRCLEAN_FEE_WALLET])]);
    const { salt, address } = mineHookSalt(init);
    if (!(await hasCode(address))) {
      onStep("Deploying the fee hook");
      await create2(account, salt, init, address);
    }
    put({ hook: address });
  }
  const hook = s.hook!;
  if (BigInt((await readContract(wagmiConfig, { address: venue, abi: VENUE, functionName: "hook", chainId: CHAIN_ID })) as Address) === 0n) {
    onStep("Connecting the hook");
    await mined(await writeContract(wagmiConfig, { account, chainId: CHAIN_ID, address: venue, abi: VENUE, functionName: "setHook", args: [hook] }));
  }
  if (!s.feeRouter) {
    onStep("Deploying the app-fee router");
    const args = encodeAbiParameters(FEE_ROUTER[0].inputs, [PAIRCLEAN_FEE_WALLET, APP_FEE_BPS]);
    put({ feeRouter: await create(account, concat([B.PAD_FEE_ROUTER_CODE as Hex, args])) });
  }
  const feeRouter = s.feeRouter!;
  if (BigInt((await readContract(wagmiConfig, { address: venue, abi: VENUE, functionName: "feeRouter", chainId: CHAIN_ID })) as Address) === 0n) {
    onStep("Connecting the fee router");
    await mined(await writeContract(wagmiConfig, { account, chainId: CHAIN_ID, address: venue, abi: VENUE, functionName: "setFeeRouter", args: [feeRouter] }));
  }
  if (BigInt(wiredVenue) === 0n) {
    onStep("Wiring the launcher to the venue");
    await mined(await writeContract(wagmiConfig, { account, chainId: CHAIN_ID, address: launcher, abi: LAUNCHER, functionName: "wireVenue", args: [venue] }));
  }
  return { launcher, venue, hook, feeRouter };
}
