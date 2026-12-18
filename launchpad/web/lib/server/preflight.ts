import "server-only";
import crypto from "node:crypto";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  createPublicClient,
  defineChain,
  fallback,
  formatUnits,
  getAddress,
  http,
  isAddress,
  parseAbi,
  keccak256,
  toHex,
  type Address,
  type PublicClient,
} from "viem";
import {
  CHAINS,
  MAINNET_TARGET_KEYS,
  UPCOMING_MAINNETS,
  chainMeta,
  hasV3,
  isDeployed,
  mainnetTarget,
  quotesFor,
  venueChainCatalog,
  v2QuotesFor,
  rpcUrlFor,
  type Deployment,
  type UpcomingMainnet,
} from "../chains";
import { externalV2For, externalV4For, type V2Protocol } from "../externalVenues";
import { KV_ENABLED, kvClaim, kvClaimOwner, kvLoad, kvMutate, kvUnclaim } from "./kv";
import { PLATFORM_OWNER, isSignatureShaped } from "./verify";
import { swrCache } from "./cache";
import { READ_FALLBACKS } from "./client";
import { serverRpcPolicy } from "../rpcPolicy";
import { hasPlatformAuthority } from "../platformAuthority";
import { multisigFindings, coreAuthorityFindings } from "../deploymentAuthority";
import { assertRpcChainIdentity, withVerifiedRpcChain } from "../rpcIdentity";
import { authorizePreflightAttestation, resolvePreflightOwner, knownTestnetSignerFindings, attestationMatchesOwner } from "../preflightAuthority";

/**
 * MAINNET DEPLOY PREFLIGHT
 *
 * MAINNET_AUDIT.md lists blockers as prose. Prose does not stop anybody. This module turns
 * each one into a check that actually runs against the live world, so "four blockers are
 * open" is a red light on a page rather than a sentence someone skims.
 *
 * Two rules it is built around:
 *  - **Fail closed.** An unreachable RPC, an unparseable env var, a KV that times out - all
 *    of those are FAIL, never "probably fine". The only thing worse than a red preflight is
 *    a green one that was green because a probe errored.
 *  - **Prove, don't read config.** "KV_REST_API_URL is set" is not the same fact as "a write
 *    to KV comes back". "PLATFORM_OWNER looks like a multisig" is not the same fact as
 *    "there is code at that address on the chain we are about to deploy to". Every check
 *    below does the second one. The v2-venue block is the sharpest example: the swap fee is
 *    SOLVED from the router's own quote rather than read from a constant, because
 *    "PancakeSwap charges 25 bps, not 30" is exactly the kind of fact a config file gets
 *    wrong quietly.
 *
 * It never signs, sends, or spends anything: every RPC call here is a read.
 */

export type CheckStatus = "pass" | "fail" | "warn";

export interface Check {
  id: string;
  label: string;
  status: CheckStatus;
  /** What we actually observed. */
  detail: string;
  /** What to do when it is not passing. Empty on a pass. */
  fix?: string;
}

export interface Preflight {
  chain: string;
  label: string;
  /** Null while 0xVault has not activated a deployment target for this network. */
  chainId: number | null;
  /** Scheduled reports are static activation gates and never touch an RPC or wallet. */
  scheduled?: boolean;
  /** Separates known network identity from an unactivated application deployment. */
  expectedChainId?: number;
  activationPending?: boolean;
  networkStatus?: "rpc-observed";
  /** True only when NOTHING failed. Warnings do not block. */
  ok: boolean;
  failed: number;
  warned: number;
  checks: Check[];
  /** Sequence the next attestation signature must carry (replay guard). */
  nextSeq: Record<string, number>;
  at: number;
}

// Public addresses of keys created only for testnet work. They are written down here so a
// MAINNET preflight can refuse them; testnet preflight is allowed to use them.
const TESTNET_DEPLOYERS = new Set([
  "0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72".toLowerCase(),
  "0xEf3F235a4651f5834E41C9293e47Eb8997eB2aE4".toLowerCase(),
]);

const ATTEST_KEY = "preflight:attest";
/** Attestations the operator can make. Each is a claim BY THE OPERATOR, not a fact we
 *  verified - the UI must label them that way. */
export const ATTESTATIONS = {
  "v4-audit": {
    label: "External v4 audit complete",
    what: "TaxHook + V4Locker have been reviewed by an external auditor and the findings are resolved.",
  },
} as const;
export type AttestationId = keyof typeof ATTESTATIONS;
export const ATTESTATION_IDS = Object.keys(ATTESTATIONS) as AttestationId[];

type AttestRecord = { value: boolean; seq: number; at: number; by: string; note?: string };
type AttestStore = Record<string, AttestRecord>; // `${chain}:${id}` -> record

const attestField = (chain: string, id: string) => `${chain}:${id}`;

/** The canonical message the platform owner signs. `seq` is the replay guard: it must equal
 *  the CURRENT stored sequence, so an old signature cannot be replayed to flip a flag back. */
export function attestationMessage(chain: string, id: string, value: boolean, seq: number, note: string): string {
  return [
    "0xvault.fun deploy attestation",
    `chain: ${chain}`,
    `item: ${id}`,
    `acknowledged: ${value}`,
    `seq: ${seq}`,
    `note: ${note}`,
  ].join("\n");
}

async function loadAttest(): Promise<AttestStore> {
  return kvLoad<AttestStore>(ATTEST_KEY, {});
}

/**
 * Record an operator attestation. Owner-signed (ERC-1271 aware on the resolved target, so a
 * Safe can sign it - which matters, because the whole point of the platform-owner check is
 * that the owner SHOULD be a Safe).
 */
export async function setAttestation(input: {
  chain: string;
  id: string;
  value: boolean;
  seq: number;
  note?: string;
  signature: `0x${string}`;
}): Promise<AttestRecord> {
  const { chain, id, value } = input;
  if (!ATTESTATION_IDS.includes(id as AttestationId)) throw bad(`unknown attestation: ${id}`, 400);
  const target = resolveTarget(chain);
  const note = String(input.note ?? "").slice(0, 300);
  const seq = Number(input.seq);
  if (!Number.isInteger(seq) || seq < 0) throw bad("seq must be a non-negative integer", 400);

  const owner = await authorizePreflightAttestation({
    chainKey: chain,
    target,
    unactivated: UPCOMING_MAINNETS.some((candidate) => candidate.key === chain),
    env: process.env,
    signatureShaped: isSignatureShaped(input.signature),
    verify: (resolved, authority) => {
      // Known deployment targets may be outside the frontend's CHAINS filter. Use
      // exactly this catalog target; never relax clientsFor's generic auth policy.
      const client = clientFor(resolved);
      return withVerifiedRpcChain(client, resolved.chainId, () => client.verifyMessage({
        address: authority,
        message: attestationMessage(chain, id, value, seq, note),
        signature: input.signature,
        mode: "eoa",
      }));
    },
  });

  const field = attestField(chain, id);
  // Atomic: the whole attestation store is one blob, so two attestations landing together
  // through a load/save would drop one. Also where the replay guard is ENFORCED - the seq
  // is compared against the stored value inside the compare-and-set, not before it.
  return kvMutate<AttestStore, AttestRecord>(ATTEST_KEY, () => ({}), (cur) => {
    const prev = cur[field];
    const expected = prev ? prev.seq + 1 : 0;
    if (seq !== expected) throw bad(`stale attestation: sign seq ${expected}, not ${seq}`, 409);
    const rec: AttestRecord = { value, seq, at: Date.now(), by: owner, note: note || undefined };
    cur[field] = rec;
    return { next: cur, result: rec };
  });
}

function bad(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

/** The most USEFUL line of a viem error. `details` carries the node's own words ("Archive
 *  requests require a personal token"), which is the sentence an operator can act on;
 *  viem's own wrapper just says the parameters were invalid. */
function errText(e: any, max = 180): string {
  const s = e?.details || e?.shortMessage || e?.message || String(e);
  return String(s).replace(/https?:\/\/[^\s)]+/gi, "[RPC endpoint]").replace(/\s+/g, " ").trim().slice(0, max);
}

// ---------------------------------------------------------------------------
// Target resolution
// ---------------------------------------------------------------------------

/** Config for a deploy target: a mainnet target (not in CHAINS until deployed) or, if the
 *  operator has already enabled it, the live chain entry. */
function resolveTarget(key: string): Deployment | undefined {
  return CHAINS.find((c) => c.key === key && c.kind !== "move")
    ?? venueChainCatalog().find((c) => c.key === key && c.kind !== "move")
    ?? mainnetTarget(key);
}

export function preflightTargets(): { key: string; label: string; chainId: number | null; scheduled?: boolean }[] {
  // Include already-live mainnets (Robinhood Chain and Monad included), not only the
  // undeployed MAINNET_TARGETS list. Venue rollouts happen after the base launchpad deploy,
  // so omitting live chains made the owner console blind to exactly those V2/V4 upgrades.
  const keys = [...new Set([
    ...MAINNET_TARGET_KEYS,
    ...venueChainCatalog().filter((c) => c.kind !== "move" && c.mainnet === true).map((c) => c.key),
  ])];
  const configured = keys.map((k) => {
    const t = resolveTarget(k)!;
    return { key: k, label: chainMeta(k)?.label ?? k, chainId: t.chainId };
  });
  const configuredKeys = new Set(keys);
  const scheduled = UPCOMING_MAINNETS
    .filter((chain) => !configuredKeys.has(chain.key))
    .map((chain) => ({ key: chain.key, label: chain.label, chainId: null, scheduled: true as const }));
  return [...configured, ...scheduled];
}

function clientFor(t: Deployment, archive = false): PublicClient {
  const policy = serverRpcPolicy(t.key, rpcUrlFor(t.key) || t.rpcUrl, process.env);
  const rpc = archive ? policy.archive : policy.primary;
  const chain = defineChain({
    id: t.chainId,
    name: chainMeta(t.key)?.label ?? t.key,
    nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpc] } },
  });
  const opts = { timeout: 12_000, retryCount: 1, retryDelay: 300, batch: false, fetchOptions: { cache: "no-store" as const } };
  // Arc's configured endpoint is PUBLIC and limits per IP: when the server's own traffic has spent that
  // budget it refuses with "rate limit exceeded", which read as a dozen false FAILs here. Fall back to the
  // same second public node the app's reads use (lib/server/client.ts READ_FALLBACKS) - same chain, so
  // assertRpcChainIdentity still holds. Archive reads stay on the archive endpoint alone.
  // These checks read CURRENT state, so the second node goes FIRST: the configured endpoint is usually the one
  // the server's own traffic has exhausted, and waiting out its retries before falling back made a cold gate 31 s.
  // The archive check needs history the second node does not keep: it stays on the archive endpoint. A long
  // retry ladder there cost ~9 s and still met the same refusal, so one quick retry, then report it.
  const extra = archive ? [] : (READ_FALLBACKS[t.key] ?? []).filter((u) => u !== rpc);
  const transport = extra.length
    ? fallback([...extra.map((u) => http(u, { ...opts, retryCount: 0 })), http(rpc, { ...opts, retryCount: 2 })])
    : http(rpc, opts);
  return createPublicClient({ chain, transport }) as PublicClient;
}

// ---------------------------------------------------------------------------
// Checks
// ---------------------------------------------------------------------------

const pass = (id: string, label: string, detail: string): Check => ({ id, label, status: "pass", detail });
const fail = (id: string, label: string, detail: string, fix: string): Check => ({ id, label, status: "fail", detail, fix });
const warn = (id: string, label: string, detail: string, fix: string): Check => ({ id, label, status: "warn", detail, fix });

/**
 * Fail-closed report for a mainnet without an activated 0xVault deployment. Keeping this
 * in the same operator surface as configured networks prevents
 * "unknown chain" from being mistaken for missing UI work, while deliberately avoiding RPC,
 * KV, wallet and attestation actions against an unverified target.
 */
function scheduledPreflight(chain: UpcomingMainnet): Preflight {
  const v2Ready = chain.compatibility.v2.state === "code-ready";
  const checks: Check[] = [
    pass(
      "scheduled-state",
      "0xVault activation pending",
      `${chain.label}: ${chain.status}. Public opening is announced for ${chain.launchDate}; third-party infrastructure access does not activate our launcher.`,
    ),
    pass(
      "testnet-guard",
      "Testnet reuse guard",
      `Build validation rejects chain ${chain.forbiddenTestnet.chainId}, testnet RPC hosts ${chain.forbiddenTestnet.rpcUrls.join(" and ")}, and ${chain.forbiddenTestnet.explorer} in the ${chain.key} mainnet slot.`,
    ),
    v2Ready
      ? pass("v2-compatibility", "V2 contract compatibility", chain.compatibility.v2.reason)
      : fail("v2-compatibility", "V2 contract compatibility", chain.compatibility.v2.reason, "Resolve the contract compatibility blocker and re-audit before deployment planning."),
    fail(
      "network-identity",
      "0xVault deployment target",
      chain.blockers.slice(0, 2).join("; "),
      `The published mainnet chain id is ${chain.expectedChainId}. Recheck the public RPC against a current block, simulate deployment and confirm the operator addresses; never copy testnet values.`,
    ),
    fail(
      "mainnet-contracts",
      "0xVault mainnet contracts",
      chain.blockers.slice(2, 4).join("; "),
      "Complete the external review, deploy our launcher and router, verify their source and wiring, then complete ownership acceptance and a capped canary before activation.",
    ),
    fail(
      "v3-compatibility",
      "V3 integration",
      chain.compatibility.v3.reason,
      "Keep V3 disabled until the experimental launcher is independently reviewed, deployed and verified on mainnet.",
    ),
    fail(
      "v4-release",
      "V4 integration and audit",
      chain.compatibility.v4.reason,
      "Keep our V4 launcher disabled until its Arc settlement and payout adaptation and immutable hook contracts pass an external audit.",
    ),
  ];
  const failed = checks.filter((check) => check.status === "fail").length;
  return {
    chain: chain.key,
    label: chain.label,
    chainId: null,
    scheduled: true,
    expectedChainId: chain.expectedChainId,
    activationPending: true,
    networkStatus: "rpc-observed",
    ok: false,
    failed,
    warned: 0,
    checks,
    nextSeq: {},
    at: Date.now(),
  };
}

/** MAINNET_AUDIT §2.3. Not "the env vars exist" - an actual write that comes back. */
async function checkKv(): Promise<Check> {
  const id = "kv";
  const label = "Durable KV";
  if (!KV_ENABLED) {
    return fail(
      id,
      label,
      "Shared KV configuration is missing or invalid. Production saves, payment claims and automatic bridge minting are disabled; temporary local storage is not a production fallback.",
      "Provision Vercel KV (or any Upstash-compatible Redis REST endpoint) and set both vars in the production environment.",
    );
  }
  // A unique single-use claim key: SET NX then a real (uncached) GET, so this proves a
  // round trip to the STORE, not a hit on the in-process TTL cache.
  const probeKey = `preflight:probe:${crypto.randomUUID()}`;
  const probeId = crypto.randomUUID();
  try {
    const took = await kvClaim(probeKey, probeId, 120);
    if (!took) return fail(id, label, "KV refused the probe write.", "Check the KV token's write permission.");
    const readBack = await kvClaimOwner(probeKey);
    if (readBack !== probeId) {
      return fail(id, label, `KV wrote but read back ${readBack === null ? "nothing" : "a different value"}.`, "The store is not durable - check the endpoint and token point at the same database.");
    }
    return pass(id, label, "Write and read-back round-tripped through the durable store.");
  } catch (e: any) {
    return fail(id, label, `KV round trip threw: ${errText(e)}`, "Fix connectivity/credentials before anything that takes money ships.");
  } finally {
    await kvUnclaim(probeKey, probeId); // never throws
  }
}

/** MAINNET_AUDIT §2.4. */
function checkKycTreasury(): Check[] {
  const out: Check[] = [];
  const evm = process.env.KYC_TREASURY_EVM?.trim() ?? "";
  if (!evm) {
    out.push(fail("kyc-evm", "KYC treasury (EVM)", "KYC_TREASURY_EVM is unset - fee quotes return an empty payTo.", "Set it to the treasury address that should receive KYC application fees."));
  } else if (!isAddress(evm)) {
    out.push(fail("kyc-evm", "KYC treasury (EVM)", `KYC_TREASURY_EVM is not a valid address: ${evm.slice(0, 20)}`, "Set a checksummed 0x address."));
  } else if (/^0x0+$/.test(evm)) {
    out.push(fail("kyc-evm", "KYC treasury (EVM)", "KYC_TREASURY_EVM is the zero address - fees would be burned.", "Set a real treasury address."));
  } else {
    out.push(pass("kyc-evm", "KYC treasury (EVM)", `Fees route to ${getAddress(evm)}.`));
  }

  // SOL has been REMOVED from the fee path rather than half-wired: it was quoted while
  // /api/kyc-fee answered 501 for it, and it cannot be verified honestly because a Solana
  // payer address cannot be bound to the EVM address the badge attaches to. See
  // lib/server/kycPayments.ts. Any leftover Solana treasury is now a live hazard - it is an
  // address someone might still be told to pay, with nothing on our side able to reconcile
  // it - so its mere presence is a blocker.
  const sol = process.env.KYC_TREASURY_SOL?.trim() ?? "";
  if (sol) {
    out.push(fail("kyc-sol", "No unverifiable payment assets", `KYC_TREASURY_SOL is still set (${sol.slice(0, 12)}…). SOL is not an accepted asset: /api/kyc-fee refuses it and nothing can turn a SOL transfer into an application.`, "Unset KYC_TREASURY_SOL. If SOL is to come back it needs a payer-to-creator binding first, not just an address."));
  } else {
    out.push(pass("kyc-sol", "No unverifiable payment assets", "Every asset the fee endpoint quotes (ETH, USDC, USDT) is one it verifies from an on-chain receipt."));
  }
  return out;
}

function configuredPlatformOwner(t: Deployment): Address | null {
  return resolvePreflightOwner(t.key, process.env);
}

/** MAINNET_AUDIT §2.5: production authority must be a multisig, not one EOA. */
async function checkPlatformOwner(client: PublicClient, t: Deployment): Promise<Check> {
  const id = "platform-owner";
  const label = "Platform owner is a multisig";
  const suffix = t.key.toUpperCase().replace(/-/g, "_");
  const envName = `PLATFORM_OWNER_${suffix}`;
  const raw = process.env[envName]?.trim() || process.env.PLATFORM_OWNER?.trim() || "";
  const fixText = `Deploy a Safe (or equivalent) on the target chain and set ${envName} (or PLATFORM_OWNER) to it. One EOA must not hold production LP-locker ownership, KYC attestation and fee-review signing.`;
  if (!raw) {
    return fail(id, label, `${envName} and PLATFORM_OWNER are unset.`, fixText);
  }
  const owner = configuredPlatformOwner(t);
  if (!owner) return fail(id, label, `${envName}/PLATFORM_OWNER is not a valid nonzero address.`, fixText);
  if (t.mainnet === true && TESTNET_DEPLOYERS.has(owner.toLowerCase())) {
    return fail(id, label, `The configured owner is a known testnet-only address (${owner}).`, fixText);
  }
  try {
    const code = await client.getCode({ address: owner });
    if (!code || code === "0x") {
      const detail = `${owner} holds no code on ${t.key} - it is an EOA, not a multisig.`;
      return t.mainnet === true ? fail(id, label, detail, fixText) : warn(id, label, `${detail} Acceptable for an isolated testnet rehearsal only.`, fixText);
    }
    if (t.mainnet) {
      const abi = [
        { type: "function", name: "getOwners", stateMutability: "view", inputs: [], outputs: [{ type: "address[]" }] },
        { type: "function", name: "getThreshold", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
      ] as const;
      const [owners, threshold] = await Promise.all([
        client.readContract({ address: owner, abi, functionName: "getOwners" }),
        client.readContract({ address: owner, abi, functionName: "getThreshold" }),
      ]);
      const problems = [...multisigFindings(owners, threshold), ...knownTestnetSignerFindings(owners, TESTNET_DEPLOYERS)];
      if (problems.length) return fail(id, label, problems.join("; "), fixText);
      return pass(id, label, `${owner} exposes ${owners.length} distinct owners and requires ${threshold} approvals. This verifies configuration, not control of the signers.`);
    }
    return pass(id, label, `${owner} is a contract on ${t.key}; multisig signer policy is not enforced on testnets.`);
  } catch (e: any) {
    return fail(id, label, `Could not read code at ${owner}: ${errText(e)}`, "Fix the RPC before trusting this check.");
  }
}

/** Core deployment ownership is independent of venue/factory availability. */
async function checkCoreAuthority(client: PublicClient, t: Deployment): Promise<Check> {
  const id = "core-authority";
  const label = "Core ownership and treasury";
  if (!t.contracts.launchpad || !hasV3(t)) return pass(id, label, "No generic V3/curve core is configured; its authority is not in use.");
  const owner = configuredPlatformOwner(t);
  if (!owner) return fail(id, label, "No explicit platform owner is configured for this core.", "Confirm the intended multisig and configure the owner before validating handover.");
  const treasuryRaw = process.env[`CORE_FEE_RECIPIENT_${envKey(t.key)}`]?.trim() || owner;
  if (!hasPlatformAuthority(treasuryRaw)) return fail(id, label, "Expected core fee recipient is invalid or zero.", "Set CORE_FEE_RECIPIENT_<CHAIN> to the confirmed treasury address, or use the configured owner.");
  const expectedTreasury = getAddress(treasuryRaw);
  const abi = parseAbi([
    "function admin() view returns (address)",
    "function feeRecipient() view returns (address)",
    "function owner() view returns (address)",
    "function protocolFeeRecipient() view returns (address)",
    "function locker() view returns (address)",
  ]);
  try {
    const pad = getAddress(t.contracts.launchpad);
    const actualLocker = await client.readContract({ address: pad, abi, functionName: "locker" }) as Address;
    if (actualLocker.toLowerCase() !== t.contracts.locker?.toLowerCase()) throw new Error("launcher locker does not match the configured locker");
    const read = (address: Address, functionName: "admin" | "feeRecipient" | "owner" | "protocolFeeRecipient") => client.readContract({ address, abi, functionName });
    const [admin, feeRecipient] = await Promise.all([read(pad, "admin"), read(pad, "feeRecipient")]);
    await rpcPace();
    const [lockerOwner, lockerFeeRecipient] = await Promise.all([read(actualLocker, "owner"), read(actualLocker, "protocolFeeRecipient")]);
    const problems = coreAuthorityFindings({ expectedOwner: owner, expectedTreasury, admin, feeRecipient, lockerOwner, lockerFeeRecipient });
    if (problems.length) return fail(id, label, problems.join("; "), "Finish the admin and two-step locker ownership handovers. Immutable treasury mismatches require a replacement deployment or an explicitly reviewed treasury configuration; admin transfer cannot change them.");
    return pass(id, label, `Core admin and locker owner match ${owner}; both immutable treasury values match ${expectedTreasury}.`);
  } catch (error) {
    return fail(id, label, errText(error), "Verify the deployed core/locker ABI and addresses through a working RPC. No failed read counts as an accepted handover.");
  }
}

/** Enough gas in the deploy key, and it must not be the testnet throwaway. */
async function checkDeployer(client: PublicClient, t: Deployment): Promise<Check> {
  const id = "deployer";
  const label = "Deployer funded";
  const suffix = t.key.toUpperCase().replace(/-/g, "_");
  const envName = `DEPLOYER_${suffix}`;
  const raw = process.env[envName]?.trim() || process.env.MAINNET_DEPLOYER?.trim() || "";
  if (!raw) {
    return fail(id, label, `${envName} and MAINNET_DEPLOYER are unset - nothing to check the balance of.`, `Set ${envName} to the ADDRESS (never the key) that will broadcast on this chain.`);
  }
  if (!isAddress(raw)) return fail(id, label, `${envName}/MAINNET_DEPLOYER is not a valid address: ${raw.slice(0, 20)}`, "Set a checksummed 0x address.");
  const addr = getAddress(raw) as Address;
  if (t.mainnet === true && TESTNET_DEPLOYERS.has(addr.toLowerCase())) {
    return fail(
      id,
      label,
      `The configured mainnet deployer is a known testnet-only key's address (${addr}).`,
      "Generate a fresh key in a signer you control (hardware wallet or a Safe-managed deployer). The testnet key has been handled loosely and must never touch real money.",
    );
  }
  const min = minDeployWei(t.key);
  try {
    const balance = await client.getBalance({ address: addr });
    const sym = /^(bsc-mainnet|bnb-testnet)$/.test(t.key) ? "BNB" : t.key === "monad-mainnet" ? "MON" : t.key === "stable-mainnet" ? "USDT0" : "ETH";
    const have = `${Number(formatUnits(balance, 18)).toFixed(5)} ${sym}`;
    const need = `${Number(formatUnits(min, 18)).toFixed(5)} ${sym}`;
    if (balance < min) {
      return fail(id, label, `${addr} holds ${have}, below the ${need} floor for this chain.`, `Fund the deployer to at least ${need}, or lower MAINNET_MIN_DEPLOY_WEI if you have measured the real cost with a fork simulation.`);
    }
    return pass(id, label, `${addr} holds ${have} (floor ${need}).`);
  } catch (e: any) {
    return fail(id, label, `Balance read failed: ${errText(e)}`, "Fix the RPC before trusting this check.");
  }
}

/** Per-chain gas floor for the full deploy, overridable once you have measured it. These are
 *  deliberately GENEROUS: running out of gas halfway leaves a half-wired launchpad on a real
 *  chain, which is far more expensive than over-funding the deployer. */
function minDeployWei(key: string): bigint {
  const override = process.env.MAINNET_MIN_DEPLOY_WEI?.trim();
  if (override && /^[0-9]+$/.test(override)) return BigInt(override);
  if (key === "ethereum-mainnet") return 500_000_000_000_000_000n; // 0.5 ETH
  if (key === "bsc-mainnet") return 200_000_000_000_000_000n; // 0.2 BNB
  return 50_000_000_000_000_000n; // 0.05 ETH - Base and other cheap L2s
}

const TOTAL_SUPPLY_SELECTOR = "0x18160ddd";

/**
 * MAINNET_AUDIT §2.2: the DAO's double-vote defence is `balanceOf` AT the proposal's
 * snapshot block. Public RPCs keep ~128 blocks of state; the shortest ballot is an hour. So
 * probe at the depth the shortest ballot actually needs, and probe STATE (an eth_call at an
 * old block), not just a header - a pruned node still serves headers and would pass a
 * header-only check while silently failing every vote.
 */
async function checkArchive(client: PublicClient, t: Deployment): Promise<Check> {
  const id = "archive-rpc";
  const label = "Archive RPC";
  const fixText = "Configure server-only ARCHIVE_RPC_" + t.key.toUpperCase().replace(/-/g, "_") + " with a verified historical-state endpoint. Keep provider credentials out of NEXT_PUBLIC_*; mainnet voting fails closed without snapshot state.";
  try {
    await assertRpcChainIdentity(client, t.chainId);
    const head = await client.getBlockNumber();
    // Measure the chain's real block time instead of assuming one, so the lookback is
    // "one hour of blocks" on a 2s L2 and on a 12s L1 alike.
    const sample = head > 1000n ? head - 1000n : 0n;
    const [hNow, hThen] = await Promise.all([client.getBlock({ blockNumber: head }), client.getBlock({ blockNumber: sample })]);
    const spanSec = Number(hNow.timestamp - hThen.timestamp);
    const blocks = Number(head - sample);
    const blockTime = blocks > 0 && spanSec > 0 ? spanSec / blocks : 12;
    const needed = Math.ceil(3600 / blockTime); // the 1-hour minimum vote window
    const lookback = BigInt(Math.min(Math.max(needed, 256), 200_000));
    if (head <= lookback) return warn(id, label, `Chain head is only ${head} blocks - too short to probe ${lookback} back.`, "Re-run once the chain has more history.");
    const target = head - lookback;

    // 1. header at depth - cheap, and distinguishes "no history" from "no state".
    await client.getBlock({ blockNumber: target });
    // 2. STATE at depth - this is the capability the DAO snapshot actually depends on.
    const res = await client.call({ to: t.contracts.weth as Address, data: TOTAL_SUPPLY_SELECTOR, blockNumber: target });
    if (!res.data || res.data === "0x") {
      return fail(id, label, `Historical eth_call at block ${target} (~1h back) returned empty - the node has no state that far back.`, fixText);
    }
    return pass(id, label, `Historical state read at block ${target} succeeded (${lookback} blocks back, ~${(Number(lookback) * blockTime / 60).toFixed(0)} min at ${blockTime.toFixed(1)}s/block).`);
  } catch (e: any) {
    return fail(id, label, `Historical read failed: ${errText(e)}`, fixText);
  }
}

/**
 * The addresses in lib/chains.ts, re-proved against the chain we are about to deploy to.
 * A wrong WETH address here does not throw - it silently pairs every launch against a
 * token nobody wants. So: code present, 18 decimals on the base, the launchpad's fee tier
 * enabled on the factory, and every quote's decimals matching what the UI will price with.
 */
async function checkChainAddresses(client: PublicClient, t: Deployment): Promise<Check[]> {
  const out: Check[] = [];
  const decimalsAbi = [{ type: "function", name: "decimals", stateMutability: "view", inputs: [], outputs: [{ type: "uint8" }] }] as const;
  const symbolAbi = [{ type: "function", name: "symbol", stateMutability: "view", inputs: [], outputs: [{ type: "string" }] }] as const;
  const tickAbi = [{ type: "function", name: "feeAmountTickSpacing", stateMutability: "view", inputs: [{ type: "uint24" }], outputs: [{ type: "int24" }] }] as const;

  // --- Uniswap v3 factory ---
  // An EMPTY factory is not a misconfiguration, it is a chain where Uniswap v3 does not
  // exist (BNB testnet is one). Failing that would put a permanent red on a board whose
  // whole value is that red means "fix this", and the v3 venue is simply unavailable there:
  // lib/chains.ts gates the venue on the same address, so nothing can route to a v3 pool
  // that is not there. A configured-but-wrong factory still fails loudly below.
  if (!t.contracts.factory) {
    out.push(pass("dex-factory", "Uniswap v3 factory", "Not deployed on this chain, so the v3 venue is unavailable here. v2 is the venue for this chain."));
  } else
  try {
    const code = await client.getCode({ address: t.contracts.factory as Address });
    if (!code || code === "0x") throw new Error("no code at the configured factory address");
    const spacing = (await client.readContract({ address: t.contracts.factory as Address, abi: tickAbi, functionName: "feeAmountTickSpacing", args: [t.feeTier] })) as number;
    if (!spacing) throw new Error(`fee tier ${t.feeTier} is not enabled on this factory`);
    out.push(pass("dex-factory", "Uniswap v3 factory", `${t.contracts.factory} live, ${t.feeTier / 10000}% tier enabled (spacing ${spacing}).`));
  } catch (e: any) {
    out.push(fail("dex-factory", "Uniswap v3 factory", `${t.contracts.factory}: ${errText(e)}`, "Correct the factory address in lib/chains.ts against developers.uniswap.org, or the deploy will revert (or worse, succeed against the wrong DEX)."));
  }

  // --- base asset ---
  // Most chains use an 18dp wrapped native. Stable is intentionally V2-only and settles
  // directly in 6dp USDT0; requiring 18 here made its correct configuration impossible.
  try {
    const expectedDecimals = t.baseDecimals ?? 18;
    const [dec, sym] = await Promise.all([
      client.readContract({ address: t.contracts.weth as Address, abi: decimalsAbi, functionName: "decimals" }) as Promise<number>,
      client.readContract({ address: t.contracts.weth as Address, abi: symbolAbi, functionName: "symbol" }) as Promise<string>,
    ]);
    if (Number(dec) !== expectedDecimals) throw new Error(`decimals() = ${dec}, chains.ts says ${expectedDecimals}`);
    if (sym !== t.baseSymbol) throw new Error(`symbol() = "${sym}" but chains.ts says "${t.baseSymbol}"`);
    out.push(pass("base-asset", "Base asset", `${t.contracts.weth} is ${sym}, ${expectedDecimals}dp.`));
  } catch (e: any) {
    out.push(fail("base-asset", "Base asset", `${t.contracts.weth}: ${errText(e)}`, "A wrong base asset pairs every launch against the wrong token. Re-verify the address before deploying."));
  }

  // --- quote assets ---
  const quotes = quotesFor(t);
  const wrong: string[] = [];
  for (const q of quotes) {
    await rpcPace();
    try {
      const dec = (await client.readContract({ address: q.address as Address, abi: decimalsAbi, functionName: "decimals" })) as number;
      if (Number(dec) !== q.decimals) wrong.push(`${q.symbol} is ${dec}dp on-chain, chains.ts says ${q.decimals}dp`);
    } catch (e: any) {
      wrong.push(`${q.symbol} (${q.address}) did not answer decimals(): ${errText(e, 90)}`);
    }
  }
  if (wrong.length) {
    out.push(fail("quotes", "Quote assets", wrong.join("; "), "Fix the decimals in lib/chains.ts. A wrong decimals figure misprices every pool opened against that quote by orders of magnitude."));
  } else {
    out.push(pass("quotes", "Quote assets", `${quotes.length} pairing asset(s) verified on-chain: ${quotes.map((q) => `${q.symbol}/${q.decimals}dp`).join(", ")}.`));
  }
  return out;
}

// ---------------------------------------------------------------------------
// The Uniswap-v2 venue
// ---------------------------------------------------------------------------
//
// WHY THESE CHECKS EXIST AT ALL. On the v3 path the sell tax lives in LaunchRouter, so a
// sell through Uniswap's own router or any aggregator pays ZERO - v3's `swap` reverts if
// the token delivers the pool less than it computed, so a v3 token that taxed sells could
// not be sold. v4 fixes it in a hook and src/v4 is FROZEN pending audit. A v2 pair derives
// `amountIn` from its own balance AFTER the caller has paid, which tolerates
// fee-on-transfer - so v2 is currently the ONLY venue where the sell tax is a property of
// the token instead of a property of the route. That makes the v2 addresses load-bearing
// in a way the v3 ones are not, and a wrong one here does not throw: it silently seeds a
// pool on a venue nobody trades, or quotes against a fee constant that is 5 bps out.
//
// The addresses live here rather than in lib/chains.ts because that file is owned
// elsewhere; every entry is env-overridable per chain, and each one is re-proved against
// the chain below rather than trusted. See BSC_MAINNET.md for the chain-entry shape this
// should eventually move into.

interface V2Venue {
  /** Human name, used in the check text. PancakeSwap and Uniswap are NOT interchangeable. */
  name: string;
  /** Stable's router deliberately does not wrap the chain's ERC-20 settlement asset. */
  protocol: V2Protocol;
  factory: Address;
  router: Address;
  /** The venue's swap fee in bps. PancakeSwap v2 is 25, Uniswap v2 is 30. This is MEASURED
   *  against the live router below, not assumed - it is the single most copy-pasteable
   *  mistake on BSC. */
  swapFeeBps: number;
  /** Pair init-code hash, where the factory exposes it. Uniswap v2's factory does not have
   *  the getter at all; PancakeSwap's does, which makes a successful match a positive
   *  identification of the fork rather than just "something v2-shaped answered". */
  initCodeHash?: `0x${string}`;
}

const envKey = (chainKey: string) => chainKey.toUpperCase().replace(/-/g, "_");

// The production fallback RPCs are intentionally public. Pace long preflight runs so
// providers with per-second quotas report chain truth instead of intermittent 429s.
// Pacing between RPC calls so the gate never trips a per-IP rate limit (a limit error reads as a FAIL).
const paceMs = new AsyncLocalStorage<number>();
const rpcPace = () => {
  const ms = paceMs.getStore() ?? 250;
  return ms > 0 ? new Promise<void>((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
};

/** Per-chain env overrides, so a venue can be corrected without a redeploy of this file.
 *  An override that is not a valid address is a FAIL, never a silent fallback. */
function v2VenueFor(chainKey: string): { venue?: V2Venue; error?: string } {
  const k = envKey(chainKey);
  const target = resolveTarget(chainKey);
  const configured = target ? externalV2For(target.chainId) : undefined;
  const base: V2Venue | undefined = configured
    ? {
        name: configured.name,
        protocol: configured.protocol,
        factory: getAddress(configured.factory) as Address,
        router: getAddress(configured.router) as Address,
        swapFeeBps: configured.swapFeeBps,
        initCodeHash: configured.initCodeHash,
      }
    : undefined;
  const rawFactory = process.env[`V2_FACTORY_${k}`]?.trim();
  const rawRouter = process.env[`V2_ROUTER_${k}`]?.trim();
  const rawFee = process.env[`V2_SWAP_FEE_BPS_${k}`]?.trim();

  if (rawFactory && !isAddress(rawFactory)) return { error: `V2_FACTORY_${k} is not a valid address` };
  if (rawRouter && !isAddress(rawRouter)) return { error: `V2_ROUTER_${k} is not a valid address` };
  const fee = rawFee ? Number(rawFee) : base?.swapFeeBps;
  if (rawFee && (!Number.isInteger(fee) || fee! < 0 || fee! > 100)) {
    return { error: `V2_SWAP_FEE_BPS_${k} must be an integer between 0 and 100` };
  }

  const factory = (rawFactory ? getAddress(rawFactory) : base?.factory) as Address | undefined;
  const router = (rawRouter ? getAddress(rawRouter) : base?.router) as Address | undefined;
  if (!factory || !router || fee === undefined) {
    return { error: `no v2 venue is configured for ${chainKey}` };
  }
  return {
    venue: {
      name: rawFactory || rawRouter ? `${base?.name ?? "v2 venue"} (env override)` : base!.name,
      protocol: base!.protocol,
      factory,
      router,
      swapFeeBps: fee,
      // An overridden factory is a different contract, so the recorded hash no longer applies.
      initCodeHash: rawFactory ? undefined : base?.initCodeHash,
    },
  };
}

const V2_FACTORY_ABI = [
  { type: "function", name: "getPair", stateMutability: "view", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "createPair", stateMutability: "nonpayable", inputs: [{ type: "address" }, { type: "address" }], outputs: [{ type: "address" }] },
  { type: "function", name: "allPairsLength", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  { type: "function", name: "INIT_CODE_PAIR_HASH", stateMutability: "view", inputs: [], outputs: [{ type: "bytes32" }] },
] as const;

const V2_ROUTER_ABI = [
  { type: "function", name: "factory", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "WETH", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "getAmountsOut", stateMutability: "view", inputs: [{ type: "uint256" }, { type: "address[]" }], outputs: [{ type: "uint256[]" }] },
] as const;

const V2_PAIR_ABI = [
  { type: "function", name: "token0", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "getReserves", stateMutability: "view", inputs: [], outputs: [{ type: "uint112" }, { type: "uint112" }, { type: "uint32" }] },
] as const;

const V2_LAUNCHER_ABI = [
  { type: "function", name: "factory", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "locker", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "admin", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "quoteAllowed", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
  // The three fee-lever constants. Read to prove the DEPLOYED launcher is the one the app
  // is built against - see checkV2Deployment.
  { type: "function", name: "MAX_BURN_BPS", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "MAX_QUOTE_SKIM_BPS", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
  { type: "function", name: "ANTI_SNIPE_PLATFORM_BPS", stateMutability: "view", inputs: [], outputs: [{ type: "uint16" }] },
] as const;

/**
 * The caps the app enforces client-side before it opens a wallet, mirrored from
 * `V2Launcher`. Duplicated in lib/client/exec.ts (V2_MAX_BURN_BPS / V2_MAX_QUOTE_SKIM_BPS /
 * V2_ANTI_SNIPE_PLATFORM_BPS) because that file imports wagmi and cannot be pulled into a
 * server module. `checkV2Deployment` asserts them against the deployed bytecode, so the two
 * copies drifting apart is a red preflight rather than a mis-encoded launch.
 */
const V2_EXPECTED_CAPS = { MAX_BURN_BPS: 5000, MAX_QUOTE_SKIM_BPS: 500, ANTI_SNIPE_PLATFORM_BPS: 10000 } as const;

const V2_DIVIDEND_ROUTER_ABI = [
  { type: "function", name: "launcher", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "pricer", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

const V2_LOCKER_ABI = [
  { type: "function", name: "launchpad", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "MIN_LOCK", stateMutability: "view", inputs: [], outputs: [{ type: "uint64" }] },
] as const;

/** Someone has to be the `from` of a read-only simulation. The burn address is a safe
 *  choice precisely because nobody can act as it. */
const SIM_CALLER = "0x000000000000000000000000000000000000dEaD" as Address;

/** A deterministic address that has no pair anywhere, derived rather than picked so it
 *  cannot collide with a real token. `n` lets us step to a fresh one in the vanishingly
 *  unlikely event that a griefer has created a pair for it. */
function pairProbe(chainKey: string, n: number): Address {
  return getAddress(`0x${keccak256(toHex(`0xvault.preflight.pair-probe:${chainKey}:${n}`)).slice(-40)}`);
}

/**
 * The venue is what it says it is.
 *
 * The router check is the one that matters most and is the easiest to skip: a router bound
 * to a DIFFERENT factory than the one we seed into does not error, it just sends every
 * trade the app routes to a pool that is not ours.
 */
async function checkV2Venue(client: PublicClient, t: Deployment, venue: V2Venue, block: bigint): Promise<Check> {
  const id = "v2-venue";
  const label = `v2 venue (${venue.name})`;
  const fixText = `Set V2_FACTORY_${envKey(t.key)} / V2_ROUTER_${envKey(t.key)} to this chain's real v2 addresses, verified on its own explorer. On BNB Chain the venue is PancakeSwap v2, NOT Uniswap - different addresses and a different pair init-code hash.`;
  try {
    const [factoryCode, routerCode] = await Promise.all([
      client.getCode({ address: venue.factory }),
      client.getCode({ address: venue.router }),
    ]);
    if (!factoryCode || factoryCode === "0x") throw new Error(`no code at the factory ${venue.factory}`);
    if (!routerCode || routerCode === "0x") throw new Error(`no code at the router ${venue.router}`);

    const [boundFactory, routerWeth, pairs] = await Promise.all([
      client.readContract({ address: venue.router, abi: V2_ROUTER_ABI, functionName: "factory", blockNumber: block }) as Promise<Address>,
      client.readContract({ address: venue.router, abi: V2_ROUTER_ABI, functionName: "WETH", blockNumber: block }) as Promise<Address>,
      client.readContract({ address: venue.factory, abi: V2_FACTORY_ABI, functionName: "allPairsLength", blockNumber: block }) as Promise<bigint>,
    ]);
    if (boundFactory.toLowerCase() !== venue.factory.toLowerCase()) {
      throw new Error(`router.factory() is ${boundFactory}, not the configured factory - the router trades on a different venue than we would seed`);
    }
    const directSettlement = venue.protocol === "stable-v2";
    if (!directSettlement && routerWeth.toLowerCase() !== t.contracts.weth.toLowerCase()) {
      throw new Error(`router.WETH() is ${routerWeth} but chains.ts base asset is ${t.contracts.weth}`);
    }
    // "Has code and answers a v2 ABI" is NOT the same fact as "is this chain's venue".
    // Measured on 2026-07-31: Ethereum's Uniswap v2 factory address
    // 0x5C69bEe701ef814a2B6a3EDD4B1652CB9cc5aA6f ALSO holds code on BNB Chain, with 1,082
    // pairs on it - a replayed deployment nobody trades. A copy-pasted address from the
    // Ethereum runbook would therefore pass every shape check and silently seed launches
    // onto a ghost venue. The live venues carry 516k (Ethereum), 2.65M (BSC) and 3.0M
    // (Base) pairs, so this floor separates them from that by two orders of magnitude.
    // This is a BNB Chain-specific collision guard, not a universal popularity test:
    // Robinhood Chain's official PancakeSwap factory is new and legitimately has far fewer
    // pairs. Applying BSC's threshold there falsely rejects the address Pancake publishes.
    if (t.chainId === 56 && pairs < 10_000n) {
      throw new Error(`the factory holds only ${pairs} pairs - this is a dead or replayed clone, not the chain's live v2 venue`);
    }
    // Only where the fork exposes it. Uniswap v2's factory has no such getter, so its
    // absence is expected there and is not evidence of anything.
    let hashNote = "";
    if (venue.initCodeHash) {
      const onChain = (await client.readContract({ address: venue.factory, abi: V2_FACTORY_ABI, functionName: "INIT_CODE_PAIR_HASH", blockNumber: block })) as `0x${string}`;
      if (onChain.toLowerCase() !== venue.initCodeHash.toLowerCase()) {
        throw new Error(`INIT_CODE_PAIR_HASH is ${onChain}, not the recorded ${venue.initCodeHash} - this is a different v2 fork`);
      }
      hashNote = ", init-code hash matches";
    }
    const settlementNote = directSettlement
      ? `direct ERC-20 settlement in ${t.baseSymbol}; router.WETH() is not used by V2Launcher`
      : "WETH() = the configured base asset";
    return pass(id, label, `factory ${venue.factory} (${pairs} pairs), router ${venue.router} bound to it, ${settlementNote}${hashNote}.`);
  } catch (e: any) {
    return fail(id, label, errText(e, 260), fixText);
  }
}

/**
 * The venue's swap fee, SOLVED from the router's own quote rather than believed.
 *
 * PancakeSwap v2 keeps 25 bps (numerator 9975/10000); Uniswap v2 keeps 30 (997/1000). Fee
 * math written against 30 bps is wrong on BSC by 5 bps a hop - enough that an amountOutMin
 * derived from the wrong constant either leaves value on the table or reverts a multi-hop.
 *
 * Reserves and the quote are read AT THE SAME PINNED BLOCK, so no price move can land
 * between them and turn a correct venue into a red light.
 */
async function checkV2Fee(client: PublicClient, t: Deployment, venue: V2Venue, block: bigint): Promise<Check> {
  const id = "v2-fee";
  const label = "v2 swap fee";
  const fixText = `Correct swapFeeBps for this chain (V2_SWAP_FEE_BPS_${envKey(t.key)}) and re-check every place the app sizes amountOutMin. PancakeSwap v2 is 25 bps; Uniswap v2 is 30.`;
  const base = getAddress(t.contracts.weth) as Address;
  try {
    // Any reasonably deep quote will do; take the first one that actually has a pair.
    const others = quotesFor(t).filter((q) => q.address.toLowerCase() !== base.toLowerCase());
    let pair: Address | undefined;
    let ref: (typeof others)[number] | undefined;
    for (const q of others) {
      const p = (await client.readContract({ address: venue.factory, abi: V2_FACTORY_ABI, functionName: "getPair", args: [base, q.address as Address], blockNumber: block })) as Address;
      if (p && p !== "0x0000000000000000000000000000000000000000") {
        pair = p;
        ref = q;
        break;
      }
    }
    if (!pair || !ref) {
      return warn(id, label, "No reference pair between the base asset and any configured quote, so the fee cannot be measured.", `Declared as ${venue.swapFeeBps} bps and NOT verified. Re-run once a base/quote pair exists on ${venue.name}.`);
    }

    const [token0, reserves, amounts] = await Promise.all([
      client.readContract({ address: pair, abi: V2_PAIR_ABI, functionName: "token0", blockNumber: block }) as Promise<Address>,
      client.readContract({ address: pair, abi: V2_PAIR_ABI, functionName: "getReserves", blockNumber: block }) as Promise<readonly [bigint, bigint, number]>,
      client.readContract({ address: venue.router, abi: V2_ROUTER_ABI, functionName: "getAmountsOut", args: [10n ** 18n, [base, ref.address as Address]], blockNumber: block }) as Promise<readonly bigint[]>,
    ]);
    const baseIsToken0 = token0.toLowerCase() === base.toLowerCase();
    const rIn = baseIsToken0 ? reserves[0] : reserves[1];
    const rOut = baseIsToken0 ? reserves[1] : reserves[0];
    const observed = amounts[1];
    if (rIn <= 10n ** 18n || rOut === 0n || observed === 0n) {
      return warn(id, label, `The ${venue.name} ${t.baseSymbol}/${ref.symbol} pair is too thin to measure a fee from.`, `Declared as ${venue.swapFeeBps} bps and NOT verified.`);
    }

    // Search the whole plausible range instead of testing two hypotheses, so a fork that
    // ships some other number reports the real one rather than just "not 25".
    const amountIn = 10n ** 18n;
    let measured = -1;
    for (let num = 10_000n; num >= 9_900n; num--) {
      const withFee = amountIn * num;
      if ((withFee * rOut) / (rIn * 10_000n + withFee) === observed) {
        measured = Number(10_000n - num);
        break;
      }
    }
    if (measured < 0) {
      return fail(id, label, `Could not solve for the fee from ${venue.name}'s own quote on ${t.baseSymbol}/${ref.symbol} - the router does not price like a plain v2 clone.`, fixText);
    }
    if (measured !== venue.swapFeeBps) {
      return fail(id, label, `${venue.name} charges ${measured} bps on ${t.baseSymbol}/${ref.symbol}, but this deployment is configured for ${venue.swapFeeBps}.`, fixText);
    }
    return pass(id, label, `Measured ${measured} bps from ${venue.name}'s own quote on ${t.baseSymbol}/${ref.symbol} at block ${block} - matches the configured value.`);
  } catch (e: any) {
    return fail(id, label, `Fee measurement failed: ${errText(e)}`, fixText);
  }
}

/**
 * The pair-creation path works.
 *
 * `V2Launcher.launch()` calls `getPair` and then `createPair` on the injected factory. If
 * that reverts, it reverts inside a launch - after the creator has approved their quote and
 * expects a token. So prove it now.
 *
 * SIMULATED, NEVER SENT. `eth_call` against a state-changing function executes the code and
 * throws the result away; no transaction is built, signed or broadcast, and the chain is
 * not touched. The returned address is what the factory WOULD create.
 */
async function checkV2PairCreation(client: PublicClient, t: Deployment, venue: V2Venue, block: bigint): Promise<Check> {
  const id = "v2-pair-create";
  const label = "v2 pair creation";
  const base = getAddress(t.contracts.weth) as Address;
  try {
    let probe: Address | undefined;
    for (let n = 0; n < 4; n++) {
      const candidate = pairProbe(t.key, n);
      const existing = (await client.readContract({ address: venue.factory, abi: V2_FACTORY_ABI, functionName: "getPair", args: [candidate, base], blockNumber: block })) as Address;
      if (existing === "0x0000000000000000000000000000000000000000") {
        probe = candidate;
        break;
      }
    }
    if (!probe) return warn(id, label, "Every probe address already has a pair, which should be impossible.", "Investigate before deploying - something is creating pairs for derived addresses.");

    const { result } = await client.simulateContract({
      address: venue.factory,
      abi: V2_FACTORY_ABI,
      functionName: "createPair",
      args: [probe, base],
      account: SIM_CALLER,
      blockNumber: block,
    });
    if (!result || result === "0x0000000000000000000000000000000000000000") {
      throw new Error("the factory returned the zero address");
    }
    return pass(id, label, `createPair(probe, ${t.baseSymbol}) simulates clean on ${venue.name} and would produce ${result}. Read-only: nothing was sent.`);
  } catch (e: any) {
    return fail(id, label, `createPair simulation reverted on ${venue.name}: ${errText(e)}`, "A launch cannot open a pair on this venue. Fix the factory address before deploying - this reverts INSIDE a user's launch transaction, after they have approved their quote.");
  }
}

/**
 * Dividends are payable in something with a market.
 *
 * `RewardsVault` pays the holders' slice in the launch's QUOTE asset, so every allow-listed
 * quote is a dividend token. A dividend paid in a token that cannot be sold on the venue is
 * not a dividend, it is a receipt - and it is worse than paying nothing, because the UI
 * shows a claimable balance the holder can never realise.
 *
 * `V2_QUOTES_<CHAIN>` narrows the v2 venue's quote set independently of the v3 one, which
 * is the intended fix when a stable has a real v3 market but no v2 liquidity.
 */
async function checkV2Dividends(client: PublicClient, t: Deployment, venue: V2Venue, block: bigint): Promise<Check> {
  const id = "v2-dividends";
  const label = "Dividend assets tradeable";
  const k = envKey(t.key);
  const base = getAddress(t.contracts.weth) as Address;

  const explicit = (process.env[`V2_QUOTES_${k}`] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  for (const a of explicit) {
    if (!isAddress(a)) return fail(id, label, `V2_QUOTES_${k} contains "${a.slice(0, 24)}", which is not an address.`, "Give a comma-separated list of checksummed addresses, or unset it to fall back to the chain's configured quotes.");
  }
  const knownQuotes = quotesFor(t);
  const unknown = explicit.filter((a) => !knownQuotes.some((q) => q.address.toLowerCase() === a.toLowerCase()));
  if (unknown.length) {
    return fail(
      id,
      label,
      `V2_QUOTES_${k} contains ${unknown.join(", ")}, which is not a configured quote asset.`,
      "Add the asset with its verified symbol and decimals in chains.ts before allowing it on V2.",
    );
  }
  const configured = explicit.length
    ? explicit.map((a) => knownQuotes.find((q) => q.address.toLowerCase() === a.toLowerCase())!)
    : v2QuotesFor(t);
  // The base asset IS the venue's settlement asset; there is no pair of it against itself
  // and nothing to prove.
  const assets = configured.filter((q) => q.address.toLowerCase() !== base.toLowerCase());
  if (!assets.length) {
    return pass(id, label, `Only ${t.baseSymbol} is offered as a pairing asset, so every dividend is paid in the venue's own settlement asset.`);
  }

  // "Tradeable" needs a number. One whole unit of the base asset in the pool is a low bar
  // deliberately - it is not "is this deep", it is "is there a market at all".
  const rawFloor = process.env.V2_DIVIDEND_MIN_BASE_WEI?.trim();
  const baseDecimals = t.baseDecimals ?? 18;
  const floor = rawFloor && /^[0-9]+$/.test(rawFloor) ? BigInt(rawFloor) : 10n ** BigInt(baseDecimals);

  const bad: string[] = [];
  const good: string[] = [];
  try {
    for (const q of assets) {
      const token = getAddress(q.address) as Address;
      const pair = (await client.readContract({ address: venue.factory, abi: V2_FACTORY_ABI, functionName: "getPair", args: [token, base], blockNumber: block })) as Address;
      if (pair === "0x0000000000000000000000000000000000000000") {
        bad.push(`${q.symbol} has no ${venue.name} pair against ${t.baseSymbol} at all`);
        continue;
      }
      const [token0, reserves] = await Promise.all([
        client.readContract({ address: pair, abi: V2_PAIR_ABI, functionName: "token0", blockNumber: block }) as Promise<Address>,
        client.readContract({ address: pair, abi: V2_PAIR_ABI, functionName: "getReserves", blockNumber: block }) as Promise<readonly [bigint, bigint, number]>,
      ]);
      const baseSide = token0.toLowerCase() === base.toLowerCase() ? reserves[0] : reserves[1];
      const tokenSide = token0.toLowerCase() === base.toLowerCase() ? reserves[1] : reserves[0];
      if (baseSide < floor || tokenSide === 0n) {
        bad.push(`${q.symbol}/${t.baseSymbol} holds only ${Number(formatUnits(baseSide, baseDecimals)).toFixed(6)} ${t.baseSymbol} - a dividend paid in ${q.symbol} could not be sold here`);
        continue;
      }
      // The pool having reserves is not the same fact as the router being willing to quote
      // against it, so ask for a real quote too.
      const out = (await client.readContract({ address: venue.router, abi: V2_ROUTER_ABI, functionName: "getAmountsOut", args: [10n ** BigInt(q.decimals), [token, base]], blockNumber: block })) as readonly bigint[];
      if (!out?.[1] || out[1] === 0n) {
        bad.push(`${venue.name} quotes zero ${t.baseSymbol} out for 1 ${q.symbol}`);
        continue;
      }
      good.push(`${q.symbol} (${Number(formatUnits(baseSide, baseDecimals)).toFixed(2)} ${t.baseSymbol} in the pool)`);
    }
  } catch (e: any) {
    return fail(id, label, `Could not check dividend tradeability: ${errText(e)}`, "Fix the RPC before trusting this check.");
  }

  if (bad.length) {
    return fail(
      id,
      label,
      bad.join("; ") + ".",
      `Either drop that asset from the v2 venue's quote set (V2_QUOTES_${k}, comma-separated, base asset included) or do not allow-list it on the launcher. Holders would see a claimable dividend balance they cannot realise.`,
    );
  }
  return pass(id, label, `${good.length} dividend asset(s) tradeable on ${venue.name}: ${good.join(", ")}.`);
}

/** Where the v2 deploy stands. A warn before the deploy, like the v3 one - but if the
 *  addresses ARE set they are proved, because a launcher wired to the wrong factory is the
 *  exact failure this whole section exists to catch. */
async function checkV2Deployment(client: PublicClient, t: Deployment, venue: V2Venue): Promise<Check> {
  const id = "v2-contracts";
  const label = "v2 venue deployed";
  const k = envKey(t.key);
  const envRaw = process.env[`V2_LAUNCHER_${k}`]?.trim() ?? "";
  const raw = envRaw || t.contracts.v2Launcher?.trim() || "";
  if (!raw) {
    return warn(id, label, `V2_LAUNCHER_${k} is unset - the v2 venue is not deployed on ${t.key} yet.`, `Expected before the deploy. Run contracts/script/DeployBSC.s.sol (BSC) or DeployV2.s.sol, then set V2_LAUNCHER_${k} to the V2Launcher address.`);
  }
  if (!isAddress(raw)) return fail(id, label, `V2_LAUNCHER_${k} is not a valid address: ${raw.slice(0, 24)}`, "Set a checksummed 0x address.");
  const launcher = getAddress(raw) as Address;
  try {
    const code = await client.getCode({ address: launcher });
    if (!code || code === "0x") throw new Error(`no code at ${launcher}`);
    const [boundFactory, lockerAddr, admin] = await Promise.all([
      client.readContract({ address: launcher, abi: V2_LAUNCHER_ABI, functionName: "factory" }) as Promise<Address>,
      client.readContract({ address: launcher, abi: V2_LAUNCHER_ABI, functionName: "locker" }) as Promise<Address>,
      client.readContract({ address: launcher, abi: V2_LAUNCHER_ABI, functionName: "admin" }) as Promise<Address>,
    ]);
    if (boundFactory.toLowerCase() !== venue.factory.toLowerCase()) {
      throw new Error(`the launcher is bound to factory ${boundFactory}, not ${venue.factory} - it would seed pools on a different venue`);
    }
    const [lockerLaunchpad, lockerOwner, minLock] = await Promise.all([
      client.readContract({ address: lockerAddr, abi: V2_LOCKER_ABI, functionName: "launchpad" }) as Promise<Address>,
      client.readContract({ address: lockerAddr, abi: V2_LOCKER_ABI, functionName: "owner" }) as Promise<Address>,
      client.readContract({ address: lockerAddr, abi: V2_LOCKER_ABI, functionName: "MIN_LOCK" }) as Promise<bigint>,
    ]);
    if (lockerLaunchpad.toLowerCase() !== launcher.toLowerCase()) throw new Error(`the locker at ${lockerAddr} is bound to a different launcher (${lockerLaunchpad})`);
    if (minLock !== 7_776_000n) throw new Error(`locker MIN_LOCK is ${minLock}s, not 90 days`);

    // IS THIS THE LAUNCHER THE APP WAS BUILT AGAINST? The app encodes `LaunchParams` from a
    // hand-written ABI, and a tuple is encoded POSITIONALLY - so a launcher deployed before
    // `burnBps`/`quoteSkimBps` were added does not reject the call, it reads the app's
    // `salt` as `burnBps` and mis-encodes the whole launch. These three constants are the
    // cheapest proof that the deployed bytecode carries those fields at all, and that the
    // caps the UI enforces are the caps the chain enforces.
    for (const [name, expected] of Object.entries(V2_EXPECTED_CAPS)) {
      let got: number;
      try {
        got = Number(await client.readContract({ address: launcher, abi: V2_LAUNCHER_ABI, functionName: name as "MAX_BURN_BPS" }));
      } catch (e: any) {
        const detail = errText(e, 120);
        throw new Error(
          `the launcher did not answer ${name}(): ${detail}. ` +
            `If the RPC is healthy, the deployment predates the burn / quote-skim levers and the app's launch call would mis-encode against it`,
        );
      }
      if (got !== expected) {
        throw new Error(`launcher ${name}() is ${got}, but this build enforces ${expected} - the UI would accept a value the chain rejects, or refuse one it would take`);
      }
    }

    const notes: string[] = [];
    // Admin still on the deployer, and the locker owner not a contract, are both real
    // findings - but they are handover state, not a broken deploy, so they read as one
    // warn rather than blocking a deploy that has not reached that step.
    const expectedOwner = configuredPlatformOwner(t) ?? PLATFORM_OWNER;
    if (admin.toLowerCase() !== expectedOwner.toLowerCase()) notes.push(`admin is ${admin}, not the configured platform owner (${expectedOwner})`);
    const ownerCode = await client.getCode({ address: lockerOwner });
    if (!ownerCode || ownerCode === "0x") notes.push(`the LP locker owner ${lockerOwner} is an EOA, not a multisig`);
    if (notes.length) {
      return warn(id, label, `Launcher ${launcher} is wired to ${venue.name} and its locker, but: ${notes.join("; ")}.`, "Finish the handover: launcher.transferAdmin(<multisig>). The locker owner is fixed at construction and can only be moved with the locker's own transferOwnership.");
    }
    return pass(id, label, `Launcher ${launcher} bound to ${venue.name}, locker ${lockerAddr} bound back to it, MIN_LOCK 90 days, admin is the platform owner.`);
  } catch (e: any) {
    return fail(id, label, errText(e, 260), "A launcher wired to the wrong factory or locker cannot be repaired - redeploy the venue and repoint the app.");
  }
}

/**
 * The dividend router, if one is configured.
 *
 * `V2DividendRouter` is the only thing that ever collects a launch's `quoteSkimBps`, and
 * that rate is IMMUTABLE on every token launched with it. So a router pointed at the wrong
 * launcher or the wrong periphery is not a degraded feature - it is a set of launches whose
 * advertised dividend can never be paid, and they cannot be fixed after the fact.
 *
 * Three facts, each proved rather than read:
 *   1. `launcher()` is the SAME launcher this chain's app will launch through. A router
 *      bound to a different one reverts `UnknownLaunch` on every token we make.
 *   2. `pricer()` is the chain's own v2 periphery (PancakeRouter on BSC) - the router asks
 *      IT for `getAmountOut`, so a mismatch quotes every trade at the wrong fee.
 *   3. `pricer.factory() == launcher.factory()`. The constructor enforces this, so a live
 *      contract cannot fail it - which is exactly why checking it here catches the case
 *      where `V2_DIVIDEND_ROUTER_*` points at something that is not our router at all.
 *
 * Unset is a PASS, not a warn: the skim is optional, the app gates the control on this
 * address (lib/chains.ts), and a chain shipping v2 without dividends is a complete product.
 */
async function checkV2DividendRouter(client: PublicClient, t: Deployment, venue: V2Venue): Promise<Check> {
  const id = "v2-dividend-router";
  const label = "v2 dividend router";
  const k = envKey(t.key);
  const raw = process.env[`V2_DIVIDEND_ROUTER_${k}`]?.trim() || t.contracts.v2DividendRouter?.trim() || "";
  if (!raw) {
    return pass(
      id,
      label,
      `V2_DIVIDEND_ROUTER_${k} is unset, so the buy-side quote skim is not offered on ${t.key} and no launch can configure one. The token-level tax is unaffected.`,
    );
  }
  if (!isAddress(raw)) return fail(id, label, `V2_DIVIDEND_ROUTER_${k} is not a valid address: ${raw.slice(0, 24)}`, "Set a checksummed 0x address, or unset it to turn the skim off.");
  const router = getAddress(raw) as Address;
  const launcherRaw = process.env[`V2_LAUNCHER_${k}`]?.trim() || t.contracts.v2Launcher?.trim() || "";
  if (!isAddress(launcherRaw)) {
    return fail(id, label, `A dividend router is configured but V2_LAUNCHER_${k} is not set to a valid address, so there is nothing to check it against.`, `Set V2_LAUNCHER_${k} first - the router is constructed against that launcher and is meaningless without it.`);
  }
  const launcher = getAddress(launcherRaw) as Address;
  try {
    const code = await client.getCode({ address: router });
    if (!code || code === "0x") throw new Error(`no code at ${router}`);
    const [boundLauncher, pricer] = await Promise.all([
      client.readContract({ address: router, abi: V2_DIVIDEND_ROUTER_ABI, functionName: "launcher" }) as Promise<Address>,
      client.readContract({ address: router, abi: V2_DIVIDEND_ROUTER_ABI, functionName: "pricer" }) as Promise<Address>,
    ]);
    if (boundLauncher.toLowerCase() !== launcher.toLowerCase()) {
      throw new Error(`the router is bound to launcher ${boundLauncher}, not ${launcher} - it would reject every token this chain launches`);
    }
    if (pricer.toLowerCase() !== venue.router.toLowerCase()) {
      throw new Error(`the router prices against ${pricer}, not this chain's ${venue.name} periphery ${venue.router}`);
    }
    const [pricerFactory, launcherFactory] = await Promise.all([
      client.readContract({ address: pricer, abi: V2_ROUTER_ABI, functionName: "factory" }) as Promise<Address>,
      client.readContract({ address: launcher, abi: V2_LAUNCHER_ABI, functionName: "factory" }) as Promise<Address>,
    ]);
    if (pricerFactory.toLowerCase() !== launcherFactory.toLowerCase()) {
      throw new Error(`the pricer belongs to factory ${pricerFactory} while the launcher seeds into ${launcherFactory}`);
    }
    return pass(id, label, `Router ${router} bound to launcher ${launcher}, pricing against ${venue.name} (${pricer}) on the same factory the launcher seeds into.`);
  } catch (e: any) {
    return fail(
      id,
      label,
      errText(e, 260),
      `A wrong dividend router cannot be repaired: its launcher and pricer are immutable, and every token launched while it was live carries an immutable skim rate that only it collects. Redeploy V2DividendRouter(launcher, ${venue.router}) and repoint V2_DIVIDEND_ROUTER_${k}, or unset the var to turn the skim off.`,
    );
  }
}

/** All of the v2 checks, or one FAIL explaining why none of them could run. */
async function checkV2(client: PublicClient, t: Deployment): Promise<Check[]> {
  const { venue, error } = v2VenueFor(t.key);
  if (!venue) {
    if (t.noV2 === true) {
      return [pass("v2-venue", "v2 venue", `${t.key} is explicitly configured without a compatible v2 DEX, so the V2 launch path stays disabled.`)];
    }
    const k = envKey(t.key);
    return [
      fail(
        "v2-venue",
        "v2 venue",
        `${error}. The v2 venue is where the sell tax actually binds - on v3 it lives in our router, so any Uniswap or aggregator sell pays zero.`,
        `Set V2_FACTORY_${k}, V2_ROUTER_${k} and V2_SWAP_FEE_BPS_${k} to the chain's real v2 venue (PancakeSwap v2 on BNB Chain, Uniswap v2 elsewhere), each verified on that chain's explorer.`,
      ),
    ];
  }
  let block: bigint;
  try {
    // One pinned block for every v2 read, so the fee solve cannot be defeated by a trade
    // landing between two calls. Two blocks back, because a public RPC behind a load
    // balancer can serve a node that has not seen the head yet.
    const head = await client.getBlockNumber();
    block = head > 2n ? head - 2n : head;
  } catch (e: any) {
    return [fail("v2-venue", "v2 venue", `Could not read the head block: ${errText(e)}`, "Fix the RPC before trusting any of the v2 checks.")];
  }
  // These checks are deliberately paced. Public mainnet RPCs commonly accept a
  // handful of requests per second; starting six multi-call probes together made
  // the final quote appear invalid when the provider was merely rate-limiting it.
  // A deployment gate should trade a few seconds of latency for deterministic truth.
  const venueCheck = await checkV2Venue(client, t, venue, block);
  await rpcPace();
  const fee = await checkV2Fee(client, t, venue, block);
  await rpcPace();
  const create = await checkV2PairCreation(client, t, venue, block);
  await rpcPace();
  const dividends = await checkV2Dividends(client, t, venue, block);
  await rpcPace();
  const deployed = await checkV2Deployment(client, t, venue);
  await rpcPace();
  const router = await checkV2DividendRouter(client, t, venue);
  return [venueCheck, fee, create, dividends, deployed, router];
}

// ---------------------------------------------------------------------------
// The Uniswap-v4 venue
// ---------------------------------------------------------------------------

const v4LauncherProbeAbi = [
  { type: "function", name: "poolManager", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "positionManager", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "hook", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "locker", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "admin", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "quoteAllowed", stateMutability: "view", inputs: [{ type: "address" }], outputs: [{ type: "bool" }] },
] as const;

const v4HookProbeAbi = [
  { type: "function", name: "launchpad", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  { type: "function", name: "flagsOk", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] },
] as const;

const v4LockerProbeAbi = [
  { type: "function", name: "launchpad", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
] as const;

/**
 * Re-prove the complete V4 trust graph on-chain. An address-shaped V4Launcher is not
 * enough: a launcher bound to a stale PoolManager, an unmined hook address, or somebody
 * else's locker is permanently unusable and cannot be repaired after a pool is created.
 *
 * This is read-only and runs for testnets too when /api/preflight is called directly.
 * Mainnet release approval remains a separate attestation because wiring correctness is
 * not an audit of TaxHook's payout logic.
 */
async function checkV4(client: PublicClient, t: Deployment): Promise<Check[]> {
  const label = "Uniswap v4 venue";
  const external = externalV4For(t.chainId);
  const rawLauncher = String(t.contracts.v4Launcher ?? "").trim();

  if (!rawLauncher) {
    return [
      pass(
        "v4-venue",
        label,
        external
          ? `Canonical PoolManager ${external.poolManager} is known; no 0xVault V4Launcher is configured, so V4 is unreachable.`
          : `No verified canonical Uniswap v4 deployment exists on ${t.key}; V4 is unreachable.`,
      ),
    ];
  }
  if (!isAddress(rawLauncher)) {
    return [fail("v4-venue", label, `Configured launcher is not a valid address: ${rawLauncher}`, "Remove the value or set the exact deployed V4Launcher address.")];
  }
  if (!external) {
    return [
      fail(
        "v4-venue",
        label,
        `${rawLauncher} is configured, but this chain has no canonical Uniswap v4 deployment in the reviewed registry.`,
        "Remove the launcher setting. Do not attach 0xVault to an unverified PoolManager fork.",
      ),
    ];
  }

  const launcher = getAddress(rawLauncher) as Address;
  const expectedPoolManager = getAddress(external.poolManager);
  const expectedPositionManager = getAddress(external.positionManager);
  const expectedStateView = getAddress(external.stateView) as Address;
  const expectedQuoter = getAddress(external.quoter) as Address;
  const fix = "Redeploy from contracts/script-v4/DeployV4.s.sol against the reviewed PoolManager and PositionManager, then update NEXT_PUBLIC_V4_<CHAIN>. Never reuse a launcher after either immutable differs.";

  try {
    const launcherCode = await client.getCode({ address: launcher });
    if (!launcherCode || launcherCode === "0x") throw new Error("launcher has no code");

    const [poolManager, positionManager, hook, locker, admin, baseAllowed] = await Promise.all([
      client.readContract({ address: launcher, abi: v4LauncherProbeAbi, functionName: "poolManager" }),
      client.readContract({ address: launcher, abi: v4LauncherProbeAbi, functionName: "positionManager" }),
      client.readContract({ address: launcher, abi: v4LauncherProbeAbi, functionName: "hook" }),
      client.readContract({ address: launcher, abi: v4LauncherProbeAbi, functionName: "locker" }),
      client.readContract({ address: launcher, abi: v4LauncherProbeAbi, functionName: "admin" }),
      client.readContract({ address: launcher, abi: v4LauncherProbeAbi, functionName: "quoteAllowed", args: [t.contracts.weth as Address] }),
    ]);

    const pm = getAddress(String(poolManager));
    const positions = getAddress(String(positionManager));
    const hookAddress = getAddress(String(hook)) as Address;
    const lockerAddress = getAddress(String(locker)) as Address;
    const adminAddress = getAddress(String(admin));
    if (pm !== expectedPoolManager) throw new Error(`poolManager() is ${pm}, expected ${expectedPoolManager}`);
    if (positions !== expectedPositionManager) throw new Error(`positionManager() is ${positions}, expected ${expectedPositionManager}`);
    if (hookAddress === getAddress("0x0000000000000000000000000000000000000000")) throw new Error("hook is not wired");
    if (lockerAddress === getAddress("0x0000000000000000000000000000000000000000")) throw new Error("locker is not wired");
    if (adminAddress === getAddress("0x0000000000000000000000000000000000000000")) throw new Error("admin is zero");
    if (!baseAllowed) throw new Error(`${t.baseSymbol} (${t.contracts.weth}) is not allow-listed as a quote`);

    const [pmCode, positionsCode, stateViewCode, quoterCode, hookCode, lockerCode, hookLaunchpad, lockerLaunchpad, flagsOk] = await Promise.all([
      client.getCode({ address: pm as Address }),
      client.getCode({ address: positions as Address }),
      client.getCode({ address: expectedStateView }),
      client.getCode({ address: expectedQuoter }),
      client.getCode({ address: hookAddress }),
      client.getCode({ address: lockerAddress }),
      client.readContract({ address: hookAddress, abi: v4HookProbeAbi, functionName: "launchpad" }),
      client.readContract({ address: lockerAddress, abi: v4LockerProbeAbi, functionName: "launchpad" }),
      client.readContract({ address: hookAddress, abi: v4HookProbeAbi, functionName: "flagsOk" }),
    ]);

    if (!pmCode || pmCode === "0x") throw new Error("canonical PoolManager has no code");
    if (!positionsCode || positionsCode === "0x") throw new Error("canonical PositionManager has no code");
    if (!stateViewCode || stateViewCode === "0x") throw new Error("canonical StateView has no code");
    if (!quoterCode || quoterCode === "0x") throw new Error("canonical Quoter has no code");
    if (!hookCode || hookCode === "0x") throw new Error("hook has no code");
    if (!lockerCode || lockerCode === "0x") throw new Error("locker has no code");
    if (getAddress(String(hookLaunchpad)) !== launcher) throw new Error(`hook.launchpad() is ${hookLaunchpad}, not ${launcher}`);
    if (getAddress(String(lockerLaunchpad)) !== launcher) throw new Error(`locker.launchpad() is ${lockerLaunchpad}, not ${launcher}`);
    if (!flagsOk) throw new Error("hook address does not encode the required 0xC4 permission flags");

    return [
      pass(
        "v4-venue",
        label,
        `${launcher} is wired to canonical PoolManager ${pm}, PositionManager ${positions}, StateView ${expectedStateView}, Quoter ${expectedQuoter}, hook ${hookAddress}, locker ${lockerAddress}; flags and ${t.baseSymbol} quote verified.`,
      ),
    ];
  } catch (e: any) {
    return [fail("v4-venue", label, `${launcher}: ${errText(e, 280)}`, fix)];
  }
}

/** Where the deploy stands. A warn, not a fail: before the deploy this is SUPPOSED to be
 *  empty, and it is what flips to pass once the runbook has been run. */
function checkDeployState(t: Deployment): Check {
  if (isDeployed(t)) {
    if (hasV3(t)) {
      return pass("contracts", "Launch venue deployed", `v3 launchpad ${t.contracts.launchpad}, locker ${t.contracts.locker}, router ${t.contracts.router}.`);
    }
    if (isAddress(String(t.contracts.v2Launcher ?? ""))) {
      return pass("contracts", "Launch venue deployed", `v2 launcher ${t.contracts.v2Launcher}${t.contracts.v2DividendRouter ? `, dividend router ${t.contracts.v2DividendRouter}` : ""}.`);
    }
    if (isAddress(String(t.contracts.v4Launcher ?? ""))) {
      return pass("contracts", "Launch venue deployed", `v4 launcher ${t.contracts.v4Launcher}.`);
    }
  }
  return warn("contracts", "Launch venue deployed", `Not deployed on ${t.key} yet - the chain is configured but carries no launch venue.`, "Expected before the deploy. Run the chain's reviewed deployment script, copy the generated JSON in, and re-run this check.");
}

/** MAINNET_AUDIT §1.1. NOT something we verified - an operator statement, on the record. */
function checkAttestations(chain: string, store: AttestStore): Check[] {
  // The v4 audit only gates a chain that will actually OFFER v4. A launch shipping v2 + v3
  // cannot reach the hook: with no launcher address the venue renders disabled and the client
  // throws before touching a wallet. Failing that chain on an audit it does not need would
  // train an operator to treat a red preflight as noise, which is how a real blocker gets
  // waved through. The check reappears the moment a v4 launcher is configured.
  // Read the field directly rather than casting a Deployment to a LaunchpadChain it is not:
  // a mainnet TARGET is config without the display metadata a live chain carries, and the
  // only thing that decides whether v4 is reachable is whether a launcher address exists.
  const target = resolveTarget(chain);
  const owner = target ? configuredPlatformOwner(target) : null;
  const v4Live = isAddress(String(target?.contracts?.v4Launcher ?? ""));

  return ATTESTATION_IDS.map((id) => {
    const rec = store[attestField(chain, id)];
    const meta = ATTESTATIONS[id];
    if (rec?.value) {
      if (!attestationMatchesOwner(rec.by, owner)) {
        return fail(id, meta.label, "Stored attestation is stale: its signer is not the currently configured platform owner.", "Confirm the intended per-chain owner, then have that owner re-attest using the next sequence. The prior record is retained; it no longer satisfies this release check.");
      }
      const when = new Date(rec.at).toISOString().slice(0, 10);
      return pass(id, meta.label, `Attested by the platform owner on ${when}${rec.note ? ` - "${rec.note}"` : ""}. Operator statement, not verified by this app.`);
    }
    if (id === "v4-audit" && !v4Live) {
      return pass(id, meta.label, "Not required: no v4 launcher is configured on this chain, so the hook is unreachable and the venue renders disabled. Attest before setting one.");
    }
    return fail(id, meta.label, `Not attested. ${meta.what}`, "The TaxHook is immutable per pool and routes fee value; a bug cannot be patched, only abandoned. Get the external review, then sign the attestation below.");
  });
}

// ---------------------------------------------------------------------------
// Runner
// ---------------------------------------------------------------------------

// The on-chain probes are the slow part (6-8 RPC round trips). Cache them briefly so an
// open ops page does not hammer the RPC, but keep it short: this is a gate, and a stale
// green is exactly the failure mode the module exists to prevent.
const chainProbes = swrCache<[Deployment], Check[]>(
  async (_key, t) => {
    const client = clientFor(t);
    try {
      await assertRpcChainIdentity(client, t.chainId);
    } catch (error) {
      // In particular, no multisig/core ownership probe may pass on another network.
      return [fail("rpc-chain", "RPC network", errText(error), "Correct this chain's SERVER_RPC_<CHAIN> configuration before checking deployment authority.")];
    }
    // Keep the major groups sequential as well. Each group may use a small,
    // bounded Promise.all internally, but the full gate must not stampede the
    // RPC with dozens of simultaneous calls (2026-10-27: all seven groups at once drew "rate limit
    // exceeded" on most checks - SERVER_RPC_ARC_MAINNET is Arc's PUBLIC per-IP-limited endpoint).
    return paceMs.run(250, async () => {
    const owner = await checkPlatformOwner(client, t);
    await rpcPace();
    const deployer = await checkDeployer(client, t);
    await rpcPace();
    const archive = await checkArchive(clientFor(t, true), t);
    await rpcPace();
    const core = await checkCoreAuthority(client, t);
    await rpcPace();
    const addrs = await checkChainAddresses(client, t);
    await rpcPace();
    const v2 = await checkV2(client, t);
    await rpcPace();
    const v4 = await checkV4(client, t);
    return [owner, deployer, archive, core, ...addrs, ...v2, ...v4];
    });
  },
  { fresh: 15_000, stale: 45_000 },
);

export async function runPreflight(chainKey: string): Promise<Preflight> {
  const upcoming = UPCOMING_MAINNETS.find((chain) => chain.key === chainKey);
  if (upcoming) return scheduledPreflight(upcoming);

  const t = resolveTarget(chainKey);
  if (!t) throw bad(`unknown chain: ${chainKey}`, 400);

  const [kv, chain, store] = await Promise.all([checkKv(), chainProbes(t.key, t), loadAttest()]);

  const checks: Check[] = [
    checkDeployState(t),
    kv,
    ...checkKycTreasury(),
    ...chain,
    ...checkAttestations(t.key, store),
  ];

  const nextSeq: Record<string, number> = {};
  for (const id of ATTESTATION_IDS) {
    const rec = store[attestField(t.key, id)];
    nextSeq[id] = rec ? rec.seq + 1 : 0;
  }

  const failed = checks.filter((c) => c.status === "fail").length;
  return {
    chain: t.key,
    label: chainMeta(t.key)?.label ?? t.key,
    chainId: t.chainId,
    ok: failed === 0,
    failed,
    warned: checks.filter((c) => c.status === "warn").length,
    checks,
    nextSeq,
    at: Date.now(),
  };
}
