import "server-only";
// OTC desk reads: listings and vests straight from the escrows (no indexer), with token metadata.
// Everything returned is JSON-safe (bigints as decimal strings).
import { createPublicClient, defineChain, http, fallback, getAddress, parseAbiItem, keccak256, concat, type PublicClient, type Address } from "viem";
import { UNI_OTC_ABI, ERC20_ABI, NFT_ABI, KIND_NAME } from "@/lib/otc/abi";
import { type OtcEvmChain, type OtcSolChain } from "@/lib/otc/config";
import { decodeListing, decodeVest, decodeBuyer, termsBytes, LISTING_LEN, VEST_LEN, VEST_BENEFICIARY_OFFSET, SOL_PAY } from "@/lib/otc/solLayout";
import { getAddressEncoder, getProgramDerivedAddress, address as kitAddress } from "@solana/kit";
import { b58decode } from "@/lib/otc/b58";
import { memo } from "./memo";
import { evmTokenLogo, evmNftImage, solTokenLogo, token2022Metadata, metaplexMetadata } from "./logo";

export { memo };
const kitEnc = getAddressEncoder();

const clients = new Map<string, PublicClient>();
export function evmClient(c: OtcEvmChain): PublicClient {
  let pc = clients.get(c.key);
  if (!pc) {
    const chain = defineChain({ id: c.chainId, name: c.label, nativeCurrency: { name: c.native.symbol, symbol: c.native.symbol, decimals: c.native.decimals }, rpcUrls: { default: { http: c.rpcUrls } } });
    pc = createPublicClient({ chain, transport: fallback(c.rpcUrls.map((u) => http(u, { timeout: 8000, retryCount: 1 }))) }) as PublicClient;
    clients.set(c.key, pc);
  }
  return pc;
}

/** `logo`: a verified brand mark or the token's own image (lib/server/otc/logo.ts); "" = generated avatar. */
/** `supply`: total supply in base units as read (cached, so approximate for mintable tokens); null when unread. */
export interface TokenMeta { address: string; symbol: string; name: string; decimals: number | null; read: boolean; logo: string; supply?: string | null }
const metaMemo = memo<TokenMeta>(6 * 3600_000);

export function evmTokenMeta(c: OtcEvmChain, address: string): Promise<TokenMeta> {
  if (/^0x0{40}$/i.test(address)) return evmTokenLogo(c, address).then((logo) => ({ address, symbol: c.native.symbol, name: c.native.symbol, decimals: c.native.decimals, read: true, logo }));
  return metaMemo(`${c.key}:${address.toLowerCase()}`, async () => {
    const pc = evmClient(c);
    const a = address as Address;
    const [symbol, name, decimals, supply] = await Promise.all([
      pc.readContract({ address: a, abi: ERC20_ABI, functionName: "symbol" }).catch(() => null),
      pc.readContract({ address: a, abi: ERC20_ABI, functionName: "name" }).catch(() => null),
      pc.readContract({ address: a, abi: ERC20_ABI, functionName: "decimals" }).catch(() => null),
      pc.readContract({ address: a, abi: ERC20_ABI, functionName: "totalSupply" }).catch(() => null),
    ]);
    const logo = await evmTokenLogo(c, address).catch(() => "");
    return { address, symbol: String(symbol ?? "?").slice(0, 24), name: String(name ?? "").slice(0, 64), decimals: decimals == null ? null : Number(decimals), read: symbol != null, logo, supply: supply == null ? null : String(supply) };
  });
}

export interface OtcListingView {
  chain: string;
  id: string; // EVM listing id | Solana listing address
  kind: string; // ERC20 | ERC721 | ERC1155 | VEST | LOCK | SPL | SPL-VEST
  seller: string;
  asset: string;
  assetId: string;
  assetMeta: TokenMeta | null;
  total: string;
  remaining: string;
  /** Tokens the remaining units are worth now (ERC-20 shares → tokens; else = remaining). */
  remainingTokens: string;
  totalTokens: string;
  payToken: string;
  payMeta: TokenMeta;
  price: string;
  minFill: string;
  partialOk: boolean;
  expiry: number;
  private: boolean;
  buyerRoot: string;
  vest: { start: number; cliff: number; duration: number } | null;
  /** VEST listings: the position for sale. */
  position?: { token: string; meta: TokenMeta | null; remainingTokens: string; claimableTokens: string; start: number; cliff: number; duration: number } | null;
  active: boolean;
  /** ERC-721 / ERC-1155: the token's own image ("" when it has none). */
  image?: string;
  /** Buying conditions in LISTING UNITS (ERC-20: shares; use totalTokens/total to convert), null = none. */
  conditions?: { startTime: number; window: number; anchor: number; maxPerBuyer: string; maxPerBuyerWindow: string; maxPerWindow: string } | null;
  /** Solana: what a client needs to build fill / cancel. */
  sol?: { nonce: string; tokenProgram: string; fills: number; decimals: number; vest: string; terms: string };
}

const ZERO = "0x0000000000000000000000000000000000000000";
const ROOT0 = "0x" + "0".repeat(64);

type RawListing = {
  seller: string; expiry: bigint; kind: number; partialOk: boolean; asset: string; assetId: bigint; total: bigint; remaining: bigint;
  payToken: string; price: bigint; minFill: bigint; buyerRoot: string; vestStart: bigint; vestCliff: bigint; vestDuration: bigint;
};

const listMemo = memo<OtcListingView[]>(10_000);

/** The newest `limit` listings (open and closed), newest first. */
export function evmListings(c: OtcEvmChain, limit = 150): Promise<OtcListingView[]> {
  if (!c.otc) return Promise.resolve([]);
  return listMemo(`${c.key}:${limit}`, async () => {
    const pc = evmClient(c);
    const otc = c.otc!.address as Address;
    const n = Number(await pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "listingCount" }));
    const from = Math.max(0, n - limit);
    const rows: RawListing[] = [];
    for (let i = from; i < n; i += 50) {
      const page = (await pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "getListings", args: [BigInt(i), 50n] })) as unknown as RawListing[];
      rows.push(...page);
    }
    const now = Math.floor(Date.now() / 1000);
    const out = await Promise.all(rows.map(async (l, j): Promise<OtcListingView> => {
      const kind = KIND_NAME[l.kind] ?? "ERC20";
      const isTok = kind === "ERC20";
      const [assetMeta, payMeta, remTok, totTok, position] = await Promise.all([
        kind === "VEST" ? Promise.resolve(null) : kind === "LOCK" ? evmTokenMeta(c, getAddress("0x" + l.assetId.toString(16).padStart(40, "0"))) : evmTokenMeta(c, l.asset),
        evmTokenMeta(c, l.payToken),
        isTok && l.remaining > 0n ? pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "sharesToTokens", args: [l.asset as Address, l.remaining] }).catch(() => null) : Promise.resolve(l.remaining),
        isTok ? pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "sharesToTokens", args: [l.asset as Address, l.total] }).catch(() => null) : Promise.resolve(l.total),
        kind === "VEST" ? evmVest(c, l.assetId) : Promise.resolve(undefined),
      ]);
      const caps = await pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "getCaps", args: [BigInt(from + j)] }).catch(() => null) as
        { startTime: bigint; window: bigint; anchor: bigint; maxPerBuyer: bigint; maxPerBuyerWindow: bigint; maxPerWindow: bigint } | null;
      const conditions = caps && (caps.startTime > 0n || caps.window > 0n || caps.maxPerBuyer > 0n)
        ? { startTime: Number(caps.startTime), window: Number(caps.window), anchor: Number(caps.anchor), maxPerBuyer: String(caps.maxPerBuyer), maxPerBuyerWindow: String(caps.maxPerBuyerWindow), maxPerWindow: String(caps.maxPerWindow) }
        : null;
      const image = kind === "ERC721" || kind === "ERC1155"
        ? await evmNftImage(c, (fn, id) => pc.readContract({ address: l.asset as Address, abi: NFT_ABI, functionName: fn, args: [id] } as never).then((v) => String(v)).catch(() => null), l.asset, l.assetId.toString()).catch(() => "")
        : undefined;
      return {
        chain: c.key, id: String(from + j), kind, seller: l.seller, asset: l.asset, assetId: l.assetId.toString(), assetMeta,
        total: l.total.toString(), remaining: l.remaining.toString(),
        remainingTokens: remTok == null ? "" : String(remTok), totalTokens: totTok == null ? "" : String(totTok),
        payToken: l.payToken, payMeta, price: l.price.toString(), minFill: l.minFill.toString(), partialOk: l.partialOk,
        expiry: Number(l.expiry), private: l.buyerRoot !== ROOT0, buyerRoot: l.buyerRoot,
        vest: l.vestDuration > 0n ? { start: Number(l.vestStart), cliff: Number(l.vestCliff), duration: Number(l.vestDuration) } : null,
        position: position === undefined ? undefined : position ? { token: position.token, meta: position.meta, remainingTokens: position.remainingTokens, claimableTokens: position.claimableTokens, start: position.start, cliff: position.cliff, duration: position.duration } : null,
        active: l.remaining > 0n && Number(l.expiry) > now,
        image,
        conditions,
      };
    }));
    return out.reverse();
  });
}

export interface OtcVestView {
  chain: string; id: string; token: string; meta: TokenMeta | null; beneficiary: string; start: number; cliff: number; duration: number;
  totalTokens: string; remainingTokens: string; claimableTokens: string; releasedShares: string; shares: string; listed: boolean;
  /** Units the partial claim takes: shares on EVM (claimable now), base units on Solana. */
  claimableShares: string;
}

export async function evmVest(c: OtcEvmChain, id: bigint): Promise<OtcVestView | null> {
  if (!c.otc) return null;
  const pc = evmClient(c);
  const otc = c.otc.address as Address;
  try {
    const [v, st, listed] = await Promise.all([
      pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "getVest", args: [id] }) as Promise<{ token: string; beneficiary: string; start: bigint; cliff: bigint; duration: bigint; shares: bigint; released: bigint }>,
      pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "vestStatus", args: [id] }) as Promise<readonly [bigint, bigint, bigint, bigint]>,
      pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "vestListed", args: [id] }),
    ]);
    const total = await pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "sharesToTokens", args: [v.token as Address, v.shares] });
    return {
      chain: c.key, id: id.toString(), token: v.token, meta: await evmTokenMeta(c, v.token), beneficiary: v.beneficiary,
      start: Number(v.start), cliff: Number(v.cliff), duration: Number(v.duration), totalTokens: String(total),
      remainingTokens: String(st[3]), claimableTokens: String(st[2]), releasedShares: String(v.released), shares: String(v.shares), listed: Boolean(listed),
      claimableShares: String(st[0] - st[1]),
    };
  } catch {
    return null;
  }
}

/** Vests owned by `owner` (scans the newest 400). */
export async function evmVestsOf(c: OtcEvmChain, owner: string): Promise<OtcVestView[]> {
  if (!c.otc) return [];
  const pc = evmClient(c);
  const n = Number(await pc.readContract({ address: c.otc.address as Address, abi: UNI_OTC_ABI, functionName: "vestCount" }));
  const ids = Array.from({ length: Math.min(n, 400) }, (_, i) => BigInt(n - 1 - i));
  const all = await Promise.all(ids.map((i) => evmVest(c, i)));
  const o = owner.toLowerCase();
  return all.filter((v): v is OtcVestView => !!v && (v.beneficiary.toLowerCase() === o));
}

// ── Solana ──

async function solRpc<T>(c: OtcSolChain, method: string, params: unknown[]): Promise<T> {
  let last: unknown;
  for (const url of c.rpcUrls) {
    try {
      const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000), cache: "no-store" });
      const j = await r.json();
      if (j?.error) throw new Error(j.error.message || "rpc error");
      if (j && "result" in j) return j.result as T;
    } catch (e) {
      last = e;
    }
  }
  throw last instanceof Error ? last : new Error("Solana RPC unreachable");
}
export { solRpc };

const b64 = (s: string) => Uint8Array.from(Buffer.from(s, "base64"));

const solMetaMemo = memo<TokenMeta>(6 * 3600_000);
export function solTokenMeta(c: OtcSolChain, mint: string): Promise<TokenMeta> {
  if (mint === SOL_PAY) return solTokenLogo(c, mint, null).then((logo) => ({ address: mint, symbol: "SOL", name: "Solana", decimals: 9, read: true, logo }));
  const st = (c.stables ?? []).find((x) => x.address === mint);
  if (st) return solTokenLogo(c, mint, null).then((logo) => ({ address: mint, symbol: st.symbol, name: st.symbol, decimals: st.decimals, read: true, logo }));
  return solMetaMemo(`${c.key}:${mint}`, async () => {
    const r = await solRpc<{ value: { data: [string, string] } | null }>(c, "getAccountInfo", [mint, { encoding: "base64" }]).catch(() => null);
    const data = r?.value ? b64(r.value.data[0]) : null;
    const dec = data && data.length >= 45 ? data[44] : null;
    // the mint's own metadata: Token-2022 extension, else Metaplex
    const own = (data ? token2022Metadata(data) : null) ?? (await metaplexMetadata((m, p) => solRpc(c, m, p), mint));
    let symbol = own?.symbol ? own.symbol.slice(0, 24) : mint.slice(0, 4) + "…";
    let name = own?.name ? own.name.slice(0, 64) : "";
    if (!own?.symbol && c.dexscreener) {
      const j = await fetch(`https://api.dexscreener.com/tokens/v1/solana/${mint}`, { signal: AbortSignal.timeout(6000) }).then((x) => x.json()).catch(() => null);
      const p = Array.isArray(j) ? j[0] : null;
      const t = p?.baseToken?.address === mint ? p.baseToken : p?.quoteToken?.address === mint ? p.quoteToken : null;
      if (t?.symbol) { symbol = String(t.symbol).slice(0, 24); name = String(t.name ?? "").slice(0, 64); }
    }
    const logo = await solTokenLogo(c, mint, own).catch(() => "");
    const supply = data && data.length >= 44 ? new DataView(data.buffer, data.byteOffset + 36, 8).getBigUint64(0, true).toString() : null;
    return { address: mint, symbol, name, decimals: dec ?? null, read: dec != null, logo, supply };
  });
}

const solListMemo = memo<OtcListingView[]>(10_000);

export function solListings(c: OtcSolChain): Promise<OtcListingView[]> {
  if (!c.otc) return Promise.resolve([]);
  return solListMemo(c.key, async () => {
    const accs = await solRpc<{ pubkey: string; account: { data: [string, string] } }[]>(c, "getProgramAccounts", [c.otc!.programId, { encoding: "base64", filters: [{ dataSize: LISTING_LEN }] }]);
    const now = Math.floor(Date.now() / 1000);
    const terms = new Map<string, string>();
    const rows = accs.map((a) => {
      const data = b64(a.account.data[0]);
      terms.set(a.pubkey, keccak256(concat(termsBytes(data))));
      return decodeListing(a.pubkey, data);
    }).filter((x) => !!x);
    const views = await Promise.all(rows.map(async (l): Promise<OtcListingView> => {
      const isVest = l.kind === 1;
      const [assetMeta, payMeta, position] = await Promise.all([
        solTokenMeta(c, l.mint), solTokenMeta(c, l.payMint), isVest ? solVest(c, l.vest) : Promise.resolve(undefined),
      ]);
      return {
        chain: c.key, id: l.address, kind: isVest ? "SPL-VEST" : "SPL", seller: l.seller, asset: l.mint, assetId: isVest ? l.vest : "", assetMeta,
        total: l.total.toString(), remaining: l.remaining.toString(), remainingTokens: l.remaining.toString(), totalTokens: l.total.toString(),
        payToken: l.payMint, payMeta, price: l.price.toString(), minFill: l.minFill.toString(), partialOk: l.partialOk, expiry: l.expiry,
        private: l.buyerRoot !== ROOT0, buyerRoot: l.buyerRoot,
        vest: l.vestDuration > 0 ? { start: l.vestStart, cliff: l.vestCliff, duration: l.vestDuration } : null,
        position: position === undefined ? undefined : position ? { token: position.token, meta: position.meta, remainingTokens: position.remainingTokens, claimableTokens: position.claimableTokens, start: position.start, cliff: position.cliff, duration: position.duration } : null,
        active: l.remaining > 0n && l.expiry > now,
        sol: { nonce: l.nonce.toString(), tokenProgram: l.tokenProgram, fills: l.fills, decimals: l.decimals, vest: l.vest, terms: terms.get(l.address)! },
        conditions: l.startTime > 0 || l.window > 0 || l.maxPerBuyer > 0n
          ? { startTime: l.startTime, window: l.window, anchor: l.anchor, maxPerBuyer: l.maxPerBuyer.toString(), maxPerBuyerWindow: l.maxPerBuyerWindow.toString(), maxPerWindow: l.maxPerWindow.toString() }
          : null,
      };
    }));
    return views.sort((a, b) => b.expiry - a.expiry);
  });
}

export interface SolExtra { tokenProgram: string; seedKey: string; seedN: string; rentPayer: string; fills?: number; nonce?: string }

export async function solVest(c: OtcSolChain, address: string): Promise<(OtcVestView & SolExtra) | null> {
  const r = await solRpc<{ value: { data: [string, string] } | null }>(c, "getAccountInfo", [address, { encoding: "base64" }]).catch(() => null);
  const v = r?.value ? decodeVest(address, b64(r.value.data[0])) : null;
  return v ? solVestView(c, v) : null;
}

async function solVestView(c: OtcSolChain, v: NonNullable<ReturnType<typeof decodeVest>>): Promise<OtcVestView & SolExtra> {
  const now = Math.floor(Date.now() / 1000);
  const vestedNow = now < v.start + v.cliff ? 0n : now >= v.start + v.duration ? v.total : (v.total * BigInt(now - v.start)) / BigInt(v.duration);
  return {
    chain: c.key, id: v.address, token: v.mint, meta: await solTokenMeta(c, v.mint), beneficiary: v.beneficiary, start: v.start, cliff: v.cliff,
    duration: v.duration, totalTokens: v.total.toString(), remainingTokens: (v.total - v.released).toString(),
    claimableTokens: (vestedNow > v.released ? vestedNow - v.released : 0n).toString(), releasedShares: v.released.toString(), shares: v.total.toString(),
    claimableShares: (vestedNow > v.released ? vestedNow - v.released : 0n).toString(),
    listed: v.listed, tokenProgram: v.tokenProgram, seedKey: v.seedKey, seedN: v.seedN.toString(), rentPayer: v.rentPayer,
  };
}

export async function solVestsOf(c: OtcSolChain, owner: string): Promise<(OtcVestView & SolExtra)[]> {
  if (!c.otc) return [];
  if (b58decode(owner).length !== 32) return [];
  const accs = await solRpc<{ pubkey: string; account: { data: [string, string] } }[]>(c, "getProgramAccounts", [
    c.otc.programId,
    { encoding: "base64", filters: [{ dataSize: VEST_LEN }, { memcmp: { offset: VEST_BENEFICIARY_OFFSET, bytes: owner } }] },
  ]);
  const vs = accs.map((a) => decodeVest(a.pubkey, b64(a.account.data[0]))).filter((x) => !!x);
  return Promise.all(vs.map((v) => solVestView(c, v)));
}

export const ZERO_ADDRESS = ZERO;

// ── wallet balances (for the sell / buy sheets) ──

/** Raw balances of `owner`: native coin (0x0 / SOL sentinel), ERC-20 / SPL tokens, and NFTs as
 *  "collection:id" (ERC-1155 units, or 1/0 for an ERC-721 the owner holds). null = could not read. */
export async function balancesOf(c: OtcEvmChain | OtcSolChain, owner: string, tokens: string[], nfts: string[]): Promise<{ tokens: Record<string, string | null>; nfts: Record<string, string | null> }> {
  const out = { tokens: {} as Record<string, string | null>, nfts: {} as Record<string, string | null> };
  if (c.family === "evm") {
    const pc = evmClient(c);
    const o = owner as Address;
    await Promise.all(tokens.map(async (t) => {
      out.tokens[t] = await (/^0x0{40}$/i.test(t)
        ? pc.getBalance({ address: o })
        : pc.readContract({ address: t as Address, abi: ERC20_ABI, functionName: "balanceOf", args: [o] })
      ).then((v) => String(v)).catch(() => null);
    }));
    await Promise.all(nfts.map(async (k) => {
      const [coll, id] = k.split(":");
      const n = BigInt(id);
      const v1155 = await pc.readContract({ address: coll as Address, abi: NFT_ABI, functionName: "balanceOf", args: [o, n] }).catch(() => null);
      if (v1155 != null) { out.nfts[k] = String(v1155); return; }
      const holder = await pc.readContract({ address: coll as Address, abi: NFT_ABI, functionName: "ownerOf", args: [n] }).catch(() => undefined);
      out.nfts[k] = holder === undefined ? "0" : String(holder).toLowerCase() === owner.toLowerCase() ? "1" : "0";
    }));
    return out;
  }
  await Promise.all(tokens.map(async (t) => {
    if (t === SOL_PAY) {
      out.tokens[t] = await solRpc<{ value: number }>(c, "getBalance", [owner]).then((r) => String(r.value)).catch(() => null);
      return;
    }
    out.tokens[t] = await solRpc<{ value: { account: { data: { parsed: { info: { tokenAmount: { amount: string } } } } } }[] }>(c, "getTokenAccountsByOwner", [owner, { mint: t }, { encoding: "jsonParsed" }])
      .then((r) => r.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n).toString())
      .catch(() => null);
  }));
  return out;
}

// ── buying conditions: what a wallet can buy right now ──

export interface Buyable { maxNow: string | null; windowEndsAt: number; startsAt: number; bought: string }

/** Listing units `buyer` may buy now under the listing's conditions (null = no cap), when the current
 *  window resets, and what this wallet bought so far. */
export async function buyableFor(c: OtcEvmChain | OtcSolChain, listingId: string, buyer: string): Promise<Buyable> {
  const now = Math.floor(Date.now() / 1000);
  if (c.family === "evm") {
    const pc = evmClient(c);
    const otc = c.otc!.address as Address;
    const id = BigInt(listingId);
    const [[maxNow, ends], bought, caps] = await Promise.all([
      pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "buyable", args: [id, buyer as Address] }) as Promise<readonly [bigint, bigint]>,
      pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "boughtBy", args: [id, buyer as Address] }) as Promise<bigint>,
      pc.readContract({ address: otc, abi: UNI_OTC_ABI, functionName: "getCaps", args: [id] }) as Promise<{ startTime: bigint }>,
    ]);
    return { maxNow: maxNow === (1n << 256n) - 1n ? null : maxNow.toString(), windowEndsAt: Number(ends), startsAt: Number(caps.startTime), bought: bought.toString() };
  }
  const r = await solRpc<{ value: { data: [string, string] } | null }>(c, "getAccountInfo", [listingId, { encoding: "base64" }]);
  const l = r?.value ? decodeListing(listingId, b64(r.value.data[0])) : null;
  if (!l) throw new Error("no such listing");
  if (l.remaining === 0n || now >= l.expiry || buyer === l.seller) return { maxNow: "0", windowEndsAt: 0, startsAt: l.startTime, bought: "0" };
  if (now < l.startTime) return { maxNow: "0", windowEndsAt: l.startTime, startsAt: l.startTime, bought: "0" };
  const w = l.window > 0 ? BigInt(Math.floor(Math.max(0, now - l.anchor) / l.window)) : 0n;
  const ends = l.window > 0 ? l.anchor + (Number(w) + 1) * l.window : 0;
  let cap: bigint | null = l.remaining;
  const min = (x: bigint) => { cap = cap == null || x < cap ? x : cap; };
  if (l.window > 0 && l.maxPerWindow > 0n) min(l.maxPerWindow - (l.windowIdx === w ? l.windowSold : 0n));
  let bought = 0n;
  if (l.maxPerBuyer > 0n || l.maxPerBuyerWindow > 0n) {
    const [pda] = await getProgramDerivedAddress({ programAddress: kitAddress(c.otc!.programId), seeds: ["buyer", kitEnc.encode(kitAddress(listingId)), kitEnc.encode(kitAddress(buyer))] });
    const br = await solRpc<{ value: { data: [string, string] } | null }>(c, "getAccountInfo", [pda, { encoding: "base64" }]).catch(() => null);
    const raw = br?.value ? decodeBuyer(b64(br.value.data[0])) : null;
    const st = raw && raw.anchor === l.anchor ? raw : null; // counters of an earlier listing at this nonce don't count
    bought = st?.bought ?? 0n;
    if (l.maxPerBuyer > 0n) min(l.maxPerBuyer - bought);
    if (l.window > 0 && l.maxPerBuyerWindow > 0n) min(l.maxPerBuyerWindow - (st && st.windowIdx === w ? st.windowBought : 0n));
  }
  let capped = cap as bigint;
  if (capped < 0n) capped = 0n;
  // below the minimum fill is refused unless it takes everything left (as UniOtc.buyable)
  if (capped < l.minFill && capped !== l.remaining) capped = 0n;
  return { maxNow: capped.toString(), windowEndsAt: ends, startsAt: l.startTime, bought: bought.toString() };
}

// ── vest claim history ──

export interface Claim { tx: string; at: number; amount: string }

/** Releases of a vest, newest first: EVM VestReleased logs (scanned back from the head in chunks,
 *  public RPCs cap getLogs ranges), Solana program logs "otc:release <vest> <amount>". */
export async function claimsOf(c: OtcEvmChain | OtcSolChain, vestId: string): Promise<{ claims: Claim[]; complete: boolean }> {
  if (c.family === "evm") {
    const pc = evmClient(c);
    const head = await pc.getBlockNumber();
    const start = BigInt(c.otc!.block);
    const out: Claim[] = [];
    const STEP = 9_000n;
    let to = head, complete = true, n = 0;
    while (to >= start) {
      if (++n > 40) { complete = false; break; }
      const from = to - STEP + 1n > start ? to - STEP + 1n : start;
      const logs = await pc.getLogs({ address: c.otc!.address as Address, event: parseAbiItem("event VestReleased(uint256 indexed vestId, address indexed beneficiary, uint256 shares, uint256 tokensOut)"), args: { vestId: BigInt(vestId) }, fromBlock: from, toBlock: to }).catch(() => null);
      if (!logs) { complete = false; break; }
      for (const g of logs) out.push({ tx: g.transactionHash!, at: Number(g.blockNumber), amount: String(g.args.tokensOut) });
      if (from === start) break;
      to = from - 1n;
    }
    // block -> time (one header per claim, few claims)
    await Promise.all(out.map(async (x) => { const b = await pc.getBlock({ blockNumber: BigInt(x.at) }).catch(() => null); x.at = b ? Number(b.timestamp) : 0; }));
    return { claims: out.sort((a, b) => b.at - a.at), complete };
  }
  const sigs = await solRpc<{ signature: string; blockTime: number | null; err: unknown }[]>(c, "getSignaturesForAddress", [vestId, { limit: 50 }]);
  const out: Claim[] = [];
  await Promise.all(sigs.filter((s) => !s.err).map(async (s) => {
    const tx = await solRpc<{ meta: { logMessages: string[] } } | null>(c, "getTransaction", [s.signature, { encoding: "json", maxSupportedTransactionVersion: 0 }]).catch(() => null);
    for (const line of tx?.meta?.logMessages ?? []) {
      const m = /otc:release (\S+) (\d+)/.exec(line);
      if (m && m[1] === vestId) out.push({ tx: s.signature, at: s.blockTime ?? 0, amount: m[2] });
    }
  }));
  return { claims: out.sort((a, b) => b.at - a.at), complete: sigs.length < 50 };
}
