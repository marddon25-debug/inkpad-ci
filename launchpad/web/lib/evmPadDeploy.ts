/** THE ANTI-SNIPE EVM PAD, DEPLOYED FROM A WALLET: the plan, the steps, the checks and the dry run.
 *
 *  One engine, two drivers. `components/owner/DeployEvmPad.tsx` runs it with the owner's browser wallet;
 *  `scripts/evm-pad-deploy-rehearsal.mjs` runs the SAME steps with a throwaway key on a testnet or a local node.
 *  So what the owner presses on /owner is what was rehearsed, step for step.
 *
 *  What it deploys is the shape the live Robinhood and BNB Chain pads already have (contracts/script/
 *  DeployMainnet.s.sol with PAD_V32=false, plus the bundler), from the new Launchpad source: VaultFactory, the
 *  three linked libraries, Launchpad, LaunchRouter (wired), PresaleVault, CommunityPool (wired into the pad's
 *  locker), the pairing assets, a CurveGraduator where the old pad has one, and LaunchBundler.
 *
 *  It never moves a config. `verifyPad` has to pass, including a full launch/buy/sell `eth_call` dry run on the
 *  real chain state, before the page shows the switch manifest (lib/padNext.ts).
 *
 *  Imports the ~290 KB bytecode artifact: load this module lazily, never from a shared bundle. */
import {
  encodeAbiParameters, encodeFunctionData, getAddress, parseAbi, parseAbiParameters,
  type Address, type Hex, type PublicClient,
} from "viem";
import { EVM_PAD_DEPLOY as A } from "./generated/evmPadDeploy.bytecode";
import type { PadNext } from "./padNext";

export const EIP170_LIMIT = 24576;
/** Launchpad.GRAD_LP_SUPPLY (internal constant, so not in the ABI): the token side of every graduation pool. */
export const GRAD_LP_SUPPLY = 190_000_000n * 10n ** 18n;
/** The caps the new pad must read back. */
export const EXPECT = { curveTaxBps: 9990, curveTaxWindow: 600, v3lpTaxBps: 3000, exemptCap: 500 } as const;
const ZERO = "0x0000000000000000000000000000000000000000";

export const PAD_ABI = parseAbi([
  "function admin() view returns (address)",
  "function feeRecipient() view returns (address)",
  "function tradeFeeBps() view returns (uint16)",
  "function creationFee() view returns (uint256)",
  "function factory() view returns (address)",
  "function base() view returns (address)",
  "function FEE_TIER() view returns (uint24)",
  "function vaultFactory() view returns (address)",
  "function router() view returns (address)",
  "function locker() view returns (address)",
  "function graduator() view returns (address)",
  "function platformSupply() view returns (address)",
  "function MIN_CURVE_VIRTUAL_BASE() view returns (uint256)",
  "function GRAD_BASE_TARGET() view returns (uint256)",
  "function MAX_LAUNCH_TAX() view returns (uint16)",
  "function MAX_CURVE_LAUNCH_TAX() view returns (uint16)",
  "function MAX_CURVE_LAUNCH_TAX_DURATION() view returns (uint32)",
  "function MAX_PREMIUM_EXEMPT() view returns (uint16)",
  "function quoteAllowed(address) view returns (bool)",
  "function mcapUnit(address) view returns (uint256)",
  "function setRouter(address)",
  "function setGraduator(address)",
  "function setQuotes(address[] quotes, bool allowed, uint256[] units)",
]);
const SIDE_ABI = parseAbi([
  "function owner() view returns (address)",
  "function launchpad() view returns (address)",
  "function pad() view returns (address)",
  "function factory() view returns (address)",
  "function locker() view returns (address)",
  "function creatorFeeBps() view returns (uint16)",
  "function communityImpl() view returns (address)",
  "function setCommunityImpl(address)",
  "function platformRecipient() view returns (address)",
  "function platformFeeBps() view returns (uint16)",
  "function platformSupplyBps() view returns (uint16)",
  "function supplyRecipient() view returns (address)",
  "function agreesWithRatio(uint256 quoteSide, uint256 tokenSide) view returns (bool)",
  "function decimals() view returns (uint8)",
  "function nextId() view returns (uint256)",
]);
export const DRY_RUN_ABI = parseAbi([
  "struct Result { address token; uint256 exemptTokens; uint256 exemptFeeIn; bool lateAddRefused; bool removeWorked; uint256 taxedTokens; uint256 taxedFeeIn; uint256 sellOut; uint256 sellFeeIn; }",
  "function run(address pad, uint16 baseTaxBps, uint16 launchTaxBps, uint32 window) payable returns (Result r)",
]);

/** Custom-curve floors for the two target chains: the owner-approved values in
 *  contracts/ops/pad-v3.2-2026-10-16/padv3-{robinhood,bsc-mainnet}.env. The live v3 pads predate the getter. */
export const MIN_CURVE_VIRTUAL_BASE_DEFAULT: Record<number, bigint> = {
  4663: 410_000_000_000_000_000n, // Robinhood Chain: 0.41 WETH
  56: 1_400_000_000_000_000_000n, // BNB Chain: 1.4 WBNB
};

export interface PadPlan {
  chainId: number;
  /** The pad this one takes over NEW launches from. Its tokens keep trading on it. */
  oldPad: Address;
  owner: Address;
  factory: Address;
  base: Address;
  feeRecipient: Address;
  feeTier: number;
  tradeFeeBps: number;
  creationFee: bigint;
  creatorLpFeeBps: number;
  minCurveVirtualBase: bigint;
  /** Set where the old pad graduates curves through a CurveGraduator: its Uniswap-v2-shape factory. */
  v2Factory: Address | null;
  /** The CURRENT pad's presale vault (chain config), or null. Presale ids are per vault and would collide across
   *  two vaults, so the switch is refused while this one holds any presale (see verifyPad). */
  oldPresaleVault: Address | null;
  /** Pairing assets beyond the base (the constructor allows the base itself), with their opening-cap units. */
  quotes: { address: Address; unit: bigint }[];
}

export type StepId =
  | "vaultFactory" | "libTokenDeployer" | "libLaunchArm" | "libRulesKit" | "pad" | "router" | "setRouter"
  | "presaleVault" | "communityPool" | "setCommunityImpl" | "setQuotes" | "graduator" | "setGraduator" | "bundler";
/** Addresses of what has been created so far. Call steps keep nothing: the chain says whether they ran. */
export type PadState = Partial<Record<StepId, Address>>;
export interface Tx { to?: Address; data: Hex }
export interface PadStep {
  id: StepId;
  title: string;
  create: boolean;
  /** The step can be priced with a live eth_estimateGas before anything is deployed. */
  standalone: boolean;
  tx(plan: PadPlan, s: PadState): Tx;
}

/** Gas used per step, measured on BNB Chain and Robinhood Chain forks (rehearsal 2026-11-12, solc 0.8.35 build). The page scales these by
 *  what the chain itself answers for the standalone steps, so an L2 that folds its data fee into gas (Robinhood
 *  Chain is Arbitrum Orbit) is priced by its own numbers, not by these. */
export const STEP_GAS: Record<StepId, number> = {
  vaultFactory: 4_130_000, libTokenDeployer: 3_850_000, libLaunchArm: 1_300_000, libRulesKit: 1_145_000, pad: 10_600_000,
  router: 1_215_000, setRouter: 50_000, presaleVault: 2_610_000, communityPool: 930_000, setCommunityImpl: 50_000,
  setQuotes: 60_000, graduator: 3_250_000, setGraduator: 60_000, bundler: 2_090_000,
};
/** setQuotes grows with the list: per pairing asset (two fresh storage slots + a decimals() read). */
export const SET_QUOTES_GAS_EACH = 52_000;

const need = (s: PadState, id: StepId): Address => {
  const a = s[id];
  if (!a) throw new Error(`Step "${id}" has not run yet.`);
  return a;
};
const creation = (bytecode: Hex, types = "", values: readonly unknown[] = []): Hex =>
  (types ? bytecode + encodeAbiParameters(parseAbiParameters(types), values as never).slice(2) : bytecode) as Hex;

/** The Launchpad creation code with the three library addresses written into its link placeholders. */
export function linkPad(libs: { LaunchTokenDeployer: Address; PadLaunchArm: Address; PadRulesKit: Address }): Hex {
  let hex = A.padBytecode.slice(2);
  for (const [name, offsets] of Object.entries(A.padLinks)) {
    const addr = (libs as Record<string, Address>)[name];
    if (!addr || !/^0x[0-9a-fA-F]{40}$/.test(addr)) throw new Error(`No address for library ${name}.`);
    for (const off of offsets) {
      const at = off * 2;
      // A placeholder is `__$<34 hex of keccak(path:name)>$__`: anything else there means the offsets are stale.
      if (!hex.slice(at, at + 40).startsWith("__$")) throw new Error(`Link offset ${off} for ${name} is not a placeholder.`);
      hex = hex.slice(0, at) + addr.slice(2).toLowerCase() + hex.slice(at + 40);
    }
  }
  if (hex.includes("__$")) throw new Error("The pad bytecode still has an unlinked library.");
  return `0x${hex}` as Hex;
}

export function padSteps(plan: PadPlan): PadStep[] {
  const steps: PadStep[] = [
    { id: "vaultFactory", title: "Deploy VaultFactory", create: true, standalone: true, tx: () => ({ data: A.vaultFactoryBytecode }) },
    { id: "libTokenDeployer", title: "Deploy library LaunchTokenDeployer", create: true, standalone: true, tx: () => ({ data: A.libs.LaunchTokenDeployer }) },
    { id: "libLaunchArm", title: "Deploy library PadLaunchArm", create: true, standalone: true, tx: () => ({ data: A.libs.PadLaunchArm }) },
    { id: "libRulesKit", title: "Deploy library PadRulesKit", create: true, standalone: true, tx: () => ({ data: A.libs.PadRulesKit }) },
    {
      id: "pad", title: "Deploy Launchpad (linked to the three libraries)", create: true, standalone: false,
      tx: (p, s) => ({
        data: creation(
          linkPad({ LaunchTokenDeployer: need(s, "libTokenDeployer"), PadLaunchArm: need(s, "libLaunchArm"), PadRulesKit: need(s, "libRulesKit") }),
          "address, address, address, uint16, uint256, uint16, address, uint256",
          [p.factory, p.base, p.feeRecipient, p.tradeFeeBps, p.creationFee, p.creatorLpFeeBps, need(s, "vaultFactory"), p.minCurveVirtualBase],
        ),
      }),
    },
    {
      id: "router", title: "Deploy LaunchRouter", create: true, standalone: false,
      tx: (p, s) => ({ data: creation(A.routerBytecode, "address, address, uint24, address", [p.factory, p.base, p.feeTier, need(s, "pad")]) }),
    },
    {
      id: "setRouter", title: "Wire the router into the pad", create: false, standalone: false,
      tx: (_p, s) => ({ to: need(s, "pad"), data: encodeFunctionData({ abi: PAD_ABI, functionName: "setRouter", args: [need(s, "router")] }) }),
    },
    {
      id: "presaleVault", title: "Deploy PresaleVault", create: true, standalone: false,
      tx: (_p, s) => ({ data: creation(A.presaleVaultBytecode, "address", [need(s, "pad")]) }),
    },
    { id: "communityPool", title: "Deploy CommunityPool (locker implementation)", create: true, standalone: true, tx: () => ({ data: A.communityPoolBytecode }) },
    {
      id: "setCommunityImpl", title: "Wire CommunityPool into the pad's locker", create: false, standalone: false,
      // `to` is the pad's own locker, which only exists once the pad does: the driver resolves it (lockerOf).
      tx: (_p, s) => ({ to: need(s, "pad"), data: encodeFunctionData({ abi: SIDE_ABI, functionName: "setCommunityImpl", args: [need(s, "communityPool")] }) }),
    },
  ];
  if (plan.quotes.length) {
    steps.push({
      id: "setQuotes", title: `Allow the ${plan.quotes.length} pairing asset${plan.quotes.length === 1 ? "" : "s"}`, create: false, standalone: false,
      tx: (p, s) => ({
        to: need(s, "pad"),
        data: encodeFunctionData({ abi: PAD_ABI, functionName: "setQuotes", args: [p.quotes.map((q) => q.address), true, p.quotes.map((q) => q.unit)] }),
      }),
    });
  }
  if (plan.v2Factory) {
    steps.push(
      {
        id: "graduator", title: "Deploy CurveGraduator", create: true, standalone: false,
        tx: (p, s) => ({ data: creation(A.graduatorBytecode, "address, address, uint256, address", [need(s, "pad"), p.v2Factory, GRAD_LP_SUPPLY, p.owner]) }),
      },
      {
        id: "setGraduator", title: "Wire the graduator into the pad", create: false, standalone: false,
        tx: (_p, s) => ({ to: need(s, "pad"), data: encodeFunctionData({ abi: PAD_ABI, functionName: "setGraduator", args: [need(s, "graduator")] }) }),
      },
    );
  }
  steps.push({
    id: "bundler", title: "Deploy LaunchBundler", create: true, standalone: false,
    tx: (_p, s) => ({ data: creation(A.bundlerBytecode, "address", [need(s, "pad")]) }),
  });
  return steps;
}

type Read = Pick<PublicClient, "readContract" | "getCode" | "estimateGas" | "getGasPrice" | "getBalance" | "call">;
const rd = <T,>(read: Read, address: Address, abi: readonly unknown[], functionName: string, args: readonly unknown[] = []) =>
  read.readContract({ address, abi: abi as never, functionName: functionName as never, args: args as never }) as Promise<T>;
const hasCode = async (read: Read, a?: Address) => !!a && ((await read.getCode({ address: a })) ?? "0x").length > 2;
const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();

/** setCommunityImpl goes to the pad's locker; every other step's `tx` is already complete. */
export async function resolveTx(read: Read, step: PadStep, plan: PadPlan, s: PadState): Promise<Tx> {
  const tx = step.tx(plan, s);
  if (step.id !== "setCommunityImpl") return tx;
  return { ...tx, to: await rd<Address>(read, need(s, "pad"), PAD_ABI, "locker") };
}

/** Has this step already happened? Creations: the remembered address holds code. Calls: the chain's own answer. */
export async function stepDone(read: Read, step: PadStep, plan: PadPlan, s: PadState): Promise<boolean> {
  if (step.create) return hasCode(read, s[step.id]);
  if (!(await hasCode(read, s.pad))) return false;
  const pad = s.pad!;
  switch (step.id) {
    case "setRouter": return !!s.router && same(await rd<Address>(read, pad, PAD_ABI, "router"), s.router);
    case "setCommunityImpl": {
      const locker = await rd<Address>(read, pad, PAD_ABI, "locker");
      return !!s.communityPool && same(await rd<Address>(read, locker, SIDE_ABI, "communityImpl"), s.communityPool);
    }
    case "setQuotes": {
      const ok = await Promise.all(plan.quotes.map((q) => rd<boolean>(read, pad, PAD_ABI, "quoteAllowed", [q.address])));
      return ok.every(Boolean);
    }
    case "setGraduator": return !!s.graduator && same(await rd<Address>(read, pad, PAD_ABI, "graduator"), s.graduator);
    default: return false;
  }
}

/** Read the plan off the pad being replaced, so the new one matches it. `quotes` is the chain's configured list.
 *  Throws rather than guesses: a missing floor on an unknown chain must be typed in by the owner. */
export async function planFromOldPad(
  read: Read,
  a: { chainId: number; oldPad: Address; owner: Address; quotes: readonly string[]; minCurveVirtualBase?: bigint; presaleVault?: string },
): Promise<PadPlan> {
  const pad = getAddress(a.oldPad);
  if (!(await hasCode(read, pad))) throw new Error(`No contract at the current pad ${pad} on chain ${a.chainId}.`);
  const [factory, base, feeRecipient, feeTier, tradeFeeBps, creationFee, locker, graduator] = await Promise.all([
    rd<Address>(read, pad, PAD_ABI, "factory"), rd<Address>(read, pad, PAD_ABI, "base"), rd<Address>(read, pad, PAD_ABI, "feeRecipient"),
    rd<number>(read, pad, PAD_ABI, "FEE_TIER"), rd<number>(read, pad, PAD_ABI, "tradeFeeBps"), rd<bigint>(read, pad, PAD_ABI, "creationFee"),
    rd<Address>(read, pad, PAD_ABI, "locker"), rd<Address>(read, pad, PAD_ABI, "graduator").catch(() => ZERO as Address),
  ]);
  const creatorLpFeeBps = await rd<number>(read, locker, SIDE_ABI, "creatorFeeBps");
  let min = a.minCurveVirtualBase ?? null;
  if (min === null) min = await rd<bigint>(read, pad, PAD_ABI, "MIN_CURVE_VIRTUAL_BASE").catch(() => null);
  if (min === null) min = MIN_CURVE_VIRTUAL_BASE_DEFAULT[a.chainId] ?? null;
  if (min === null) throw new Error("This chain has no recorded custom-curve floor. Enter the minimum starting liquidity.");
  if (min < 10n ** 9n || min % 10n ** 9n !== 0n) throw new Error("The custom-curve floor must be a whole number of gwei, at least 1.");
  const v2Factory = same(graduator, ZERO) ? null : getAddress(await rd<Address>(read, graduator, SIDE_ABI, "factory"));
  const quotes: PadPlan["quotes"] = [];
  for (const raw of a.quotes) {
    const q = getAddress(raw);
    if (same(q, base)) continue;
    // Only what the OLD pad really allows: the config list is a claim, the pad is the fact.
    if (!(await rd<boolean>(read, pad, PAD_ABI, "quoteAllowed", [q]).catch(() => false))) continue;
    quotes.push({ address: q, unit: await rd<bigint>(read, pad, PAD_ABI, "mcapUnit", [q]).catch(() => 0n) });
  }
  return {
    chainId: a.chainId, oldPad: pad, owner: getAddress(a.owner), factory: getAddress(factory), base: getAddress(base),
    feeRecipient: getAddress(feeRecipient), feeTier: Number(feeTier), tradeFeeBps: Number(tradeFeeBps), creationFee,
    creatorLpFeeBps: Number(creatorLpFeeBps), minCurveVirtualBase: min, v2Factory, quotes,
    oldPresaleVault: a.presaleVault && /^0x[0-9a-fA-F]{40}$/.test(a.presaleVault.trim()) ? getAddress(a.presaleVault.trim()) : null,
  };
}

export interface GasLine { id: StepId; title: string; gas: bigint; live: boolean; done: boolean }
export interface GasQuote { lines: GasLine[]; gasPrice: bigint; totalGas: bigint; totalWei: bigint; needWei: bigint; factor: number }

/** The gas estimate the page shows BEFORE the first transaction. Standalone creations are priced by the chain
 *  itself; the steps that depend on earlier addresses use the rehearsal's gas scaled by the same chain's ratio
 *  (live / rehearsal over the standalone steps). `needWei` adds 25% on top. */
export async function quoteGas(read: Read, plan: PadPlan, s: PadState): Promise<GasQuote> {
  const steps = padSteps(plan);
  const done = await Promise.all(steps.map((st) => stepDone(read, st, plan, s).catch(() => false)));
  const table = (st: PadStep) => BigInt(STEP_GAS[st.id] + (st.id === "setQuotes" ? SET_QUOTES_GAS_EACH * plan.quotes.length : 0));
  const live = new Map<StepId, bigint>();
  await Promise.all(steps.filter((st) => st.standalone).map(async (st) => {
    const g = await read.estimateGas({ account: plan.owner, data: st.tx(plan, s).data }).catch(() => null);
    if (g !== null) live.set(st.id, g);
  }));
  let liveSum = 0n, tableSum = 0n;
  for (const st of steps) if (live.has(st.id)) { liveSum += live.get(st.id)!; tableSum += table(st); }
  // Never scale DOWN: a chain that answers less than the rehearsal is still charged the rehearsal's figure.
  const factor = tableSum > 0n ? Math.max(1, Number(liveSum) / Number(tableSum)) : 1;
  const lines: GasLine[] = steps.map((st, i) => {
    const l = live.get(st.id);
    const gas = l ?? BigInt(Math.ceil(Number(table(st)) * factor));
    return { id: st.id, title: st.title, gas, live: l !== undefined, done: done[i] };
  });
  const gasPrice = await read.getGasPrice();
  const totalGas = lines.filter((l) => !l.done).reduce((a, l) => a + l.gas, 0n);
  const totalWei = totalGas * gasPrice;
  return { lines, gasPrice, totalGas, totalWei, needWei: (totalWei * 125n) / 100n, factor };
}

export interface Check { label: string; ok: boolean; detail: string }
export interface DryRun { token: Address; exemptTokens: bigint; exemptFeeIn: bigint; lateAddRefused: boolean; removeWorked: boolean; taxedTokens: bigint; taxedFeeIn: bigint; sellOut: bigint; sellFeeIn: bigint }

/** One whole curve launch against the deployed pad in a single eth_call: nothing is sent, nothing is paid.
 *  contracts/src/tools/PadDryRun.sol's runtime code is placed at a scratch address by a state override, funded by
 *  a balance override, so it needs neither a deployment nor the owner's coin. */
export const DRY_BASE_TAX_BPS = 100;
export async function dryRunPad(read: Read, pad: Address, value = 10n ** 16n, baseTaxBps = DRY_BASE_TAX_BPS): Promise<DryRun> {
  const scratch = "0x00000000000000000000000000000000000d5a11" as Address;
  const from = "0x00000000000000000000000000000000000d5a12" as Address;
  const { data } = await read.call({
    account: from, to: scratch, value,
    data: encodeFunctionData({ abi: DRY_RUN_ABI, functionName: "run", args: [pad, baseTaxBps, EXPECT.curveTaxBps, EXPECT.curveTaxWindow] }),
    stateOverride: [{ address: scratch, code: A.dryRunRuntime }, { address: from, balance: value * 2n }],
  });
  if (!data || data === "0x") throw new Error("The dry run returned nothing: this RPC may not support eth_call state overrides.");
  const { decodeFunctionResult } = await import("viem");
  return decodeFunctionResult({ abi: DRY_RUN_ABI, functionName: "run", data }) as unknown as DryRun;
}

/** What the dry run has to show for the pad to count as working. Pure, so the test suite pins it. */
export function dryRunChecks(d: DryRun, value: bigint, tradeFeeBps: number, baseTaxBps = DRY_BASE_TAX_BPS): Check[] {
  const half = value / 2n, rest = value - half;
  const fee = (x: bigint) => (x * BigInt(tradeFeeBps)) / 10000n;
  // exempt: only the platform fee leaves in the quote coin. taxed: the fee, then the anti-snipe part of what is
  // left. The launch rate is the TOTAL buy tax (99.9%): the token's own base tax stays on the token side, so the
  // part taken in the chain's coin is (launch rate - base tax), measured on the fork 2026-11-12: 98.9% at a 1% base.
  const wantTaxed = fee(rest) + ((rest - fee(rest)) * BigInt(EXPECT.curveTaxBps - baseTaxBps)) / 10000n;
  const near = (got: bigint, want: bigint) => (got > want ? got - want : want - got) <= 2n;
  return [
    { label: "Launch at the 99.9% / 10 minute cap", ok: !same(d.token, ZERO), detail: d.token },
    { label: "Whitelisted buy pays no anti-snipe tax", ok: d.exemptTokens > 0n && near(d.exemptFeeIn, fee(half)), detail: `fee recipient got ${d.exemptFeeIn} wei (platform fee ${fee(half)})` },
    { label: "Whitelist is frozen once trading starts", ok: d.lateAddRefused, detail: d.lateAddRefused ? "a late add reverted" : "a late add was ACCEPTED" },
    { label: "Whitelist can still shrink", ok: d.removeWorked, detail: d.removeWorked ? "removal worked after the first buy" : "removal failed" },
    { label: "Normal buy pays the anti-snipe tax in the chain's coin", ok: near(d.taxedFeeIn, wantTaxed) && d.taxedTokens > 0n && d.taxedTokens * 50n < d.exemptTokens, detail: `fee recipient got ${d.taxedFeeIn} wei (expected ${wantTaxed}); buyer got ${d.taxedTokens} tokens vs ${d.exemptTokens} tax-free` },
    // A sell inside the window pays the platform fee and the 1% base tax, never the premium: far under 5% of it.
    { label: "Sell is open and pays no anti-snipe tax", ok: d.sellOut > 0n && d.sellFeeIn * 20n < d.sellOut + d.sellFeeIn, detail: `seller got ${d.sellOut} wei, fee recipient ${d.sellFeeIn} wei` },
  ];
}

/** Everything that must be true of the deployed stack before the config may move. */
export async function verifyPad(read: Read, plan: PadPlan, s: PadState): Promise<{ checks: Check[]; ok: boolean; dry: DryRun | null }> {
  const checks: Check[] = [];
  const add = (label: string, ok: boolean, detail: string) => checks.push({ label, ok, detail });
  const pad = s.pad;
  if (!pad || !(await hasCode(read, pad))) return { checks: [{ label: "Launchpad deployed", ok: false, detail: "not yet" }], ok: false, dry: null };
  const bytes = (((await read.getCode({ address: pad })) ?? "0x").length - 2) / 2;
  add("Runtime size under 24,576 bytes", bytes < EIP170_LIMIT && bytes === A.padRuntimeBytes, `${bytes} bytes (built ${A.padRuntimeBytes}, solc ${A.compiler})`);
  const eq = async <T,>(label: string, fn: string, want: T, show: (v: T) => string = String) => {
    const got = await rd<T>(read, pad, PAD_ABI, fn).catch(() => null);
    const ok = got !== null && (typeof want === "string" ? same(String(got), want) : BigInt(got as never) === BigInt(want as never));
    add(label, ok, got === null ? "unreadable" : `${show(got)}${ok ? "" : ` (expected ${show(want)})`}`);
  };
  const pct = (b: number | bigint) => `${Number(b) / 100}%`;
  await eq("Curve anti-snipe cap", "MAX_CURVE_LAUNCH_TAX", EXPECT.curveTaxBps, pct);
  await eq("Curve anti-snipe window cap", "MAX_CURVE_LAUNCH_TAX_DURATION", EXPECT.curveTaxWindow, (v) => `${v} s`);
  await eq("V3LP launch-tax cap unchanged", "MAX_LAUNCH_TAX", EXPECT.v3lpTaxBps, pct);
  await eq("Whitelist cap", "MAX_PREMIUM_EXEMPT", EXPECT.exemptCap, (v) => `${v} wallets`);
  await eq("Admin is the deploying wallet", "admin", plan.owner);
  await eq("Fee recipient", "feeRecipient", plan.feeRecipient);
  await eq("Platform trade fee", "tradeFeeBps", plan.tradeFeeBps, pct);
  await eq("Creation fee", "creationFee", plan.creationFee, (v) => `${v} wei`);
  await eq("v3 factory", "factory", plan.factory);
  await eq("Base asset", "base", plan.base);
  await eq("Fee tier", "FEE_TIER", plan.feeTier);
  await eq("Custom-curve floor", "MIN_CURVE_VIRTUAL_BASE", plan.minCurveVirtualBase, (v) => `${v} wei`);
  if (s.router) {
    await eq("Router wired", "router", s.router);
    const [rf, rr] = await Promise.all([rd<number>(read, s.router, SIDE_ABI, "platformFeeBps").catch(() => -1), rd<Address>(read, s.router, SIDE_ABI, "platformRecipient").catch(() => ZERO as Address)]);
    add("Router took the pad's fee and recipient", Number(rf) === plan.tradeFeeBps && same(rr, plan.feeRecipient), `${pct(rf)} to ${rr}`);
  } else add("Router wired", false, "not deployed");
  const locker = await rd<Address>(read, pad, PAD_ABI, "locker").catch(() => null);
  if (locker) {
    const [lo, lp, lf, li] = await Promise.all([
      rd<Address>(read, locker, SIDE_ABI, "owner"), rd<Address>(read, locker, SIDE_ABI, "launchpad"),
      rd<number>(read, locker, SIDE_ABI, "creatorFeeBps"), rd<Address>(read, locker, SIDE_ABI, "communityImpl"),
    ]);
    add("LP locker bound to this pad, owned by the deploying wallet", same(lo, plan.owner) && same(lp, pad), `${locker}, owner ${lo}`);
    add("Creator share of LP fees", Number(lf) === plan.creatorLpFeeBps, pct(lf));
    add("Community pool wired into the locker", !!s.communityPool && same(li, s.communityPool), String(li));
  } else add("LP locker", false, "unreadable");
  const supply = await rd<Address>(read, pad, PAD_ABI, "platformSupply").catch(() => null);
  if (supply && (await hasCode(read, supply))) {
    const [sp, sb, sr] = await Promise.all([rd<Address>(read, supply, SIDE_ABI, "pad"), rd<number>(read, supply, SIDE_ABI, "platformSupplyBps"), rd<Address>(read, supply, SIDE_ABI, "supplyRecipient")]);
    add("Platform supply share (paid at each launch)", same(sp, pad) && Number(sb) === 50, `${pct(sb)} of supply to ${sr}`);
  } else add("Platform supply vault", false, "missing");
  if (plan.v2Factory) {
    const g = s.graduator;
    if (g && (await hasCode(read, g))) {
      const target = await rd<bigint>(read, pad, PAD_ABI, "GRAD_BASE_TARGET");
      const [wired, gp, gf, agrees, gl] = await Promise.all([
        rd<Address>(read, pad, PAD_ABI, "graduator"), rd<Address>(read, g, SIDE_ABI, "pad"), rd<Address>(read, g, SIDE_ABI, "factory"),
        rd<boolean>(read, g, SIDE_ABI, "agreesWithRatio", [target, GRAD_LP_SUPPLY]), rd<Address>(read, g, SIDE_ABI, "locker"),
      ]);
      const glo = await rd<Address>(read, gl, SIDE_ABI, "owner");
      add("Graduator wired, same v2 factory as the current pad", same(wired, g) && same(gp, pad) && same(gf, plan.v2Factory) && agrees, `${g}, factory ${gf}`);
      add("Graduation LP locker owned by the deploying wallet", same(glo, plan.owner), `${gl}, owner ${glo}`);
    } else add("Graduator", false, "not deployed");
  }
  if (plan.quotes.length) {
    const ok = await Promise.all(plan.quotes.map((q) => rd<boolean>(read, pad, PAD_ABI, "quoteAllowed", [q.address]).catch(() => false)));
    add("Pairing assets allowed", ok.every(Boolean), `${ok.filter(Boolean).length} of ${plan.quotes.length}`);
  }
  for (const [id, label, fn] of [["presaleVault", "Presale vault bound to this pad", "launchpad"], ["bundler", "Bundler bound to this pad", "pad"]] as const) {
    const a = s[id];
    const bound = a && (await hasCode(read, a)) ? await rd<Address>(read, a, SIDE_ABI, fn).catch(() => null) : null;
    add(label, same(bound, pad), a ?? "not deployed");
  }
  // Presales are addressed by a per-vault id, and the site talks to ONE vault per chain. A presale on the current
  // vault would become unreachable from the site after the switch, so the switch waits until there is none
  // (measured 2026-11-12: none has ever been created on Robinhood Chain or BNB Chain).
  if (plan.oldPresaleVault) {
    const n = await rd<bigint>(read, plan.oldPresaleVault, SIDE_ABI, "nextId").catch(() => null);
    add("No presale on the current pad's vault", n !== null && n <= 1n, n === null ? "unreadable" : `${Number(n) - 1} presale${n === 2n ? "" : "s"} on ${plan.oldPresaleVault}`);
  }
  let dry: DryRun | null = null;
  // The dry run launches for free only where the pad charges no creation fee (both target pads charge none).
  if (plan.creationFee === 0n) {
    try {
      const value = 10n ** 16n;
      dry = await dryRunPad(read, pad, value);
      checks.push(...dryRunChecks(dry, value, plan.tradeFeeBps).map((c) => ({ ...c, label: `Dry run: ${c.label}` })));
    } catch (e) {
      add("Dry run: launch, buy and sell (eth_call, nothing sent)", false, String((e as { shortMessage?: string; message?: string })?.shortMessage ?? (e as Error)?.message ?? e).slice(0, 200));
    }
  } else add("Dry run: launch, buy and sell (eth_call, nothing sent)", false, "skipped: this pad charges a creation fee");
  return { checks, ok: checks.every((c) => c.ok), dry };
}

/** The config switch for a verified stack: what lib/generated/evmPadNext.json gets under the chain's key. */
export async function switchManifest(read: Read, plan: PadPlan, s: PadState): Promise<PadNext> {
  const pad = need(s, "pad");
  const [locker, supply] = await Promise.all([rd<Address>(read, pad, PAD_ABI, "locker"), rd<Address>(read, pad, PAD_ABI, "platformSupply")]);
  const out: PadNext = {
    launchpad: pad, replaces: plan.oldPad, router: need(s, "router"), locker: getAddress(locker),
    presaleVault: need(s, "presaleVault"), bundler: need(s, "bundler"), platformSupply: getAddress(supply),
    minVirtualBase: plan.minCurveVirtualBase.toString(),
  };
  if (plan.v2Factory) {
    const g = need(s, "graduator");
    out.curveGraduator = g;
    out.curveV2Locker = getAddress(await rd<Address>(read, g, SIDE_ABI, "locker"));
  }
  return out;
}

export interface Sent { status: "success" | "reverted"; contractAddress?: Address | null; gasUsed: bigint; hash: Hex }
export type Send = (tx: Tx & { gas: bigint }) => Promise<Sent>;

/** Run every step that has not happened yet, in order, one transaction each. Safe to call again after a stop:
 *  it reads the chain and continues. `onState` is called after each creation so the driver can persist it. */
export async function runPadDeploy(
  read: Read, send: Send, plan: PadPlan, state: PadState,
  on: { step?: (title: string, i: number, n: number) => void; state?: (s: PadState) => void; sent?: (id: StepId, r: Sent) => void } = {},
): Promise<PadState> {
  const s: PadState = { ...state };
  const steps = padSteps(plan);
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (await stepDone(read, st, plan, s)) continue;
    on.step?.(st.title, i + 1, steps.length);
    const tx = await resolveTx(read, st, plan, s);
    // The chain prices and pre-flights every step right before it is sent: a step that would revert never is.
    const est = await read.estimateGas({ account: plan.owner, ...tx });
    const r = await send({ ...tx, gas: (est * 120n) / 100n });
    on.sent?.(st.id, r);
    if (r.status !== "success") throw new Error(`"${st.title}" reverted (${r.hash}).`);
    if (st.create) {
      if (!r.contractAddress) throw new Error(`"${st.title}" produced no contract address (${r.hash}).`);
      s[st.id] = getAddress(r.contractAddress);
      on.state?.({ ...s });
      if (st.id === "pad") {
        const bytes = (((await read.getCode({ address: s.pad! })) ?? "0x").length - 2) / 2;
        if (bytes !== A.padRuntimeBytes) throw new Error(`The deployed Launchpad is ${bytes} bytes, not the ${A.padRuntimeBytes} that were built. Stop.`);
      }
    }
  }
  return s;
}
