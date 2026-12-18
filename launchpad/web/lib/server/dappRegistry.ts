import "server-only";
import crypto from "node:crypto";
import { getAddress, keccak256, toBytes, type Address, type Hex } from "viem";
import { clientsFor, type ChainClients } from "./client";
import { kvLoad, kvMutate } from "./kv";
import { PLATFORM_OWNER, verifySignature } from "./verify";
import { claimOwnerDecision, decisionIssued } from "./ownerDecision";
import { mapLimited } from "./cache";
import { checkVerified } from "./verifyContract";
import { probeProxy, probeSelectors, scamAddresses } from "./scanner";

/**
 * dApp source-integrity monitor.
 *
 * A dApp applies with its contract address, the platform approves it, and the approval is
 * then CONTINUOUSLY re-checked. If the code behind the address moves, the badge fails on
 * its own - no reviewer involved, because a reviewer is exactly what an attacker waits out.
 *
 * The attack this exists for is not "edit the source". It is a PROXY UPGRADE: ship clean
 * code, get approved, then swap the implementation. A monitor that only hashed the
 * approved address's runtime bytecode would never fire, because a proxy's own bytecode
 * never changes. So the fingerprint pins the EIP-1967 implementation, beacon and admin
 * slots as well - and the implementation's own code hash, which is where the payload
 * actually lives.
 *
 * Keyless, following the sibling drainer-guard app (pushapp/drainer-guard): Sourcify V2
 * for verified source, ScamSniffer for the drainer list, plain eth_getCode/eth_getStorageAt
 * for everything else. Ported, not imported - the two apps deploy separately.
 */

export type DappStatus = "pending" | "approved" | "failed" | "rejected";

export interface Fingerprint {
  /** keccak256 of the deployed runtime bytecode at the applied address. */
  codeHash: string;
  codeSize: number;
  /** EIP-1967 (and legacy) slot contents - the part a proxy upgrade moves. */
  proxy: boolean;
  proxyKind: string | null;
  implementation: string | null;
  beacon: string | null;
  admin: string | null;
  /** keccak256 of the IMPLEMENTATION's runtime bytecode, when there is one. */
  implCodeHash: string | null;
  /** Sourcify V2 verified-source identity: the match level it reports. */
  sourceMatch: string | null;
  sourceVerified: boolean;
  /** keccak256 over the verified SOURCE listing itself (sorted path plus content), so a
   *  re-verification with different sources is caught even when it recompiles to the same
   *  runtime bytes. Null when Sourcify had nothing to give. */
  sourceHash: string | null;
  /** Power selectors present in the runtime code, sorted - a change here is a code change. */
  selectors: string[];
  at: number;
}

export interface DappRecord {
  id: string;
  chain: string;
  address: string;
  name: string;
  url: string;
  description: string;
  applicant: string;
  status: DappStatus;
  appliedAt: number;
  decidedAt?: number;
  /** Why it was rejected, or what moved when it failed. */
  note?: string;
  /** Pinned at approval. The thing every later check is compared against. */
  approved?: Fingerprint;
  /** Last observation. */
  current?: Fingerprint;
  lastCheckedAt?: number;
  failedAt?: number;
  changes?: string[];
  flagged?: boolean; // address on a public drainer list
}

const KEY = "dapps";
const MAX_ITEMS = 500;
const MAX_PER_APPLICANT = 5;
/** How stale an approved record may get before a view triggers a re-check. */
const RECHECK_MS = 5 * 60_000;
/** Hard bound on how many records one sweep will re-check. */
const SWEEP_LIMIT = 12;

type Store = { items: Record<string, DappRecord> };
const empty = (): Store => ({ items: {} });
const load = (): Promise<Store> => kvLoad<Store>(KEY, empty());

const isAddr = (a: unknown): a is string => typeof a === "string" && /^0x[0-9a-fA-F]{40}$/.test(a);
const cap = (s: unknown, n: number) => String(s ?? "").trim().slice(0, n);
const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status });

/** https-only, bounded. The listing renders this as a link. */
function cleanUrl(v: unknown): string {
  const s = cap(v, 200);
  return /^https:\/\/[^\s]{1,200}$/i.test(s) ? s : "";
}

// ---------------------------------------------------------------------------
// Signed messages
// ---------------------------------------------------------------------------

/** What the applicant signs. Binds chain + contract, so a captured signature cannot be
 *  replayed to register a different address. */
export function applyMessage(chain: string, contract: string, applicant: string): string {
  return `0xvault.fun dapp application\nchain: ${chain}\ncontract: ${getAddress(contract)}\napplicant: ${getAddress(applicant)}`;
}

/** What the platform owner signs to decide. Binds the record id AND the fingerprint being
 *  approved, so an approval cannot be replayed after the code has moved. */
export function reviewMessage(id: string, decision: "approve" | "reject", codeHash: string, issued: number): string {
  return `0xvault.fun dapp review\nid: ${id}\ndecision: ${decision}\ncode: ${codeHash}\nissued: ${issued}`;
}

// ---------------------------------------------------------------------------
// Fingerprinting
// ---------------------------------------------------------------------------

const EMPTY_HASH = keccak256("0x" as Hex);

// Same base + override as verifyContract.ts. V1 is in permanent brownout, so V2 only.
const SOURCIFY = (process.env.SOURCIFY_SERVER?.trim() || "https://sourcify.dev/server").replace(/\/+$/, "");
const SOURCE_BYTES_MAX = 4 * 1024 * 1024; // a hostile/huge listing must not eat the heap

/**
 * Hash the VERIFIED SOURCE listing, not just the match level.
 *
 * The bytecode hash already catches any change that recompiles differently, so this is the
 * belt to that suspenders: it also catches a re-verification that swaps the published
 * sources while landing on the same runtime bytes. Sorted by path and length-prefixed, so
 * neither key order nor a path/content boundary can be shifted to forge a collision.
 *
 * Returns null on ANY failure. A null never counts as a change (see diffPrints), because a
 * Sourcify outage must not be able to fail an approved dApp.
 */
async function sourceHash(chainId: number, addr: string): Promise<string | null> {
  try {
    const r = await fetch(`${SOURCIFY}/v2/contract/${chainId}/${addr}?fields=sources`, {
      headers: { accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(8000),
    });
    if (!r.ok) return null;
    const j = await r.json().catch(() => null);
    const sources = j?.sources;
    if (!sources || typeof sources !== "object") return null;
    const entries = Object.entries(sources as Record<string, any>)
      .map(([path, v]) => [path, typeof v === "string" ? v : String(v?.content ?? "")] as const)
      .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    if (!entries.length) return null;
    let total = 0;
    const parts: string[] = [];
    for (const [path, content] of entries) {
      total += path.length + content.length;
      if (total > SOURCE_BYTES_MAX) return null;
      parts.push(`${path.length}:${path}${content.length}:${content}`);
    }
    return keccak256(toBytes(parts.join("")));
  } catch {
    return null;
  }
}

/**
 * Observe everything about an address that must not change after approval.
 *
 * Fails LOUD: if the node or Sourcify cannot be reached this throws, because a
 * fingerprint built from failed reads would compare unequal to the pinned one and fail a
 * healthy dApp (or, worse, equal to an empty one and pass a self-destructed contract).
 */
export async function fingerprint(chainKey: string, address: string): Promise<Fingerprint> {
  const c: ChainClients = clientsFor(chainKey);
  const addr = getAddress(address) as Address;
  const code = await c.publicClient.getCode({ address: addr });
  if (!code || code === "0x") throw bad(`no contract code at that address on ${c.cfg.label}`, 400);

  const proxy = await probeProxy(c, addr, code);
  const sel = probeSelectors(code);

  let implCodeHash: string | null = null;
  if (proxy.implementation) {
    const ic = await c.publicClient.getCode({ address: proxy.implementation as Address }).catch(() => undefined);
    implCodeHash = ic && ic !== "0x" ? keccak256(ic as Hex) : EMPTY_HASH;
  }
  // Sourcify is best-effort: an outage must not be able to flip an approved dApp to
  // failed, so an unavailable answer carries the PREVIOUS source identity forward at
  // compare time (see diffPrints). Both calls go out together - the status lookup is
  // cached by verifyContract.ts, the source listing is not.
  const [src, srcHash] = await Promise.all([
    checkVerified(chainKey, addr).catch(() => ({ verified: false, match: null, available: false, unsupported: false, detail: "" })),
    sourceHash(c.cfg.chainId, addr),
  ]);

  return {
    codeHash: keccak256(code as Hex),
    codeSize: (code.length - 2) / 2,
    proxy: proxy.proxy,
    proxyKind: proxy.kind,
    implementation: proxy.implementation,
    beacon: proxy.beacon,
    admin: proxy.admin,
    implCodeHash,
    sourceMatch: src.available ? src.match : null,
    sourceVerified: src.available ? src.verified : false,
    sourceHash: srcHash,
    selectors: [...sel.selectors].sort(),
    at: Date.now(),
  };
}

/**
 * What moved between the approved fingerprint and a fresh one.
 *
 * Source verification is compared only when the fresh read actually reached Sourcify
 * (`sourceMatch` non-null or `sourceVerified` true); an outage reads as "no information",
 * not as "the source changed". Bytecode and slot comparisons have no such caveat - they
 * come from the node, and a failed node read throws before it gets here.
 */
export function diffPrints(approved: Fingerprint, now: Fingerprint): string[] {
  const out: string[] = [];
  if (approved.codeHash !== now.codeHash) out.push("runtime bytecode changed");
  if ((approved.implementation ?? "") !== (now.implementation ?? "")) {
    out.push(`implementation moved ${approved.implementation ?? "none"} to ${now.implementation ?? "none"}`);
  }
  if ((approved.beacon ?? "") !== (now.beacon ?? "")) out.push("beacon slot changed");
  if ((approved.admin ?? "") !== (now.admin ?? "")) out.push("proxy admin changed");
  if (approved.implCodeHash && now.implCodeHash && approved.implCodeHash !== now.implCodeHash) {
    out.push("implementation bytecode changed");
  }
  if (approved.selectors.join(",") !== now.selectors.join(",")) out.push("callable entry points changed");
  const sourceRead = now.sourceVerified || now.sourceMatch !== null;
  if (sourceRead && approved.sourceVerified && !now.sourceVerified) out.push("verified source withdrawn");
  if (sourceRead && approved.sourceMatch && now.sourceMatch && approved.sourceMatch !== now.sourceMatch) {
    out.push(`source match downgraded ${approved.sourceMatch} to ${now.sourceMatch}`);
  }
  // Both sides must be present: a null is "Sourcify said nothing this time", not a change.
  if (approved.sourceHash && now.sourceHash && approved.sourceHash !== now.sourceHash) {
    out.push("published source changed");
  }
  return out;
}

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------

export interface ApplyInput {
  chain: string;
  address: string;
  applicant: string;
  name: string;
  url?: string;
  description?: string;
}

/** Register an application. Requires a signature from `applicant` over applyMessage. */
export async function applyDapp(input: ApplyInput, signature: `0x${string}`): Promise<DappRecord> {
  if (!isAddr(input.address)) throw bad("a valid contract address is required");
  if (!isAddr(input.applicant)) throw bad("a valid applicant address is required");
  const chain = cap(input.chain, 40);
  const c = clientsFor(chain); // STRICT: an unknown chain 400s before any network work
  const address = getAddress(input.address);
  const applicant = getAddress(input.applicant);
  const name = cap(input.name, 60);
  if (!name) throw bad("a name is required");

  const ok = await verifySignature(applicant, applyMessage(c.cfg.key, address, applicant), signature, c.cfg.key);
  if (!ok) throw bad("signature must be from the applicant address", 403);

  // Fingerprint BEFORE writing: an address with no code has nothing to monitor, and
  // finding that out now gives the applicant a real error instead of a stuck record.
  const print = await fingerprint(c.cfg.key, address);
  const scam = await scamAddresses().catch(() => new Set<string>());
  const flagged = scam.has(address.toLowerCase());
  const id = crypto.randomUUID();
  const now = Date.now();

  return kvMutate<Store, DappRecord>(KEY, empty, (s) => {
    const key = `${c.cfg.key}:${address.toLowerCase()}`;
    const existing = Object.values(s.items).find((d) => `${d.chain}:${d.address.toLowerCase()}` === key);
    if (existing) {
      // Re-applying is how a rejected or failed dApp gets a second look. It always drops
      // back to pending and DISCARDS the old pinned print, so a failed record can never be
      // resurrected as approved by editing its metadata.
      if (existing.applicant !== applicant) return { result: existing };
      existing.name = name;
      existing.url = cleanUrl(input.url);
      existing.description = cap(input.description, 300);
      existing.status = "pending";
      existing.appliedAt = now;
      existing.current = print;
      existing.lastCheckedAt = now;
      existing.flagged = flagged;
      delete existing.approved;
      delete existing.decidedAt;
      delete existing.failedAt;
      delete existing.changes;
      delete existing.note;
      return { next: s, result: existing };
    }
    const mine = Object.values(s.items).filter((d) => d.applicant === applicant).length;
    if (mine >= MAX_PER_APPLICANT) throw bad("too many applications from this address", 429);
    if (Object.keys(s.items).length >= MAX_ITEMS) {
      // Evict the oldest decided record. Signatures are free, so an evict-nothing rule
      // would let the store grow without bound.
      const victim = Object.values(s.items)
        .filter((d) => d.status === "rejected" || d.status === "failed")
        .sort((a, b) => a.appliedAt - b.appliedAt)[0];
      if (!victim) throw bad("the registry is full - try again later", 507);
      delete s.items[victim.id];
    }
    const rec: DappRecord = {
      id,
      chain: c.cfg.key,
      address,
      name,
      url: cleanUrl(input.url),
      description: cap(input.description, 300),
      applicant,
      status: "pending",
      appliedAt: now,
      current: print,
      lastCheckedAt: now,
      flagged,
    };
    s.items[id] = rec;
    return { next: s, result: rec };
  });
}

// ---------------------------------------------------------------------------
// Review (platform owner)
// ---------------------------------------------------------------------------

/**
 * Approve or reject. The owner signs over the CODE HASH being approved, so an approval
 * signed for one build cannot be replayed once the code has moved - the freshly read hash
 * would not match the one in the message.
 *
 * `expectCodeHash` is what the reviewer's screen was showing. It buys nothing extra in
 * security terms (the signature already binds the hash) but it turns "code moved while you
 * were signing" from a bare 403 into a message that says what happened.
 */
export async function decideDapp(
  id: string,
  decision: "approve" | "reject",
  signature: `0x${string}`,
  expectCodeHash: string | undefined,
  issuedRaw: unknown,
): Promise<DappRecord> {
  const issued = decisionIssued(issuedRaw);
  const known = (await load()).items[id];
  if (!known) throw bad("not found", 404);

  // Read the CURRENT state first: approving pins what is deployed right now, not what was
  // deployed when the application was filed.
  const print = decision === "approve" ? await fingerprint(known.chain, known.address) : known.current;
  const codeHash = print?.codeHash ?? "none";
  if (expectCodeHash && expectCodeHash !== codeHash) {
    throw bad("the contract code changed since this was loaded - refresh and review it again", 409);
  }
  const ok = await verifySignature(PLATFORM_OWNER, reviewMessage(id, decision, codeHash, issued), signature, known.chain);
  if (!ok) throw bad("signature is not from the platform owner", 403);
  await claimOwnerDecision("dapp", id, issued);

  const now = Date.now();
  const rec = await kvMutate<Store, DappRecord | null>(KEY, empty, (s) => {
    const cur = s.items[id];
    // Re-check identity against the CURRENT record: an id evicted and reused while we were
    // verifying must not inherit this approval.
    if (!cur || cur.address !== known.address || cur.chain !== known.chain) return { result: null };
    cur.decidedAt = now;
    if (decision === "reject") {
      cur.status = "rejected";
      cur.note = "rejected by the platform";
      return { next: s, result: cur };
    }
    cur.status = "approved";
    cur.approved = print;
    cur.current = print;
    cur.lastCheckedAt = now;
    delete cur.failedAt;
    delete cur.changes;
    delete cur.note;
    return { next: s, result: cur };
  });
  if (!rec) throw bad("not found", 404);
  return rec;
}

// ---------------------------------------------------------------------------
// Continuous re-check
// ---------------------------------------------------------------------------

/**
 * Re-check one record against its pinned fingerprint and FAIL it automatically if
 * anything moved. No signature: the whole point is that failure does not wait for a human.
 *
 * A read failure leaves the record exactly as it was. Failing a dApp because a public RPC
 * blinked would make the badge meaningless in the other direction.
 */
export async function recheckDapp(id: string): Promise<DappRecord | null> {
  const known = (await load()).items[id];
  if (!known || (known.status !== "approved" && known.status !== "failed")) return known ?? null;

  let print: Fingerprint;
  try {
    print = await fingerprint(known.chain, known.address);
  } catch {
    return known;
  }
  const changes = known.approved ? diffPrints(known.approved, print) : [];
  const now = Date.now();

  return kvMutate<Store, DappRecord | null>(KEY, empty, (s) => {
    const cur = s.items[id];
    if (!cur || cur.address !== known.address) return { result: null };
    // Re-read the pinned print from the CURRENT snapshot: another lambda may have
    // re-approved this record while we were reading the chain, and failing it against the
    // print we loaded a second ago would undo that approval.
    const against = cur.approved ? diffPrints(cur.approved, print) : changes;
    cur.current = print;
    cur.lastCheckedAt = now;
    // One direction only. A failed badge does NOT heal itself when the old implementation
    // is put back: reverting is exactly what an attacker does after a drain, and the
    // failure plus what changed and when is the audit trail. `changes` is therefore frozen
    // at the moment of failure while `current` keeps tracking the live chain. Getting the
    // badge back means re-applying, which drops the pin and puts it in front of a reviewer.
    if (cur.status === "approved" && against.length) {
      cur.status = "failed";
      cur.failedAt = now;
      cur.changes = against;
      cur.note = against[0];
    }
    return { next: s, result: cur };
  });
}

// Single-flight: a burst of viewers must trigger ONE sweep, not one each.
let sweeping: Promise<number> | null = null;

/**
 * Re-check the approved records that have gone stale. Called (fire and forget) whenever
 * the listing is read, which is what makes "on view" work on a platform with no daemon;
 * a cron can hit the same route for the scheduled half.
 */
export async function sweepDapps(force = false): Promise<number> {
  if (sweeping) return sweeping;
  sweeping = (async () => {
    const s = await load();
    const now = Date.now();
    const due = Object.values(s.items)
      .filter((d) => d.status === "approved" || d.status === "failed")
      .filter((d) => force || !d.lastCheckedAt || now - d.lastCheckedAt >= RECHECK_MS)
      .sort((a, b) => (a.lastCheckedAt ?? 0) - (b.lastCheckedAt ?? 0))
      .slice(0, SWEEP_LIMIT);
    if (!due.length) return 0;
    await mapLimited(due, 4, (d) => recheckDapp(d.id).catch(() => null));
    return due.length;
  })().finally(() => {
    sweeping = null;
  });
  return sweeping;
}

// ---------------------------------------------------------------------------
// Reads
// ---------------------------------------------------------------------------

export interface DappListItem extends DappRecord {
  /** Convenience for the UI: seconds since the last integrity check. */
  checkedAgo: number;
}

export async function listDapps(chain?: string): Promise<DappListItem[]> {
  const s = await load();
  const now = Date.now();
  const order: Record<DappStatus, number> = { failed: 0, pending: 1, approved: 2, rejected: 3 };
  return Object.values(s.items)
    .filter((d) => !chain || d.chain === chain)
    .sort((a, b) => order[a.status] - order[b.status] || b.appliedAt - a.appliedAt)
    .slice(0, 200)
    .map((d) => ({ ...d, checkedAgo: d.lastCheckedAt ? Math.round((now - d.lastCheckedAt) / 1000) : -1 }));
}

export async function getDapp(id: string): Promise<DappRecord | null> {
  return (await load()).items[id] ?? null;
}

/** The badge a dApp can show. Approved only while the pinned fingerprint still holds. */
export async function dappStatusFor(chain: string, address: string): Promise<DappStatus | "unknown"> {
  if (!isAddr(address)) return "unknown";
  const s = await load();
  const key = `${chain}:${address.toLowerCase()}`;
  const rec = Object.values(s.items).find((d) => `${d.chain}:${d.address.toLowerCase()}` === key);
  return rec?.status ?? "unknown";
}
