"use client";
// Browser deploy of the Arc pair launcher stack from the owner's own wallet on /owner (no server key), step for step what
// contracts/script-v4/DeployArcV4Pair.s.sol broadcasts: ArcPairLib (forge CREATE2, salt 0) -> ArcSplitVaultExpiry ->
// ArcV4LauncherPair -> PadV4Venue -> ArcDynFeeHookAS (CREATE2, salt mined here for its flag bits) -> venue.setHook ->
// PadFeeRouter -> venue.setFeeRouter -> launcher.wireVenue -> launcher.setQuote per Uni stock. Same constants as the
// script (fee wallet, 1% platform fee, 0 creation fee, 0.30% app fee, MirrorOracle, 1 h max age). The connected owner
// wallet keeps ownership of all three (as the live ASX launcher). Every step is resumable: addresses are kept per
// wallet in localStorage and each wiring call is skipped when the chain already shows it done.
// Bytecode: lib/generated/arcPairDeploy.bytecode.ts (scripts/gen-arc-pair-deploy.mjs), loaded only when this runs.
import { deployContract, readContract, sendTransaction, waitForTransactionReceipt, writeContract, getBytecode } from "wagmi/actions";
import { concat, encodeAbiParameters, getContractAddress, keccak256, parseAbi, padHex, toHex, type Address, type Hex } from "viem";
import { withBase } from "@/lib/basePath";
import { wagmiConfig } from "@/lib/wagmi";
import { ARC_MAINNET_CHAIN_ID } from "@/lib/chains";
import { mirrorPairingAssets } from "@/lib/mirrors";

const CHAIN_ID: number = ARC_MAINNET_CHAIN_ID;
const ARC_USDC: Address = "0x3600000000000000000000000000000000000000";
const POOL_MANAGER: Address = "0x8366a39CC670B4001A1121B8F6A443A643e40951";
const CREATE2: Address = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
export const PAIR_FEE_WALLET: Address = "0xa6274c9b22C127143B201294EDdc51C344444444";
const MIRROR_ORACLE: Address = "0x210c4c14a01EEa909e000AB1990473663Cac3d45";
const PLATFORM_FEE_BPS = 100;
const APP_FEE_BPS = 30;
const ORACLE_MAX_AGE = 3600;
const HOOK_FLAGS = (1n << 13n) | (1n << 6n) | (1n << 2n);
const HOOK_MASK = (1n << 14n) - 1n;

const LAUNCHER = parseAbi([
  "constructor(address usdc_, address feeRecipient_, uint16 platformFeeBps_, uint256 creationFeeUsdc_, address splitVaultImpl_)",
  "function venue() view returns (address)",
  "function wireVenue(address venue_)",
  "function setQuote(address quote, address oracle, uint32 maxAge, bool enabled)",
  "function quoteFeedOf(address) view returns (address oracle, uint32 maxAge, uint8 decimals, bool enabled)",
]);
const VENUE = parseAbi([
  "constructor(address pad_, address pm_)",
  "function hook() view returns (address)",
  "function feeRouter() view returns (address)",
  "function setHook(address h)",
  "function setFeeRouter(address r)",
]);
const FEE_ROUTER = parseAbi(["constructor(address feeRecipient_, uint16 appFeeBps_)"]);
const ORACLE = parseAbi(["function priceOf(address token) view returns (uint256 price, uint256 updatedAt, bool fresh)"]);

type Saved = { splitImpl?: Address; launcher?: Address; venue?: Address; hook?: Address; feeRouter?: Address };
const KEY = (owner: Address) => `arcPairDeploy:v1:${owner.toLowerCase()}`;
function load(owner: Address): Saved {
  try { return JSON.parse(localStorage.getItem(KEY(owner)) || "{}") as Saved; } catch { return {}; }
}
function save(owner: Address, s: Saved) {
  try { localStorage.setItem(KEY(owner), JSON.stringify(s)); } catch { /* resume then re-deploys that piece */ }
}
/** Forget a half-finished run (the card's "start over"). */
export function resetArcPairDeploy(owner: Address) {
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
/** The first salt (0, 1, 2…) whose CREATE2 address carries the hook's permission bits (the script's _mine). */
function mineHookSalt(init: Hex): { salt: Hex; address: Address } {
  const initHash = keccak256(init);
  for (let i = 0; i < 400_000; i++) {
    const salt = padHex(toHex(i), { size: 32 });
    const address = getContractAddress({ opcode: "CREATE2", from: CREATE2, salt, bytecodeHash: initHash });
    if ((BigInt(address) & HOOK_MASK) === HOOK_FLAGS) return { salt, address };
  }
  throw new Error("No hook salt found.");
}

export type PairDeployResult = { launcher: Address; venue: Address; hook: Address; feeRouter: Address; quotes: string[]; skipped: string[] };

/** Runs (or resumes) the whole deploy. `onStep` gets a short line per step for the card. */
export async function deployArcPairLauncher(account: Address, onStep: (s: string) => void): Promise<PairDeployResult> {
  const B = await import("@/lib/generated/arcPairDeploy.bytecode");
  const s = load(account);
  const put = (patch: Saved) => { Object.assign(s, patch); save(account, s); };
  // A kept address whose code is gone (wrong chain, a reverted tx) is redone.
  for (const k of ["splitImpl", "launcher", "venue", "hook", "feeRouter"] as const) {
    if (s[k] && !(await hasCode(s[k]!))) delete s[k];
  }

  onStep("Checking the shared libraries");
  for (const lib of B.ARC_PAIR_SHARED_LIBS) {
    if (!(await hasCode(lib as Address))) throw new Error(`Library ${lib} is missing on Arc; the launcher would not link.`);
  }
  if (!(await hasCode(B.ARC_PAIR_LIB.address as Address))) {
    onStep("1/10 Deploying ArcPairLib");
    await create2(account, padHex("0x0", { size: 32 }), B.ARC_PAIR_LIB.code as Hex, B.ARC_PAIR_LIB.address as Address);
  }
  if (!s.splitImpl) {
    onStep("2/10 Deploying the split vault");
    put({ splitImpl: await create(account, B.SPLIT_VAULT_CODE as Hex) });
  }
  if (!s.launcher) {
    onStep("3/10 Deploying the pair launcher");
    const args = encodeAbiParameters(LAUNCHER[0].inputs, [ARC_USDC, PAIR_FEE_WALLET, PLATFORM_FEE_BPS, 0n, s.splitImpl!]);
    put({ launcher: await create(account, concat([B.LAUNCHER_PAIR_CODE as Hex, args])) });
  }
  const launcher = s.launcher!;
  const wiredVenue = (await readContract(wagmiConfig, { address: launcher, abi: LAUNCHER, functionName: "venue", chainId: CHAIN_ID })) as Address;
  if (!s.venue && BigInt(wiredVenue) !== 0n) put({ venue: wiredVenue });
  if (!s.venue) {
    onStep("4/10 Deploying the pool venue");
    const args = encodeAbiParameters(VENUE[0].inputs, [launcher, POOL_MANAGER]);
    put({ venue: await create(account, concat([B.PAD_V4_VENUE_CODE as Hex, args])) });
  }
  const venue = s.venue!;
  if (!s.hook) {
    onStep("5/10 Finding the hook address");
    const init = concat([B.DYN_FEE_HOOK_AS_CODE as Hex, encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [POOL_MANAGER, venue, PAIR_FEE_WALLET])]);
    const { salt, address } = mineHookSalt(init);
    if (!(await hasCode(address))) {
      onStep("5/10 Deploying the fee hook");
      await create2(account, salt, init, address);
    }
    put({ hook: address });
  }
  const hook = s.hook!;
  if (BigInt((await readContract(wagmiConfig, { address: venue, abi: VENUE, functionName: "hook", chainId: CHAIN_ID })) as Address) === 0n) {
    onStep("6/10 Connecting the hook");
    await mined(await writeContract(wagmiConfig, { account, chainId: CHAIN_ID, address: venue, abi: VENUE, functionName: "setHook", args: [hook] }));
  }
  if (!s.feeRouter) {
    onStep("7/10 Deploying the app-fee router");
    const args = encodeAbiParameters(FEE_ROUTER[0].inputs, [PAIR_FEE_WALLET, APP_FEE_BPS]);
    put({ feeRouter: await create(account, concat([B.PAD_FEE_ROUTER_CODE as Hex, args])) });
  }
  const feeRouter = s.feeRouter!;
  if (BigInt((await readContract(wagmiConfig, { address: venue, abi: VENUE, functionName: "feeRouter", chainId: CHAIN_ID })) as Address) === 0n) {
    onStep("8/10 Connecting the fee router");
    await mined(await writeContract(wagmiConfig, { account, chainId: CHAIN_ID, address: venue, abi: VENUE, functionName: "setFeeRouter", args: [feeRouter] }));
  }
  if (BigInt(wiredVenue) === 0n) {
    onStep("9/10 Wiring the launcher to the venue");
    await mined(await writeContract(wagmiConfig, { account, chainId: CHAIN_ID, address: launcher, abi: LAUNCHER, functionName: "wireVenue", args: [venue] }));
  }
  const { quotes, skipped } = await allowArcPairQuotes(account, launcher, onStep);
  return { launcher, venue, hook, feeRouter, quotes, skipped };
}

/** Every Uni stock of this build not yet a pair on the launcher, split into those the oracle prices now and those it
 *  doesn't (setQuote reverts on a stale price). Read-only. */
export async function arcPairQuoteStatus(launcher: Address): Promise<{ enabled: string[]; ready: string[]; unpriced: string[] }> {
  const enabled: string[] = [], ready: string[] = [], unpriced: string[] = [];
  await Promise.all(mirrorPairingAssets(CHAIN_ID).map(async (q) => {
    const feed = (await readContract(wagmiConfig, { address: launcher, abi: LAUNCHER, functionName: "quoteFeedOf", args: [q.address], chainId: CHAIN_ID })) as readonly [Address, number, number, boolean];
    if (feed[3]) { enabled.push(q.symbol); return; }
    const [px, , ok] = (await readContract(wagmiConfig, { address: MIRROR_ORACLE, abi: ORACLE, functionName: "priceOf", args: [q.address], chainId: CHAIN_ID }).catch(() => [0n, 0n, false] as const)) as readonly [bigint, bigint, boolean];
    (ok && px > 0n ? ready : unpriced).push(q.symbol);
  }));
  return { enabled, ready, unpriced };
}

/** Allow every Uni stock the oracle prices now as a pair (owner-signed setQuote each); already-enabled ones are skipped. */
export async function allowArcPairQuotes(account: Address, launcher: Address, onStep: (s: string) => void): Promise<{ quotes: string[]; skipped: string[] }> {
  // Uni stocks: only those the oracle prices fresh right now (setQuote itself reverts on a stale price). Brought up to
  // date first, on demand (lib/server/oracleOnDemand.ts), so a quiet market never skips a stock.
  onStep("Checking every stock's price…");
  await fetch(withBase("/api/mirror/oracle"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tokens: mirrorPairingAssets(CHAIN_ID).map((q) => q.address) }) }).catch(() => null);
  const quotes: string[] = [];
  const skipped: string[] = [];
  for (const q of mirrorPairingAssets(CHAIN_ID)) {
    const feed = (await readContract(wagmiConfig, { address: launcher, abi: LAUNCHER, functionName: "quoteFeedOf", args: [q.address], chainId: CHAIN_ID })) as readonly [Address, number, number, boolean];
    if (feed[3]) { quotes.push(q.symbol); continue; }
    let fresh = false;
    try {
      const [px, , ok] = (await readContract(wagmiConfig, { address: MIRROR_ORACLE, abi: ORACLE, functionName: "priceOf", args: [q.address], chainId: CHAIN_ID })) as readonly [bigint, bigint, boolean];
      fresh = ok && px > 0n;
    } catch { /* not priced */ }
    if (!fresh) { skipped.push(q.symbol); continue; }
    onStep(`Allowing ${q.symbol} as a pair`);
    await mined(await writeContract(wagmiConfig, { account, chainId: CHAIN_ID, address: launcher, abi: LAUNCHER, functionName: "setQuote", args: [q.address, MIRROR_ORACLE, ORACLE_MAX_AGE, true] }));
    quotes.push(q.symbol);
  }
  return { quotes, skipped };
}
