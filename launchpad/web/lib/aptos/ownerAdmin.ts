/** APTOS OWNER DASHBOARD: the pure payload builders behind components/aptos/AptosOwnerPanel.
 *
 * - Mainnet publish: `0x1::code::publish_package_txn(metadata, code)` with the checked-in bytes
 *   (lib/generated/aptos-launchpad-publish.json, scripts/aptos-build-publish-bytes.mjs) re-addressed to the
 *   owner's wallet. Aptos modules carry their publisher's address, so the 32 placeholder bytes are replaced with
 *   the owner's: proven byte-identical to a direct compile for that address (scripts/aptos-owner-admin.test.mjs and
 *   the builder's --check). The package is IMMUTABLE; init_module makes the publisher admin AND treasury.
 * - The registry (Config + launch index) address: sha3-256(publisher || "pad_launch_v3::registry" || 0xFE).
 * - Every admin entry of the v3 module as entry-function data, with the module's own bounds checked first.
 * - The lib/generated/move-mainnet.json `aptos` entry the app reads after the publish.
 *
 * Nothing here reads the network, signs or submits.
 */
import { sha3_256 } from "@noble/hashes/sha3.js";

export const APTOS_REGISTRY_SEED = "pad_launch_v3::registry";
export const APTOS_ADMIN_LIMITS = {
  maxPlatformFeeBps: 600n, maxCreatorFeeBps: 500n, maxPlatformShareBps: 5_000n, maxSupplyCutBps: 100n,
  maxCreateFee: 1_000_000_000n, // 10 APT
} as const;
const U64_MAX = (1n << 64n) - 1n;

export interface AptosPublishBytes { placeholder: string; function: string; metadata: string; code: string[]; codeSha256: string; package: string }

/** 0x + 64 lowercase hex, or null. */
export function aptosLong(a: string): string | null {
  const t = String(a ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(t)) return null;
  const v = `0x${t.slice(2).toLowerCase().padStart(64, "0")}`;
  return /^0x0+$/.test(v) ? null : v;
}

const hexBytes = (h: string) => Uint8Array.from((h.replace(/^0x/, "").match(/../g) ?? []).map((b) => parseInt(b, 16)));
const toHex = (u: Uint8Array) => "0x" + [...u].map((b) => b.toString(16).padStart(2, "0")).join("");

/** The publish payload for `owner`: the placeholder address swapped for the owner's in every module. */
export function aptosPublishPayload(bytes: AptosPublishBytes, ownerRaw: string): { function: `${string}::${string}::${string}`; functionArguments: [Uint8Array, Uint8Array[]]; codeHex: string[] } {
  const owner = aptosLong(ownerRaw);
  if (!owner) throw new Error("Connect the owner's Aptos wallet first.");
  const ph = bytes.placeholder.replace(/^0x/, "").toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(ph)) throw new Error("Bad placeholder in the publish bytes.");
  if (owner.slice(2) === ph) throw new Error("That address is the build placeholder.");
  const codeHex = bytes.code.map((c) => {
    const h = c.replace(/^0x/, "").toLowerCase();
    if (!h.includes(ph)) throw new Error("A module does not carry the placeholder address: rebuild the publish bytes.");
    return "0x" + h.replaceAll(ph, owner.slice(2));
  });
  return { function: "0x1::code::publish_package_txn", functionArguments: [hexBytes(bytes.metadata), codeHex.map(hexBytes)], codeHex };
}

/** The v3 registry object's address for a publisher. */
export function aptosRegistryFor(ownerRaw: string): string {
  const owner = aptosLong(ownerRaw);
  if (!owner) throw new Error("bad address");
  const seed = new TextEncoder().encode(APTOS_REGISTRY_SEED);
  const buf = new Uint8Array(32 + seed.length + 1);
  buf.set(hexBytes(owner), 0); buf.set(seed, 32); buf[buf.length - 1] = 0xfe;
  return toHex(sha3_256(buf));
}

/** The `aptos` entry of lib/generated/move-mainnet.json for a committed publish. */
export function aptosMainnetEntry(ownerRaw: string, publishTx: string, deployedAt = new Date().toISOString()) {
  const owner = aptosLong(ownerRaw);
  if (!owner || !/^0x[0-9a-fA-F]{64}$/.test(publishTx)) throw new Error("bad publish result");
  return { network: "mainnet", moduleAddress: owner, registryAddress: aptosRegistryFor(owner), publishTx: publishTx.toLowerCase(), deployedAt, abi: "v3" };
}

export type AptosAdminAction =
  | { kind: "treasury"; treasury: string }
  | { kind: "feeSplit"; platformFeeBps: bigint; creatorFeeBps: bigint }
  | { kind: "platformShare"; bps: bigint }
  | { kind: "supplyCut"; bps: bigint }
  | { kind: "launchFees"; createFee: bigint; graduationFee: bigint }
  | { kind: "curve"; virtualNative: bigint; virtualToken: bigint; curveSupply: bigint; poolSupply: bigint }
  | { kind: "paused"; paused: boolean }
  | { kind: "transferAdmin"; to: string }
  | { kind: "creatorReceiver"; token: string; receiver: string };

const u64 = (v: bigint, what: string) => { if (v < 0n || v > U64_MAX) throw new Error(`${what} is out of range.`); return v.toString(); };
const addr = (a: string, what: string) => { const v = aptosLong(a); if (!v) throw new Error(`${what}: not an Aptos address.`); return v; };

/** Entry-function data for an admin action on the module at `moduleAddress` (bounds checked like the module does). */
export function aptosAdminCall(moduleAddress: string, a: AptosAdminAction): { function: `${string}::${string}::${string}`; functionArguments: (string | boolean)[] } {
  const mod = addr(moduleAddress, "module");
  const f = (name: string, args: (string | boolean)[]) => ({ function: `${mod}::launchpad::${name}` as `${string}::${string}::${string}`, functionArguments: args });
  const L = APTOS_ADMIN_LIMITS;
  switch (a.kind) {
    case "treasury": return f("set_treasury", [addr(a.treasury, "Treasury")]);
    case "feeSplit":
      if (a.platformFeeBps > L.maxPlatformFeeBps) throw new Error("Platform fee is at most 6%.");
      if (a.creatorFeeBps > L.maxCreatorFeeBps) throw new Error("Creator fee is at most 5%.");
      return f("set_fee_split", [u64(a.platformFeeBps, "Platform fee"), u64(a.creatorFeeBps, "Creator fee")]);
    case "platformShare":
      if (a.bps > L.maxPlatformShareBps) throw new Error("The platform share is at most 50% of each creator fee.");
      return f("set_platform_share_bps", [u64(a.bps, "Share")]);
    case "supplyCut":
      if (a.bps > L.maxSupplyCutBps) throw new Error("The supply cut is at most 1%.");
      return f("set_supply_cut_bps", [u64(a.bps, "Supply cut")]);
    case "launchFees":
      if (a.createFee > L.maxCreateFee) throw new Error("The create fee is at most 10 APT.");
      return f("set_launch_fees", [u64(a.createFee, "Create fee"), u64(a.graduationFee, "Graduation fee")]);
    case "curve":
      if (a.curveSupply + a.poolSupply > 1_000_000_000_000_000n) throw new Error("Curve + pool supply exceed the 1B supply.");
      return f("set_curve", [u64(a.virtualNative, "Virtual APT"), u64(a.virtualToken, "Virtual tokens"), u64(a.curveSupply, "Curve supply"), u64(a.poolSupply, "Pool supply")]);
    case "paused": return f("set_paused", [a.paused]);
    case "transferAdmin": return f("transfer_admin", [addr(a.to, "New admin")]);
    case "creatorReceiver": return f("set_creator_receiver", [addr(a.token, "Token"), addr(a.receiver, "Receiver")]);
  }
}
