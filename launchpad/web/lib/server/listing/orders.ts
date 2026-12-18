import "server-only";
import crypto from "node:crypto";
import { decodeEventLog, getAddress, parseAbiItem } from "viem";
import { CHAINS, isDeployed, quotesFor } from "../../chains";
import { clientsFor } from "../client";
import { kvClaim, kvClaimOwner, kvMutate, kvRead, kvUnclaim } from "../kv";
import { PLATFORM_OWNER, verifySignature } from "../verify";
import { feeConfig } from "../starknet/fees";
import { selector, snRpc } from "../starknet/rpc";
import { USDC as SN_USDC } from "../../starknet/constants";
import { OTC_FEE_WALLET_EVM } from "../../otc/config";
import { canon, checkPayment, type PaymentCheck, type ReadTransfer } from "../../kycApply";
import {
  addonPriceUsd, addonMarginUsd, applicationsUsd, canSetSiteState, confirmMessage, opFeeUsd, orderTotalUsd, ownerListFresh, ownerListMessage, ownerSiteMessage,
  referralShareUsd, refundDueUsd, TERMINAL_STATES, type AddonQuote, type OrderStatus, type SiteState,
} from "../../listing/order";
import { ADDONS, SITES, siteById, type SiteId } from "../../listing/sites";
import { parseAffiliates, buildAll, cleanDetails, merge, packageCanonical, type CreatorDetails, type ListingData, type SitePackage } from "../../listing/package";
import { gather, type Family } from "./gather";
import { TRACKERS } from "./track";
import { record as recordReferral } from "../referrals";
import { draftTexts, strayLinks } from "./agent";

/** UniPad's affiliate / referral links per site: LISTING_AFFILIATES='{"ave":"https://…"}'. */
const affiliates = () => parseAffiliates(process.env.LISTING_AFFILIATES);

/**
 * "Get listed" orders (the pure rules: lib/listing/{order,package,sites}.ts).
 *
 * Built on the per-token KYC application (lib/server/kycApplications.ts): the same receipt-first
 * payment check (lib/kycApply.ts checkPayment: sender = the token's creator, recipient = the
 * platform fee wallet, USDC, within 3% of the total, at most 72 h old) and the same one-tx-one-
 * order claim. The creator reviews the complete package BEFORE paying, and the payment carries
 * that package's digest: paying IS the confirmation, from the creator's own wallet, of exactly
 * what was shown. Nothing is submitted for an order whose digest does not match.
 *
 * The queue (tick) then works each site: it records the package, hands the creator the steps
 * where the site only takes the team's own submission, and re-reads the sites with a public
 * API until each one lists the token or 30 days pass. Paid add-ons are bought by the operator,
 * by hand, only for an order that paid for them; the operator records each one with its receipt.
 */

export interface SiteRecord {
  state: SiteState;
  note?: string;
  url?: string;
  /** Receipt / reference of a paid add-on purchase or a submission (operator-entered). */
  ref?: string;
  at: number;
  checkedAt?: number;
}

export interface ListingOrder {
  id: string;
  chain: string;
  family: Family;
  token: string;
  tokenName: string;
  tokenSymbol: string;
  creator: string;
  details: CreatorDetails;
  /** The sha256 of packageCanonical() the creator paid for. */
  digest: string;
  addons: (AddonQuote & { purchased: boolean; ref?: string })[];
  payment: { txHash: string; amount: number; usd: number; recipient: string };
  /** The applications' fees (opFeeUsd per picked site). */
  baseUsd: number;
  /** The sites the creator paid an application for. */
  picked: SiteId[];
  status: OrderStatus;
  sites: Partial<Record<SiteId, SiteRecord>>;
  events: { at: number; text: string }[];
  createdAt: number;
  deliveredAt?: number;
  refund?: { usd: number; reasons: string[]; txHash?: string; at: number };
}

type Store = { orders: Record<string, ListingOrder>; byToken: Record<string, string[]> };
const KEY = "listing:orders:v1";
const empty = (): Store => ({ orders: {}, byToken: {} });
const seenKey = (h: string) => `listing:seen:${h.toLowerCase()}`;
const tokenKey = (chain: string, token: string) => `${chain}:${canon(token)}`;
const bad = (message: string, status = 400) => Object.assign(new Error(message), { status, expose: true });
const now = () => Math.floor(Date.now() / 1000);
/** Stop re-reading a site after this long: whatever it has not done by then, it decided. */
const TRACK_FOR_SEC = 30 * 24 * 3600;

export const opFee = () => opFeeUsd(process.env.LISTING_OP_FEE_USD);

// ─── where a token pays ─────────────────────────────────────────────────────────────────────

export function familyOf(chain: string): Family | null {
  if (chain === "starknet") return "starknet";
  const c = CHAINS.find((x) => x.key === chain);
  return c && c.kind !== "move" && isDeployed(c) ? "evm" : null;
}

/** The platform fee wallet. EVM: LISTING_FEE_RECIPIENT_EVM, else the UniPad fee wallet. */
export function recipientFor(family: Family): string {
  if (family === "starknet") return feeConfig().starknet || "";
  const raw = (process.env.LISTING_FEE_RECIPIENT_EVM || OTC_FEE_WALLET_EVM).trim();
  return /^0x[0-9a-fA-F]{40}$/.test(raw) && !/^0x0{40}$/i.test(raw) ? getAddress(raw) : "";
}

/** USDC on the token's chain: the only payment asset (no price oracle in the loop). */
function usdcOn(chain: string, family: Family): { token: string; decimals: number } | null {
  if (family === "starknet") return { token: SN_USDC.address, decimals: 6 };
  const c = CHAINS.find((x) => x.key === chain);
  const u = c ? quotesFor(c).find((q) => q.symbol.toUpperCase() === "USDC") : undefined;
  return u ? { token: u.address, decimals: u.decimals } : null;
}

// ─── the free draft: data + packages, before any payment ────────────────────────────────────

function digestOf(pkgs: SitePackage[]): string {
  return "0x" + crypto.createHash("sha256").update(packageCanonical(pkgs)).digest("hex");
}

function addonQuotes(ids: unknown, chain: string, mainnet: boolean): AddonQuote[] {
  const want = Array.isArray(ids) ? ids.map(String) : [];
  const out: AddonQuote[] = [];
  const groups = new Set<string>();
  for (const id of new Set(want)) {
    const a = ADDONS.find((x) => x.id === id);
    if (!a) throw bad(`Unknown add-on: ${id}`);
    if (a.group) {
      if (groups.has(a.group)) throw bad(`Pick one ${a.label.replace(/\s*\S+$/, "")} tier.`);
      groups.add(a.group);
    }
    const s = siteById(a.site);
    if (!mainnet || (s.chains !== "all" && !s.chains.includes(chainFamilyKey(chain)))) throw bad(`${a.label} is not available for this network.`);
    out.push({ id: a.id, site: a.site, label: a.label, costUsd: a.costUsd, marginUsd: addonMarginUsd(a.costUsd, opFee()), priceUsd: addonPriceUsd(a.costUsd, opFee()) });
  }
  return out;
}

/** Our chain key -> the catalog's chain id (sites.ts speaks "arc", "robinhood", "base", ...). */
export function chainFamilyKey(chain: string): string {
  if (chain === "starknet") return "starknet";
  return chain.replace(/-(mainnet|one)$/, "");
}

export interface Draft {
  chain: string;
  family: Family;
  data: ListingData;
  packages: SitePackage[];
  digest: string;
  baseUsd: number;
  opFeeUsd: number;
  /** Sites that take an application (paid per operation), and the ones picked. */
  applicable: SiteId[];
  picked: SiteId[];
  /** Already ordered for this token (open, not rejected): not offered again. */
  applied: SiteId[];
  appliedAddons: string[];
  /** The chain's data before the creator's details, and the affiliate links: the panel rebuilds
   *  every package locally from these, so picking is instant. */
  base: ListingData;
  affiliates: Record<string, string>;
  addons: AddonQuote[];
  totalUsd: number;
  pay: { to: string; asset: string; decimals: number; amount: string } | null;
  orders: PublicOrder[];
}

/** A site the creator can pay to apply to: covers the network and is not an automatic listing. */
const applicableOf = (pkgs: SitePackage[]) => pkgs.filter((p) => p.supported && siteById(p.site).method !== "auto").map((p) => p.site);

export async function draft(input: { chain: unknown; token: unknown; details?: unknown; addons?: unknown; sites?: unknown }): Promise<Draft> {
  const chain = String(input.chain ?? "");
  const family = familyOf(chain);
  if (!family) throw bad("Listing orders are open for EVM networks and Starknet launches.");
  let details: CreatorDetails;
  try {
    details = cleanDetails(input.details ?? {});
  } catch (e) {
    throw bad((e as Error).message);
  }
  const base = await gather(family, chain, String(input.token ?? ""));
  const data = merge({ ...base, chain: chainFamilyKey(chain) }, details);
  // Application texts may only link to the token's own pages and socials.
  for (const [id, t] of Object.entries(details.texts ?? {})) {
    const stray = strayLinks(t!, data);
    if (stray.length) throw bad(`The ${SITES.find((x) => x.id === id)?.name ?? id} text links outside your token's own links: ${stray[0]}`);
  }
  const aff = affiliates();
  const packages = buildAll(data, undefined, aff);
  const addons = addonQuotes(input.addons, chain, data.mainnet);
  const orders = await ordersFor(chain, data.address);
  // Never twice: a site with a live application, or paid token info already ordered, is locked.
  const live = orders.filter((o) => o.status !== "refunded");
  const applied = [...new Set(live.flatMap((o) => (o.picked ?? []).filter((id) => {
    const st = o.sites[id]?.state;
    return st !== "rejected" && st !== "failed_ours" && st !== "not_eligible";
  })))];
  const appliedAddons = [...new Set(live.flatMap((o) => o.addons.filter((a) => ADDONS.find((x) => x.id === a.id)?.kind === "info").map((a) => a.id)))];
  const applicable = applicableOf(packages).filter((id) => !applied.includes(id));
  const picked = [...new Set((Array.isArray(input.sites) ? input.sites : []).map(String))] as SiteId[];
  for (const id of picked) {
    if (applied.includes(id)) throw bad(`${siteById(id).name} already has an application for this token.`, 409);
    if (!applicable.includes(id)) throw bad(`${SITES.find((x) => x.id === id)?.name ?? id} cannot be applied to for this token.`);
  }
  for (const a of addons) if (appliedAddons.includes(a.id)) throw bad(`${a.label} is already ordered for this token.`, 409);
  const fee = opFee();
  const baseUsd = applicationsUsd(picked.length, fee);
  const totalUsd = orderTotalUsd(baseUsd, addons);
  // The digest covers exactly what is paid for: the picked applications and the add-ons' sites.
  const paidFor = new Set<SiteId>([...picked, ...addons.map((a) => a.site)]);
  const usdc = usdcOn(chain, family);
  const to = recipientFor(family);
  return {
    chain, family, data: { ...data, chain }, packages, digest: digestOf(packages.filter((p) => paidFor.has(p.site))), baseUsd, opFeeUsd: fee, applicable, picked,
    applied, appliedAddons, base: { ...base, chain: chainFamilyKey(chain) }, affiliates: aff as Record<string, string>, addons, totalUsd,
    pay: usdc && to ? { to, asset: usdc.token, decimals: usdc.decimals, amount: totalUsd.toFixed(2) } : null,
    orders,
  };
}

/** The agent's texts for the picked sites (free to ask; the creator edits them before paying). */
export async function agentTexts(input: { chain: unknown; token: unknown; details?: unknown; sites?: unknown }): Promise<{ texts: Record<string, string>; ai: boolean }> {
  const chain = String(input.chain ?? "");
  const family = familyOf(chain);
  if (!family) throw bad("Listing orders are open for EVM networks and Starknet launches.");
  let details: CreatorDetails;
  try { details = cleanDetails(input.details ?? {}); } catch (e) { throw bad((e as Error).message); }
  const base = await gather(family, chain, String(input.token ?? ""));
  const data = merge({ ...base, chain: chainFamilyKey(chain) }, { ...details, texts: undefined });
  const ids = [...new Set((Array.isArray(input.sites) ? input.sites : []).map(String))].filter((id) => SITES.some((s) => s.id === id)).slice(0, 40) as SiteId[];
  const r = await draftTexts(data, ids);
  return { texts: r.texts as Record<string, string>, ai: r.ai };
}

// ─── reading a payment (same receipt readers as the KYC application) ──────────────────────

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

async function readEvmPayment(chain: string, txHash: string): Promise<PaymentCheck> {
  const c = clientsFor(chain);
  const hash = txHash as `0x${string}`;
  const rc = await c.publicClient.getTransactionReceipt({ hash }).catch(() => null);
  if (!rc) throw bad("Transaction not found on this network (yet). Wait for it to confirm and retry.", 404);
  const block = await c.publicClient.getBlock({ blockNumber: rc.blockNumber });
  const transfers: ReadTransfer[] = [];
  for (const log of rc.logs) {
    try {
      const ev = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
      const x = ev.args as { from: string; to: string; value: bigint };
      transfers.push({ token: log.address, from: x.from, to: x.to, value: x.value });
    } catch { /* not a Transfer */ }
  }
  return { sender: rc.from, succeeded: rc.status === "success", time: Number(block.timestamp), transfers };
}

const SN_TRANSFER = BigInt(selector("Transfer"));
async function readStarknetPayment(txHash: string): Promise<PaymentCheck> {
  type Rc = { execution_status?: string; block_number?: number; events?: { from_address: string; keys: string[]; data: string[] }[] };
  const [rc, tx] = await Promise.all([
    snRpc<Rc>("starknet_getTransactionReceipt", { transaction_hash: txHash }).catch(() => null),
    snRpc<{ sender_address?: string }>("starknet_getTransactionByHash", { transaction_hash: txHash }).catch(() => null),
  ]);
  if (!rc || !tx) throw bad("Transaction not found on Starknet (yet). Wait for it to be accepted and retry.", 404);
  if (typeof rc.block_number !== "number") throw bad("That transaction is not in a block yet. Retry in a minute.", 409);
  const block = await snRpc<{ timestamp: number }>("starknet_getBlockWithTxHashes", { block_id: { block_number: rc.block_number } });
  const transfers: ReadTransfer[] = [];
  for (const e of rc.events ?? []) {
    if (!e.keys?.length || BigInt(e.keys[0]) !== SN_TRANSFER) continue;
    let from: string, to: string, lo: string, hi: string;
    if (e.keys.length === 3 && e.data.length === 2) [from, to, lo, hi] = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
    else if (e.keys.length === 1 && e.data.length === 4) [from, to, lo, hi] = [e.data[0], e.data[1], e.data[2], e.data[3]];
    else continue;
    transfers.push({ token: e.from_address, from, to, value: BigInt(lo) + (BigInt(hi) << 128n) });
  }
  return { sender: tx.sender_address ?? "", succeeded: rc.execution_status === "SUCCEEDED", time: Number(block.timestamp), transfers };
}

// ─── the store ──────────────────────────────────────────────────────────────────────────────

async function load(): Promise<Store> {
  const r = await kvRead<Store>(KEY, empty());
  if (!r.read) throw bad("The order store could not be read. Try again in a minute.", 503);
  return { orders: r.v.orders ?? {}, byToken: r.v.byToken ?? {} };
}

async function store<T>(f: () => Promise<T>): Promise<T> {
  try {
    return await f();
  } catch (e) {
    if ((e as { status?: number })?.status && (e as { status: number }).status < 500) throw e;
    throw bad("The order store could not be reached. Your payment is safe: submit the same transaction again in a minute.", 503);
  }
}

// ─── ordering ───────────────────────────────────────────────────────────────────────────────

export async function order(input: { chain: unknown; token: unknown; details?: unknown; addons?: unknown; digest: unknown; txHash: unknown; confirm: unknown }): Promise<PublicOrder> {
  if (process.env.NEXT_PUBLIC_GET_LISTED !== "1") throw bad("Listing orders are not open yet.", 403);
  if (input.confirm !== true) throw bad("Confirm that the details are accurate and that UniPad may submit them for you.");
  const d = await draft(input);
  if (d.picked.length + d.addons.length === 0) throw bad("Pick at least one site or add-on.");
  if (!d.pay) throw bad("Listing orders are closed on this network: no USDC or no fee wallet.");
  // The package the creator saw must be the package we would send.
  if (String(input.digest ?? "") !== d.digest) throw bad("The token's data changed since you reviewed it. Review the package again and pay for that one.", 409);
  const txHash = String(input.txHash ?? "").trim();
  if (d.family === "evm" ? !/^0x[0-9a-fA-F]{64}$/.test(txHash) : !/^0x[0-9a-fA-F]{1,64}$/.test(txHash)) throw bad("Bad transaction hash.");

  const read = d.family === "evm" ? await readEvmPayment(d.chain, txHash) : await readStarknetPayment(txHash);
  const verdict = checkPayment(read, {
    creator: d.data.creator, recipient: d.pay.to, token: d.pay.asset, decimals: d.pay.decimals, unitUsd: 1, feeUsd: d.totalUsd, nowSec: now(),
  });
  if (!verdict.ok) throw bad(verdict.error, 402);
  if (await store(() => kvClaimOwner(seenKey(txHash)))) throw bad("That transaction has already paid for an order.", 409);

  const t = now();
  const sites: Partial<Record<SiteId, SiteRecord>> = {};
  // Picked applications and add-on sites are worked; automatic listings are tracked for free;
  // everything else is left out of the order.
  const addonSites = new Set(d.addons.map((a) => a.site));
  for (const p of d.packages) {
    if (!p.supported) continue;
    if (d.picked.includes(p.site) || addonSites.has(p.site)) sites[p.site] = { state: "pending", at: t };
    else if (siteById(p.site).method === "auto") sites[p.site] = { state: "auto", at: t };
  }
  const o: ListingOrder = {
    id: crypto.randomUUID(), chain: d.chain, family: d.family, token: d.data.address, tokenName: d.data.name.slice(0, 96), tokenSymbol: d.data.symbol.slice(0, 32),
    creator: d.data.creator, details: cleanDetails(input.details ?? {}), digest: d.digest,
    addons: d.addons.map((a) => ({ ...a, purchased: false })),
    payment: { txHash, amount: Number(verdict.amount.toFixed(6)), usd: Number(verdict.usd.toFixed(2)), recipient: d.pay.to },
    baseUsd: d.baseUsd, picked: d.picked, status: "confirmed", sites,
    events: [{ at: t, text: `Paid $${verdict.usd.toFixed(2)} and confirmed the package (${d.digest.slice(0, 10)}…)` }],
    createdAt: t,
  };
  const claim = seenKey(txHash);
  if (!(await store(() => kvClaim(claim, o.id)))) throw bad("That transaction has already paid for an order.", 409);
  try {
    await store(() => kvMutate<Store, null>(KEY, empty, (s) => {
      s.orders ??= {}; s.byToken ??= {};
      const k = tokenKey(o.chain, o.token);
      // Two payments racing for the same site: the later one's duplicate application is never
      // sent; it is marked our failure, so its fee is refunded by the rules.
      for (const id of s.byToken[k] ?? []) {
        const prev = s.orders[id];
        if (!prev || prev.status === "refunded") continue;
        for (const site of prev.picked ?? []) {
          const r = o.sites[site];
          if (o.picked.includes(site) && r && prev.sites[site]?.state !== "rejected" && prev.sites[site]?.state !== "failed_ours") {
            o.sites[site] = { state: "failed_ours", note: "Already applied in another order: not sent twice.", at: r.at };
          }
        }
      }
      s.orders[o.id] = o;
      s.byToken[k] = [...(s.byToken[k] ?? []), o.id];
      return { next: s, result: null };
    }));
  } catch (e) {
    await kvUnclaim(claim, o.id);
    throw e;
  }
  // The creator's UniPad referrer (first-touch binding) earns its share of our take. Best effort:
  // the order stands whether or not the credit lands (record dedups by the payment tx).
  if (o.family === "evm") {
    const share = referralShareUsd(o.baseUsd, o.addons);
    if (share > 0) await recordReferral({ trader: o.creator, quoteSymbol: "USDC", volume: share, txHash, reward: share }).catch(() => null);
  }
  kick();
  return publicOrder(o);
}

// ─── the public view ────────────────────────────────────────────────────────────────────────

/** What anyone may read about an order: no contact details. */
export type PublicOrder = Omit<ListingOrder, "details"> & { refundPreview: { usd: number; reasons: string[] } };

function publicOrder(o: ListingOrder): PublicOrder {
  const { details: _d, ...rest } = o;
  void _d;
  return { ...rest, refundPreview: refundOf(o) };
}

function refundOf(o: ListingOrder) {
  return refundDueUsd({
    baseUsd: o.baseUsd,
    addons: o.addons,
    sites: Object.entries(o.sites).map(([site, r]) => ({ site: site as SiteId, state: r!.state, applied: (o.picked ?? []).includes(site as SiteId) })),
    confirmedAt: o.createdAt,
    deliveredAt: o.deliveredAt,
    nowSec: now(),
  });
}

export async function ordersFor(chain: string, token: string): Promise<PublicOrder[]> {
  const s = await load().catch(() => null);
  if (!s) return [];
  return (s.byToken[tokenKey(chain, token)] ?? []).map((id) => s.orders[id]).filter(Boolean).map(publicOrder).sort((a, b) => b.createdAt - a.createdAt);
}

/** The creator's ready-to-send packages for an order: rebuilt from the confirmed details, and
 *  refused if the result no longer matches what was paid for. */
export async function packagesFor(id: string): Promise<{ order: PublicOrder; packages: SitePackage[]; stale: boolean }> {
  const s = await load();
  const o = s.orders[id];
  if (!o) throw bad("Order not found.", 404);
  const base = await gather(o.family, o.chain, o.token);
  const pkgs = buildAll(merge({ ...base, chain: chainFamilyKey(o.chain) }, o.details), undefined, affiliates());
  const paidFor = new Set<SiteId>([...(o.picked ?? []), ...o.addons.map((a) => a.site)]);
  const stale = digestOf(pkgs.filter((p) => paidFor.has(p.site))) !== o.digest;
  // Anyone holding the order id may read this: the creator's contact details stay out of it
  // (the creator typed them and pastes them in themselves).
  for (const p of pkgs) for (const f of p.fields) if ((f.id === "contactEmail" || f.id === "contactTelegram") && f.value) f.value = "(your contact, as entered)";
  return { order: publicOrder(o), packages: pkgs.filter((p) => paidFor.has(p.site)), stale };
}

// ─── the queue ──────────────────────────────────────────────────────────────────────────────

/**
 * One pass over every open order. Per site:
 *  - pending -> auto (the site lists from on-chain activity), needs_creator (the site takes the
 *    team's own submission only: the package and steps are handed over), or ready (operator-sent);
 *  - any non-terminal site with a public API -> re-read; listed when it shows the token.
 * An order is delivered once no site is pending; done once every site is terminal or 30 days on.
 */
export async function tick(): Promise<{ orders: number; checked: number }> {
  const s = await load().catch(() => null);
  if (!s) return { orders: 0, checked: 0 };
  const open = Object.values(s.orders).filter((o) => o.status === "confirmed" || o.status === "tracking");
  let checked = 0;
  for (const o of open) {
    const t = now();
    const seen: Partial<Record<SiteId, { listed: boolean | null; url?: string }>> = {};
    for (const [id, r] of Object.entries(o.sites) as [SiteId, SiteRecord][]) {
      if (TERMINAL_STATES.has(r.state)) continue;
      const tr = TRACKERS[id];
      if (!tr || (r.checkedAt && t - r.checkedAt < 3600)) continue;
      const x = await tr(o.chain === "starknet" ? "starknet" : chainFamilyKey(o.chain), o.token).catch(() => null);
      checked++;
      if (x) seen[id] = { listed: x.listed, url: x.url };
    }
    await kvMutate<Store, null>(KEY, empty, (cur) => {
      const c = cur.orders?.[o.id];
      if (!c || !(c.status === "confirmed" || c.status === "tracking")) return { result: null };
      for (const [id, r] of Object.entries(c.sites) as [SiteId, SiteRecord][]) {
        if (r.state === "pending") {
          const def = siteById(id);
          r.state = def.method === "auto" ? "auto" : def.method === "operator" ? "ready" : "needs_creator";
          r.at = t;
          if (r.state === "needs_creator") r.note = "Package and steps ready: this site takes the project's own submission.";
        }
        const sn = seen[id];
        if (sn) {
          r.checkedAt = t;
          if (sn.listed === true && r.state !== "listed") {
            r.state = "listed"; r.at = t; r.url = sn.url;
            c.events.push({ at: t, text: `${siteById(id).name}: listed` });
          }
        }
      }
      if (!c.deliveredAt) { c.deliveredAt = t; c.events.push({ at: t, text: "Packages delivered" }); }
      const all = Object.values(c.sites).every((r) => TERMINAL_STATES.has(r!.state));
      c.status = all || t - c.createdAt > TRACK_FOR_SEC ? "done" : "tracking";
      return { next: cur, result: null };
    }).catch(() => null);
  }
  return { orders: open.length, checked };
}

// Process-local queue: started by the first request on a long-lived server, one pass at a time.
const G = globalThis as unknown as { __listingQueue?: { timer?: ReturnType<typeof setTimeout>; running: boolean } };
export function kick(delayMs = 2_000): void {
  if (process.env.LISTING_QUEUE === "off") return;
  const q = (G.__listingQueue ??= { running: false });
  if (q.timer) clearTimeout(q.timer);
  q.timer = setTimeout(async () => {
    if (q.running) return;
    q.running = true;
    try { await tick(); } catch { /* next pass */ } finally {
      q.running = false;
      q.timer = undefined;
      kick(15 * 60_000);
    }
  }, delayMs);
  q.timer.unref?.();
}

// ─── the operator ───────────────────────────────────────────────────────────────────────────

async function requireOwner(owner: unknown, message: string, signature: unknown) {
  const o = String(owner ?? "");
  if (!/^0x[0-9a-fA-F]{40}$/.test(o) || o.toLowerCase() !== PLATFORM_OWNER.toLowerCase()) throw bad("Only the platform owner can do this.", 403);
  if (!(await verifySignature(o, message, signature))) throw bad("That signature is not the platform owner's.", 403);
}

export async function listForOwner(b: { owner: unknown; issuedAt: unknown; signature: unknown }): Promise<ListingOrder[]> {
  const issuedAt = Number(b.issuedAt);
  if (!ownerListFresh(issuedAt, now())) throw bad("That listing signature has expired. Sign again.", 403);
  await requireOwner(b.owner, ownerListMessage(issuedAt), b.signature);
  const s = await load();
  return Object.values(s.orders).sort((x, y) => y.createdAt - x.createdAt);
}

/** Set one site's state (submitted / listed / rejected / failed_ours ...), or mark an add-on
 *  bought (site = "addon:<id>", state = "submitted", note = the receipt). Signed by the owner. */
export async function setSite(b: { id: unknown; site: unknown; state: unknown; note: unknown; owner: unknown; signature: unknown }): Promise<PublicOrder> {
  const id = String(b.id ?? "");
  const site = String(b.site ?? "");
  const state = String(b.state ?? "") as SiteState;
  const note = String(b.note ?? "").trim().slice(0, 300);
  await requireOwner(b.owner, ownerSiteMessage(id, site, state, note), b.signature);
  const t = now();
  const out = await kvMutate<Store, ListingOrder | { error: string }>(KEY, empty, (s) => {
    const o = s.orders?.[id];
    if (!o) return { result: { error: "Order not found." } };
    if (site.startsWith("addon:")) {
      const a = o.addons.find((x) => x.id === site.slice(6));
      if (!a) return { result: { error: "That order has no such add-on." } };
      if (note.length < 3) return { result: { error: "Record the purchase receipt." } };
      a.purchased = true; a.ref = note;
      o.events.push({ at: t, text: `${a.label}: bought` });
      return { next: s, result: o };
    }
    const r = o.sites[site as SiteId];
    if (!r) return { result: { error: "That order has no such site." } };
    if (!canSetSiteState(r.state, state)) return { result: { error: `Cannot go from ${r.state} to ${state}.` } };
    if ((state === "rejected" || state === "failed_ours") && note.length < 3) return { result: { error: "Give the reason." } };
    r.state = state; r.note = note || r.note; r.at = t;
    o.events.push({ at: t, text: `${siteById(site as SiteId).name}: ${state.replace("_", " ")}${note ? ` (${note})` : ""}` });
    if (o.status === "done" && !TERMINAL_STATES.has(state)) o.status = "tracking";
    return { next: s, result: o };
  });
  if ("error" in out) throw bad(out.error);
  return publicOrder(out);
}

/** Record a refund the operator paid (amount from the rules; the tx is the receipt). */
export async function markRefund(b: { id: unknown; txHash: unknown; owner: unknown; signature: unknown }): Promise<PublicOrder> {
  const id = String(b.id ?? "");
  const txHash = String(b.txHash ?? "").trim();
  if (!/^0x[0-9a-fA-F]{1,64}$/.test(txHash)) throw bad("Bad refund transaction hash.");
  await requireOwner(b.owner, ownerSiteMessage(id, "refund", "refunded", txHash), b.signature);
  const t = now();
  const out = await kvMutate<Store, ListingOrder | null>(KEY, empty, (s) => {
    const o = s.orders?.[id];
    if (!o) return { result: null };
    const r = refundOf(o);
    o.refund = { ...r, txHash, at: t };
    o.status = "refunded";
    o.events.push({ at: t, text: `Refunded $${r.usd.toFixed(2)}` });
    return { next: s, result: o };
  });
  if (!out) throw bad("Order not found.", 404);
  return publicOrder(out);
}

export { confirmMessage, SITES };
