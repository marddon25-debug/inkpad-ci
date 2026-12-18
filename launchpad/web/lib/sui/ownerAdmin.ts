/** SUI OWNER DASHBOARD: the pure transaction builders and parsers behind components/sui/SuiOwnerPanel.
 *
 * Every AdminCap call of contracts/sui/pad_launch (`set_treasury`, `set_fee_split`, ...) as a PTB
 * built OFFLINE from object references (the AdminCap as an owned ref, the Launchpad / Market as shared
 * refs), so `prepareSuiTx` can simulate and fix the exact bytes the owner's wallet signs. Also the
 * mainnet publish PTB (`publish` + `0x2::package::make_immutable`, the same immutable default as
 * contracts/sui/tools/publish-launchpad.ts), the parse of its effects into the
 * `lib/generated/move-mainnet.json` `sui` entry, and the follow-up configure PTB.
 *
 * Nothing here reads the network, signs or executes. Unit-tested in scripts/sui-owner-admin.test.mjs.
 *
 * Package generations: the live TESTNET package (release 3) predates the fee split; it has
 * `set_fee_bps` / `set_creator_share_bps` and no `set_fee_split`, `set_platform_share_bps`,
 * `set_supply_cut_bps` or `lower_platform_fee`. The panel reads the package's function list and only
 * offers the actions whose function exists (`adminFunction` + `actionSupported`).
 */
import { Transaction } from "@mysten/sui/transactions";
import { normalizeSuiAddress } from "@mysten/sui/utils";

export const SUI_ADMIN_LIMITS = {
  maxPlatformFeeBps: 600n, // MAX_PLATFORM_FEE_BPS (6%)
  maxCreatorFeeBps: 500n, // MAX_CREATOR_FEE_BPS (5%)
  maxLegacyFeeBps: 1_000n, // release-3 set_fee_bps upper bound used by the UI (the module enforces its own)
  maxPlatformShareBps: 5_000n, // MAX_PLATFORM_SHARE_BPS (50% of each creator fee)
  maxSupplyCutBps: 100n, // MAX_SUPPLY_CUT_BPS (1% of the supply)
  maxCreateFee: 10_000_000_000n, // MAX_CREATE_FEE (10 SUI)
} as const;

const U64_MAX = (1n << 64n) - 1n;

export interface SharedRef { objectId: string; initialSharedVersion: string }
export interface OwnedRef { objectId: string; version: string; digest: string }

/** What the panel can ask the AdminCap to do. bps and MIST as bigint. */
export type SuiAdminAction =
  | { kind: "treasury"; treasury: string }
  | { kind: "feeSplit"; platformFeeBps: bigint; creatorFeeBps: bigint }
  | { kind: "legacyFee"; feeBps: bigint; creatorShareBps: bigint }
  | { kind: "platformShare"; bps: bigint }
  | { kind: "supplyCut"; bps: bigint }
  | { kind: "createFee"; mist: bigint }
  | { kind: "graduationFee"; mist: bigint }
  | { kind: "paused"; paused: boolean }
  | { kind: "launchParams"; virtualNative: bigint; virtualToken: bigint; curveSupply: bigint; poolSupply: bigint; graduationFee: bigint }
  | { kind: "lowerPlatformFee"; market: SharedRef; coinType: string; platformFeeBps: bigint; currentPlatformFeeBps?: bigint };

/** The Move functions an action calls (all must exist in the package). */
export function adminFunctions(a: SuiAdminAction): string[] {
  switch (a.kind) {
    case "treasury": return ["set_treasury"];
    case "feeSplit": return ["set_fee_split"];
    case "legacyFee": return ["set_fee_bps", "set_creator_share_bps"];
    case "platformShare": return ["set_platform_share_bps"];
    case "supplyCut": return ["set_supply_cut_bps"];
    case "createFee": return ["set_create_fee"];
    case "graduationFee": return ["set_graduation_fee"];
    case "paused": return ["set_paused"];
    case "launchParams": return ["set_launch_params"];
    case "lowerPlatformFee": return ["lower_platform_fee"];
  }
}

export const actionSupported = (a: SuiAdminAction | SuiAdminAction["kind"], fns: ReadonlySet<string>) =>
  adminFunctions(typeof a === "string" ? ({ kind: a } as SuiAdminAction) : a).every((f) => fns.has(f));

const isAddr = (v: string) => /^0x[0-9a-fA-F]{1,64}$/.test(v.trim()) && !/^0x0*$/.test(v.trim());
const u64 = (v: bigint) => v >= 0n && v <= U64_MAX;

/** Why the module would refuse the action (its own asserts, restated), or null. */
export function adminActionProblem(a: SuiAdminAction): string | null {
  const L = SUI_ADMIN_LIMITS;
  switch (a.kind) {
    case "treasury": return isAddr(a.treasury) ? null : "Enter a non-zero Sui address (0x…).";
    case "feeSplit":
      if (a.platformFeeBps < 0n || a.platformFeeBps > L.maxPlatformFeeBps) return "Platform fee must be 0-600 bps (6%).";
      if (a.creatorFeeBps < 0n || a.creatorFeeBps > L.maxCreatorFeeBps) return "Creator fee must be 0-500 bps (5%).";
      return null;
    case "legacyFee":
      if (a.feeBps < 0n || a.feeBps > L.maxLegacyFeeBps) return "Total fee must be 0-1000 bps.";
      if (a.creatorShareBps < 0n || a.creatorShareBps > 10_000n) return "Creator share must be 0-10000 bps of the fee.";
      return null;
    case "platformShare": return a.bps >= 0n && a.bps <= L.maxPlatformShareBps ? null : "Platform share must be 0-5000 bps (50%) of each creator fee.";
    case "supplyCut": return a.bps >= 0n && a.bps <= L.maxSupplyCutBps ? null : "Supply cut must be 0-100 bps (1%).";
    case "createFee": return a.mist >= 0n && a.mist <= L.maxCreateFee ? null : "Create fee must be 0-10 SUI.";
    case "graduationFee": return u64(a.mist) ? null : "Graduation fee must be a u64 MIST amount.";
    case "paused": return null;
    case "launchParams":
      if (![a.virtualNative, a.virtualToken, a.curveSupply, a.poolSupply, a.graduationFee].every(u64)) return "Launch params must be u64 values.";
      if (a.virtualNative === 0n || a.virtualToken === 0n || a.curveSupply === 0n) return "Virtual reserves and the curve supply must be positive.";
      return null;
    case "lowerPlatformFee":
      if (!isAddr(a.market.objectId) || !/^\d+$/.test(a.market.initialSharedVersion)) return "Pick a market.";
      if (!a.coinType.includes("::")) return "The market's coin type is unknown.";
      if (a.platformFeeBps < 0n) return "The fee cannot be negative.";
      if (a.currentPlatformFeeBps !== undefined && a.platformFeeBps > a.currentPlatformFeeBps) return "A market's platform fee can only go down (EFeeRaise).";
      return null;
  }
}

export interface SuiAdminRefs {
  /** Package to call (the latest upgrade for an upgraded package; functions keep their original types). */
  callPackage: string;
  launchpad: SharedRef;
  adminCap: OwnedRef;
}

/** One PTB for one or more actions, each `<pkg>::launchpad::<fn>(&AdminCap, &mut Launchpad|Market, ...)`. */
export function buildAdminTx(refs: SuiAdminRefs, actions: SuiAdminAction[]): Transaction {
  if (actions.length === 0) throw new Error("Nothing to do.");
  for (const a of actions) {
    const p = adminActionProblem(a);
    if (p) throw new Error(p);
  }
  const pkg = normalizeSuiAddress(refs.callPackage);
  const tx = new Transaction();
  const cap = tx.objectRef({ objectId: normalizeSuiAddress(refs.adminCap.objectId), version: refs.adminCap.version, digest: refs.adminCap.digest });
  let lpArg: ReturnType<Transaction["sharedObjectRef"]> | null = null;
  const lp = () => (lpArg ??= tx.sharedObjectRef({ objectId: normalizeSuiAddress(refs.launchpad.objectId), initialSharedVersion: refs.launchpad.initialSharedVersion, mutable: true }));
  const call = (fn: string, args: Parameters<Transaction["moveCall"]>[0]["arguments"] = []) =>
    tx.moveCall({ target: `${pkg}::launchpad::${fn}`, arguments: [cap, lp(), ...(args ?? [])] });
  for (const a of actions) {
    switch (a.kind) {
      case "treasury": call("set_treasury", [tx.pure.address(normalizeSuiAddress(a.treasury.trim()))]); break;
      case "feeSplit": call("set_fee_split", [tx.pure.u64(a.platformFeeBps), tx.pure.u64(a.creatorFeeBps)]); break;
      case "legacyFee":
        call("set_fee_bps", [tx.pure.u64(a.feeBps)]);
        call("set_creator_share_bps", [tx.pure.u64(a.creatorShareBps)]);
        break;
      case "platformShare": call("set_platform_share_bps", [tx.pure.u64(a.bps)]); break;
      case "supplyCut": call("set_supply_cut_bps", [tx.pure.u64(a.bps)]); break;
      case "createFee": call("set_create_fee", [tx.pure.u64(a.mist)]); break;
      case "graduationFee": call("set_graduation_fee", [tx.pure.u64(a.mist)]); break;
      case "paused": call("set_paused", [tx.pure.bool(a.paused)]); break; // &TxContext is implicit
      case "launchParams":
        call("set_launch_params", [tx.pure.u64(a.virtualNative), tx.pure.u64(a.virtualToken), tx.pure.u64(a.curveSupply), tx.pure.u64(a.poolSupply), tx.pure.u64(a.graduationFee)]);
        break;
      case "lowerPlatformFee":
        tx.moveCall({
          target: `${pkg}::launchpad::lower_platform_fee`, typeArguments: [a.coinType],
          arguments: [cap, tx.sharedObjectRef({ objectId: normalizeSuiAddress(a.market.objectId), initialSharedVersion: a.market.initialSharedVersion, mutable: true }), tx.pure.u64(a.platformFeeBps)],
        });
        break;
    }
  }
  return tx;
}

// ── fees earned (the market keeps running totals; nothing waits to be collected) ─────────────

export interface SuiMarketFeeRow { market: string; coinType: string; index: bigint; treasury: string; feeBps: bigint; creatorShareBps: bigint; creatorFees: bigint; treasuryFees: bigint; initialSharedVersion: string }

/** A market's platform part of the trade fee, derived as `market_fee_split` does for a market without
 *  the FeeSplit field: fee - floor(fee * creator_share / 10^4). */
export const derivedPlatformFeeBps = (feeBps: bigint, creatorShareBps: bigint) => feeBps - (feeBps * creatorShareBps) / 10_000n;

export function feeTotals(rows: readonly SuiMarketFeeRow[]): { treasuryFees: bigint; creatorFees: bigint; markets: number } {
  return rows.reduce((s, r) => ({ treasuryFees: s.treasuryFees + r.treasuryFees, creatorFees: s.creatorFees + r.creatorFees, markets: s.markets + 1 }), { treasuryFees: 0n, creatorFees: 0n, markets: 0 });
}

/** A Market object's GraphQL `contents.json` (+ type repr and shared version) as a fee row; null when
 *  it is not a market of `launchpad` under `packageId` (types keep the ORIGINAL package id). */
export function marketFeeRow(packageId: string, launchpad: string, o: { address: string; owner?: { __typename?: string; initialSharedVersion?: string | number } | null; repr: string; json: Record<string, unknown> }): SuiMarketFeeRow | null {
  const m = /^(0x[0-9a-fA-F]+)::launchpad::Market<(.+)>$/.exec(o.repr);
  if (!m || normalizeSuiAddress(m[1]) !== normalizeSuiAddress(packageId)) return null;
  const j = o.json;
  if (typeof j.launchpad !== "string" || normalizeSuiAddress(j.launchpad) !== normalizeSuiAddress(launchpad)) return null;
  if (o.owner?.__typename !== "Shared" || o.owner.initialSharedVersion === undefined) return null;
  const big = (k: string) => {
    const v = j[k];
    if (typeof v !== "string" && typeof v !== "number") throw new Error(`market ${o.address}: ${k} missing`);
    return BigInt(v);
  };
  return {
    market: normalizeSuiAddress(o.address), coinType: m[2], index: big("index"), treasury: normalizeSuiAddress(String(j.treasury)),
    feeBps: big("fee_bps"), creatorShareBps: big("creator_share_bps"), creatorFees: big("creator_fees"), treasuryFees: big("treasury_fees"),
    initialSharedVersion: String(o.owner.initialSharedVersion),
  };
}

// ── mainnet publish ───────────────────────────────────────────────────────────────────────────

export interface SuiPublishBytes {
  package: string;
  network: string;
  policy: string;
  digest: string; // hex, Sui's package digest of modules + dependencies
  modules: string[]; // base64
  dependencies: string[];
  sourceSha256?: string;
  cli?: string;
  frameworkRev?: string | null;
  configure: SuiConfigureParams;
}

export interface SuiConfigureParams {
  platformFeeBps: number; creatorFeeBps: number; platformShareBps: number; supplyCutBps: number;
  createFee: string; virtualNative: string; virtualToken: string; curveSupply: string; poolSupply: string; graduationFee: string;
  computedAt?: string;
}

/** Sui's MovePackage digest (hex): blake2b-256 over the sorted (blake2b-256 of each module, each
 *  dependency id). The hasher is injected so this file needs no hash dependency of its own. */
export function suiPackageDigest(modulesB64: readonly string[], dependencies: readonly string[], blake2b256: (b: Uint8Array) => Uint8Array, fromB64: (s: string) => Uint8Array): string {
  const hex = (u: Uint8Array) => Array.from(u, (b) => b.toString(16).padStart(2, "0")).join("");
  const addr = (a: string) => {
    const h = normalizeSuiAddress(a).slice(2);
    return Uint8Array.from(h.match(/../g)!.map((x) => parseInt(x, 16)));
  };
  const parts = [...modulesB64.map((m) => blake2b256(fromB64(m))), ...dependencies.map(addr)];
  parts.sort((a, b) => (hex(a) < hex(b) ? -1 : hex(a) > hex(b) ? 1 : 0));
  const all = new Uint8Array(parts.length * 32);
  parts.forEach((p, i) => all.set(p, i * 32));
  return hex(blake2b256(all));
}

/** Publish + make the UpgradeCap immutable in ONE PTB: no upgrade can ever add code that reaches
 *  market reserves (contracts/sui/tools/publish-launchpad.ts's default; mainnet refuses upgradeable). */
export function buildPublishTx(bytes: Pick<SuiPublishBytes, "modules" | "dependencies">): Transaction {
  if (!Array.isArray(bytes.modules) || bytes.modules.length !== 2) throw new Error("Expected the launchpad and math modules.");
  const tx = new Transaction();
  const [upgradeCap] = tx.publish({ modules: [...bytes.modules], dependencies: bytes.dependencies.map((d) => normalizeSuiAddress(d)) });
  tx.moveCall({ target: "0x2::package::make_immutable", arguments: [upgradeCap] });
  return tx;
}

export interface SuiLaunchpadDeployment {
  digest: string;
  packageId: string;
  launchpadObject: string;
  launchpadInitialSharedVersion: string;
  adminCap: OwnedRef;
  upgradeCap: string | null;
}

type ChangedObject = { objectId: string; outputState: string; outputVersion: string | null; outputDigest: string | null; outputOwner: unknown; idOperation: string };

/** The ids a successful publish created, from its effects (`SuiExecuted` shape). Never predicted. */
export function parseLaunchpadPublish(executed: { digest: string; effects: { changedObjects: ChangedObject[] }; objectTypes: Record<string, string> }, sender: string): SuiLaunchpadDeployment {
  const created = executed.effects.changedObjects.filter((c) => c.idOperation === "Created");
  const pkgs = created.filter((c) => c.outputState === "PackageWrite");
  if (pkgs.length !== 1) throw new Error("The publish effects hold no single new package.");
  const packageId = normalizeSuiAddress(pkgs[0].objectId);
  const typeOf = (id: string) => {
    for (const [k, v] of Object.entries(executed.objectTypes)) if (normalizeSuiAddress(k) === normalizeSuiAddress(id)) return v;
    return "";
  };
  const isType = (c: ChangedObject, name: string) => {
    const t = typeOf(c.objectId);
    const m = /^(0x[0-9a-fA-F]+)::launchpad::(\w+)$/.exec(t);
    return !!m && normalizeSuiAddress(m[1]) === packageId && m[2] === name;
  };
  const launchpad = created.filter((c) => isType(c, "Launchpad"));
  const cap = created.filter((c) => isType(c, "AdminCap"));
  if (launchpad.length !== 1 || cap.length !== 1) throw new Error("The publish effects lack the Launchpad or the AdminCap.");
  const owner = launchpad[0].outputOwner as { $kind?: string; Shared?: { initialSharedVersion?: string | number } } | null;
  if (owner?.$kind !== "Shared") throw new Error("The new Launchpad is not shared.");
  const isv = String(owner.Shared?.initialSharedVersion ?? launchpad[0].outputVersion ?? "");
  if (!/^\d+$/.test(isv)) throw new Error("The new Launchpad has no initial shared version.");
  const capOwner = cap[0].outputOwner as { $kind?: string; AddressOwner?: string } | null;
  if (capOwner?.$kind !== "AddressOwner" || normalizeSuiAddress(capOwner.AddressOwner ?? "") !== normalizeSuiAddress(sender)) throw new Error("The AdminCap did not go to the publisher.");
  if (!cap[0].outputVersion || !cap[0].outputDigest) throw new Error("The AdminCap has no version in the effects.");
  const upgrade = created.find((c) => /::package::UpgradeCap$/.test(typeOf(c.objectId)));
  return {
    digest: executed.digest, packageId, launchpadObject: normalizeSuiAddress(launchpad[0].objectId), launchpadInitialSharedVersion: isv,
    adminCap: { objectId: normalizeSuiAddress(cap[0].objectId), version: cap[0].outputVersion, digest: cap[0].outputDigest },
    upgradeCap: upgrade ? normalizeSuiAddress(upgrade.objectId) : null,
  };
}

/** The `sui` entry for lib/generated/move-mainnet.json (lib/move/mainnet.ts `suiMainnetConfig` shape).
 *  The owner pastes it; the browser never writes the file. */
export function mainnetJsonEntry(d: SuiLaunchpadDeployment, deployedAt: string) {
  return {
    network: "mainnet",
    packageId: d.packageId,
    launchpadObject: d.launchpadObject,
    launchpadInitialSharedVersion: d.launchpadInitialSharedVersion,
    adminCap: d.adminCap.objectId,
    upgradeCap: d.upgradeCap,
    publishDigest: d.digest,
    deployedAt,
  };
}

/** The follow-up AdminCap PTB on the fresh package: treasury (the owner's choice), fee split, platform
 *  share, supply cut, create fee, curve + graduation fee. Mirrors the ops tool's configureTx. */
export function buildConfigureTx(d: Pick<SuiLaunchpadDeployment, "packageId" | "launchpadObject" | "launchpadInitialSharedVersion" | "adminCap">, p: SuiConfigureParams, treasury: string): Transaction {
  if (!isAddr(treasury)) throw new Error("Enter the treasury (fee) address first.");
  return buildAdminTx({ callPackage: d.packageId, launchpad: { objectId: d.launchpadObject, initialSharedVersion: d.launchpadInitialSharedVersion }, adminCap: d.adminCap }, [
    { kind: "treasury", treasury },
    { kind: "feeSplit", platformFeeBps: BigInt(p.platformFeeBps), creatorFeeBps: BigInt(p.creatorFeeBps) },
    { kind: "platformShare", bps: BigInt(p.platformShareBps) },
    { kind: "supplyCut", bps: BigInt(p.supplyCutBps) },
    { kind: "createFee", mist: BigInt(p.createFee) },
    { kind: "launchParams", virtualNative: BigInt(p.virtualNative), virtualToken: BigInt(p.virtualToken), curveSupply: BigInt(p.curveSupply), poolSupply: BigInt(p.poolSupply), graduationFee: BigInt(p.graduationFee) },
  ]);
}
