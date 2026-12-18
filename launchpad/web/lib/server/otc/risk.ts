import "server-only";
// The OTC risk analyzer: reads the evidence for one asset (and, for a listing, its price and
// vesting) and turns it into lib/otc/risk.ts checks. Every upstream is keyless; any check whose
// source is missing or failed comes back "unknown", never as passed.
import { getAddress, isAddress, type Address } from "viem";
import { probeProxy, probeSelectors, type ProxyProbe } from "@/lib/server/scanner";
import type { ChainClients } from "@/lib/server/client";
import { ERC20_ABI, NFT_ABI, LP_ABI } from "@/lib/otc/abi";
import { otcChain, stableOf, type OtcEvmChain, type OtcSolChain } from "@/lib/otc/config";
import {
  summarize, concentrationCheck, liquidityCheck, fairPriceCheck, overhangCheck, fmtUsd,
  type RiskCheck, type RiskSummary,
} from "@/lib/otc/risk";
import { evmClient, memo, solRpc, evmListings, solListings, type OtcListingView } from "./chain";
import { isSolAddress } from "@/lib/otc/b58";
import { SOL_PAY } from "@/lib/otc/solLayout";

export type AssetKind = "token" | "nft" | "vest" | "lock";

export interface RiskRequest {
  chain: string;
  address: string;
  kind?: AssetKind;
  tokenId?: string;
  /** OTC price of one whole asset unit in USD (from a listing). */
  unitPriceUsd?: number | null;
  /** Whole-unit amount locked by this deal's vesting (for the overhang check). */
  lockedUnits?: number | null;
  /** Whole-unit amount on sale (sale size vs liquidity). */
  saleUnits?: number | null;
}

export interface RiskReport {
  chain: string;
  address: string;
  kind: AssetKind;
  symbol: string | null;
  name: string | null;
  marketPriceUsd: number | null;
  checks: RiskCheck[];
  summary: RiskSummary;
  at: number;
}

const DEAD = new Set(["0x0000000000000000000000000000000000000000", "0x000000000000000000000000000000000000dead"]);

async function getJson(url: string, ms = 7000): Promise<any | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: "application/json" }, cache: "no-store" });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

const unknown = (key: string, group: RiskCheck["group"], label: string, detail: string, critical = false): RiskCheck => ({ key, group, label, status: "unknown", value: "not checked", detail, critical });

// ── market data ──

interface Market { priceUsd: number | null; liquidityUsd: number | null; pairs: number; read: boolean; symbol?: string; name?: string }
const marketMemo = memo<Market>(60_000);

function dexMarket(chainSlug: string | undefined, address: string): Promise<Market> {
  if (!chainSlug) return Promise.resolve({ priceUsd: null, liquidityUsd: null, pairs: 0, read: false });
  return marketMemo(`${chainSlug}:${address.toLowerCase()}`, async () => {
    const j = await getJson(`https://api.dexscreener.com/tokens/v1/${chainSlug}/${address}`);
    if (!Array.isArray(j)) return { priceUsd: null, liquidityUsd: null, pairs: 0, read: false };
    const a = address.toLowerCase();
    let liq = 0;
    let best: { l: number; p: number } | null = null;
    let symbol: string | undefined;
    let name: string | undefined;
    for (const p of j) {
      if (!symbol && String(p?.baseToken?.address ?? "").toLowerCase() === a) { symbol = String(p.baseToken.symbol ?? "").slice(0, 24) || undefined; name = String(p.baseToken.name ?? "").slice(0, 64) || undefined; }
      const l = Number(p?.liquidity?.usd ?? 0) || 0;
      liq += l;
      const isBase = String(p?.baseToken?.address ?? "").toLowerCase() === a;
      const px = isBase ? Number(p?.priceUsd) : NaN; // priceUsd is the BASE token's price
      if (Number.isFinite(px) && px > 0 && (!best || l > best.l)) best = { l, p: px };
    }
    return { priceUsd: best?.p ?? null, liquidityUsd: liq, pairs: j.length, read: true, symbol, name };
  });
}

/** A DexScreener pair (an LP token): total pool liquidity in USD. */
function dexPair(chainSlug: string | undefined, pair: string): Promise<Market> {
  if (!chainSlug) return Promise.resolve({ priceUsd: null, liquidityUsd: null, pairs: 0, read: false });
  return marketMemo(`pair:${chainSlug}:${pair.toLowerCase()}`, async () => {
    const j = await getJson(`https://api.dexscreener.com/latest/dex/pairs/${chainSlug}/${pair}`);
    const p = j?.pairs?.[0] ?? j?.pair;
    if (!p) return { priceUsd: null, liquidityUsd: null, pairs: 0, read: !!j };
    return { priceUsd: null, liquidityUsd: Number(p?.liquidity?.usd ?? 0) || 0, pairs: 1, read: true };
  });
}

const nativeMemo = memo<Record<string, number>>(300_000);
/** USD prices of the native coins (CoinGecko simple price, keyless). */
export function nativeUsd(): Promise<Record<string, number>> {
  return nativeMemo("n", async () => {
    const j = await getJson("https://api.coingecko.com/api/v3/simple/price?ids=ethereum,binancecoin,solana,monad&vs_currencies=usd");
    return { ETH: j?.ethereum?.usd, BNB: j?.binancecoin?.usd, SOL: j?.solana?.usd, MON: j?.monad?.usd, USDC: 1 };
  });
}

// ── EVM ──

async function goplusToken(chainId: string | undefined, address: string): Promise<any | null> {
  if (!chainId) return null;
  const j = await getJson(`https://api.gopluslabs.io/api/v1/token_security/${chainId}?contract_addresses=${address}`, 9000);
  if (j?.code !== 1) return null;
  return j.result?.[address.toLowerCase()] ?? null;
}

async function blockscoutTop(c: OtcEvmChain, token: string, supply: bigint, exclude: string[]): Promise<number | null> {
  if (!c.blockscout || supply <= 0n) return null;
  const j = await getJson(`${c.blockscout}/api/v2/tokens/${token}/holders`);
  const items: any[] | null = Array.isArray(j?.items) ? j.items : null;
  if (!items) return null;
  const skip = new Set([...DEAD, ...exclude.map((x) => x.toLowerCase())]);
  let top = 0n;
  let n = 0;
  for (const it of items) {
    const who = String(it?.address?.hash ?? it?.address ?? "").toLowerCase();
    if (skip.has(who)) continue;
    top += BigInt(String(it?.value ?? "0"));
    if (++n === 10) break;
  }
  return Number((top * 10000n) / supply) / 100;
}

async function evmRisk(c: OtcEvmChain, req: RiskRequest): Promise<Omit<RiskReport, "summary" | "at">> {
  const pc = evmClient(c);
  const addr = getAddress(req.address) as Address;
  const checks: RiskCheck[] = [];
  const code = await pc.getCode({ address: addr }).catch(() => undefined);
  if (code === undefined) {
    checks.push(unknown("contract", "contract", "Contract", "the chain's RPC did not answer", true));
    return { chain: c.key, address: addr, kind: req.kind ?? "token", symbol: null, name: null, marketPriceUsd: null, checks };
  }
  if (!code || code === "0x") {
    checks.push({ key: "contract", group: "contract", label: "Contract", status: "bad", value: "no code", detail: "This address is not a contract: there is no token here.", critical: true });
    return { chain: c.key, address: addr, kind: req.kind ?? "token", symbol: null, name: null, marketPriceUsd: null, checks };
  }
  const read = <T,>(abi: any, fn: string, args: unknown[] = []) => pc.readContract({ address: addr, abi, functionName: fn, args } as any).then((v) => v as T).catch(() => null);
  const [symbol, name, decimals, supply, owner, token0, token1] = await Promise.all([
    read<string>(ERC20_ABI, "symbol"), read<string>(ERC20_ABI, "name"), read<number>(ERC20_ABI, "decimals"), read<bigint>(ERC20_ABI, "totalSupply"),
    read<string>(ERC20_ABI, "owner"), read<string>(LP_ABI, "token0"), read<string>(LP_ABI, "token1"),
  ]);
  let kind: AssetKind = req.kind ?? "token";
  const isErc721 = await read<boolean>(NFT_ABI, "supportsInterface", ["0x80ac58cd"]);
  const isErc1155 = await read<boolean>(NFT_ABI, "supportsInterface", ["0xd9b67a26"]);
  if (!req.kind && (isErc721 || isErc1155)) kind = "nft";
  const isV3Manager = kind === "nft" && req.tokenId ? await read<readonly unknown[]>(LP_ABI, "positions", [BigInt(req.tokenId)]) : null;
  const isV2Lp = kind === "token" && !!token0 && !!token1;

  checks.push({ key: "contract", group: "contract", label: "Contract", status: "ok", value: `${Math.round((code.length - 2) / 2).toLocaleString()} bytes`, detail: "Deployed contract code found." });

  // proxy
  const proxy: ProxyProbe | null = await probeProxy({ publicClient: pc } as unknown as ChainClients, addr, code).catch(() => null);
  if (!proxy || !proxy.read) checks.push(unknown("proxy", "contract", "Upgradeable", "the node refused the proxy-slot reads"));
  else if (proxy.proxy && proxy.kind?.includes("fixed")) checks.push({ key: "proxy", group: "contract", label: "Upgradeable", status: "ok", value: "fixed clone", detail: proxy.kind ?? "" });
  else if (proxy.proxy) checks.push({ key: "proxy", group: "contract", label: "Upgradeable", status: "warn", value: proxy.kind ?? "proxy", detail: `The logic can be replaced${proxy.admin ? ` by ${proxy.admin}` : ""}: what you buy can change after the sale.`, critical: true });
  else checks.push({ key: "proxy", group: "contract", label: "Upgradeable", status: "ok", value: "no", detail: "No EIP-1967 / beacon proxy slots set." });

  // owner powers (selectors in the deployed code are evidence of an entry point, not of who may call it)
  const sel = probeSelectors(proxy?.implementation ? (await pc.getCode({ address: proxy.implementation as Address }).catch(() => code)) ?? code : code);
  const renounced = owner != null && DEAD.has(owner.toLowerCase());
  const powers = [sel.mint && "mint", sel.pause && "pause", sel.blacklist && "blacklist", sel.taxMutable && "set fees/limits", sel.upgrade && "upgrade"].filter(Boolean) as string[];
  if (renounced) checks.push({ key: "owner", group: "contract", label: "Owner powers", status: "ok", value: "renounced", detail: powers.length ? `Has ${powers.join(", ")} entry points, but owner() is the zero/dead address.` : "owner() is the zero/dead address." });
  else if (powers.length) {
    const bad = sel.mint || sel.blacklist;
    checks.push({ key: "owner", group: "contract", label: "Owner powers", status: bad ? "bad" : "warn", value: powers.join(", "), detail: `${owner ? `Owner ${owner} ` : "An admin "}may be able to ${powers.join(", ")} (functions present in the deployed code).`, critical: true });
  } else checks.push({ key: "owner", group: "contract", label: "Owner powers", status: owner ? "warn" : "ok", value: owner ? "owned, no power functions found" : "none found", detail: owner ? `Owned by ${owner}; no mint/pause/blacklist/fee setters in the code.` : "No owner and no mint/pause/blacklist/fee setters in the code." });

  let marketPriceUsd: number | null = null;
  if (kind === "token") {
    // honeypot / tax / LP lock (GoPlus, mainnets)
    const gp = await goplusToken(c.goplus, addr);
    if (!gp) checks.push(unknown("honeypot", "contract", "Honeypot / tax sim", c.goplus ? "GoPlus did not answer" : "no honeypot simulator for this chain", true));
    else {
      const hp = String(gp.is_honeypot) === "1";
      const buy = Number(gp.buy_tax || 0) * 100, sellT = Number(gp.sell_tax || 0) * 100;
      const st = hp || sellT >= 50 ? "bad" : sellT >= 10 || buy >= 10 || String(gp.cannot_sell_all) === "1" ? "warn" : "ok";
      checks.push({ key: "honeypot", group: "contract", label: "Honeypot / tax sim", status: st, value: hp ? "honeypot" : `buy ${buy.toFixed(1)}% / sell ${sellT.toFixed(1)}%`, detail: hp ? "Simulated sells fail: buyers cannot sell." : "Simulated buy and sell on its main pool (GoPlus).", critical: true });
      const lps: any[] = Array.isArray(gp.lp_holders) ? gp.lp_holders : [];
      if (!lps.length) checks.push(unknown("lplock", "liquidity", "LP lock", "no LP holder data"));
      else {
        const locked = lps.reduce((s, h) => s + (String(h.is_locked) === "1" || DEAD.has(String(h.address).toLowerCase()) ? Number(h.percent || 0) : 0), 0) * 100;
        // v3/v4 liquidity lives in position NFTs that are rarely "locked", so a low figure is a warning, not proof of a rug.
        checks.push({ key: "lplock", group: "liquidity", label: "LP lock", status: locked >= 80 ? "ok" : "warn", value: `${locked.toFixed(0)}% locked or burned`, detail: locked >= 80 ? "Most liquidity is locked or burned." : "Most of the liquidity can be withdrawn by its providers at any time (normal for v3/v4 pools, a red flag for a new token's v2 pool)." });
      }
    }
    // holders
    const top = supply ? await blockscoutTop(c, addr, supply, [c.otc?.address ?? ""]) : null;
    if (top != null) checks.push(concentrationCheck(top, 10));
    else if (gp && Array.isArray(gp.holders) && gp.holders.length) {
      const pct = gp.holders.filter((h: any) => !DEAD.has(String(h.address).toLowerCase())).slice(0, 10).reduce((s: number, h: any) => s + Number(h.percent || 0), 0) * 100;
      checks.push(concentrationCheck(pct, 10));
    } else checks.push(concentrationCheck(null, 10, supply ? "no holder source answered for this chain" : "totalSupply() did not read"));

    // liquidity + price
    let m: Market;
    if (isV2Lp) {
      m = await dexPair(c.dexscreener, addr);
      if (m.liquidityUsd != null && supply && supply > 0n) marketPriceUsd = m.liquidityUsd / (Number(supply) / 10 ** Number(decimals ?? 18));
      const [s0, s1] = await Promise.all([pc.readContract({ address: token0 as Address, abi: ERC20_ABI, functionName: "symbol" }).catch(() => "?"), pc.readContract({ address: token1 as Address, abi: ERC20_ABI, functionName: "symbol" }).catch(() => "?")]);
      checks.push({ key: "lp", group: "lp", label: "LP token", status: "ok", value: `${s0}/${s1} v2 pair`, detail: m.liquidityUsd != null ? `Pool holds $${fmtUsd(m.liquidityUsd)}; one LP token is ${marketPriceUsd != null ? `$${fmtUsd(marketPriceUsd)}` : "unpriced"}.` : "Underlying pool value not found." });
    } else {
      m = await dexMarket(c.dexscreener, addr);
      marketPriceUsd = m.priceUsd;
    }
    checks.push(m.read ? liquidityCheck(m.liquidityUsd ?? 0, "") : liquidityCheck(null, c.dexscreener ? "DexScreener did not answer" : "no market data source for this chain (testnet)"));
    if (m.read && m.liquidityUsd != null && req.saleUnits && marketPriceUsd) {
      const v = req.saleUnits * marketPriceUsd;
      checks.push({ key: "size", group: "liquidity", label: "Sale size vs liquidity", status: v > m.liquidityUsd ? "warn" : "ok", value: `$${fmtUsd(v)} vs $${fmtUsd(m.liquidityUsd)}`, detail: v > m.liquidityUsd ? "This sale is worth more than all on-chain liquidity: you could not exit it at market." : "The pools could absorb this size." });
    }
    if (req.unitPriceUsd !== undefined) checks.push(fairPriceCheck(req.unitPriceUsd ?? null, marketPriceUsd, c.dexscreener ? "no live market price" : "no market data source for this chain (testnet)"));
    if (req.lockedUnits != null) {
      const sup = supply != null && decimals != null ? Number(supply) / 10 ** Number(decimals) : null;
      checks.push(overhangCheck(sup ? (req.lockedUnits / sup) * 100 : null));
    }
  } else if (kind === "nft") {
    if (req.tokenId) {
      if (isV3Manager) {
        const liq = BigInt(String((isV3Manager as readonly unknown[])[7] ?? 0));
        checks.push({ key: "position", group: "lp", label: "LP position", status: liq > 0n ? "ok" : "bad", value: liq > 0n ? `liquidity ${liq.toString()}` : "empty", detail: liq > 0n ? "A concentrated-liquidity position with liquidity in it." : "The position holds no liquidity." });
      } else if (isErc721) {
        const o = await read<string>(NFT_ABI, "ownerOf", [BigInt(req.tokenId)]);
        checks.push(o ? { key: "token", group: "nft", label: "Token exists", status: "ok", value: `#${req.tokenId}`, detail: `Held by ${o}.` } : { key: "token", group: "nft", label: "Token exists", status: "bad", value: `#${req.tokenId}`, detail: "ownerOf() reverts: there is no such token." });
      }
    }
    checks.push(unknown("floor", "nft", "Collection floor / volume", "no keyless NFT market source for this chain"));
    if (req.unitPriceUsd !== undefined) checks.push(fairPriceCheck(null, null, "no floor price to compare with"));
  }
  return { chain: c.key, address: addr, kind, symbol: symbol ?? null, name: name ?? null, marketPriceUsd, checks };
}

// ── Solana ──

async function solRisk(c: OtcSolChain, req: RiskRequest): Promise<Omit<RiskReport, "summary" | "at">> {
  const checks: RiskCheck[] = [];
  const info = await solRpc<{ value: any }>(c, "getAccountInfo", [req.address, { encoding: "jsonParsed" }]).catch(() => null);
  const parsed = info?.value?.data?.parsed;
  if (!info) {
    checks.push(unknown("mint", "contract", "Mint account", "Solana RPC did not answer", true));
    return { chain: c.key, address: req.address, kind: req.kind ?? "token", symbol: null, name: null, marketPriceUsd: null, checks };
  }
  if (!parsed || parsed.type !== "mint") {
    checks.push({ key: "mint", group: "contract", label: "Mint account", status: "bad", value: "not a mint", detail: "This address is not an SPL token mint.", critical: true });
    return { chain: c.key, address: req.address, kind: req.kind ?? "token", symbol: null, name: null, marketPriceUsd: null, checks };
  }
  const p = parsed.info;
  const decimals = Number(p.decimals);
  const supply = BigInt(String(p.supply ?? "0"));
  const nft = decimals === 0 && supply === 1n;
  const kind: AssetKind = req.kind ?? (nft ? "nft" : "token");
  const t22 = info.value.owner === "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
  checks.push({ key: "mint", group: "contract", label: "Mint account", status: "ok", value: t22 ? "Token-2022" : "SPL Token", detail: `Decimals ${decimals}, supply ${supply.toString()} base units.` });
  checks.push(p.mintAuthority
    ? { key: "mintauth", group: "contract", label: "Mint authority", status: nft ? "warn" : "bad", value: "active", detail: `${p.mintAuthority} can mint more supply at any time.`, critical: true }
    : { key: "mintauth", group: "contract", label: "Mint authority", status: "ok", value: "revoked", detail: "No one can mint more." });
  checks.push(p.freezeAuthority
    ? { key: "freeze", group: "contract", label: "Freeze authority", status: "bad", value: "active", detail: `${p.freezeAuthority} can freeze any holder's tokens (a honeypot switch).`, critical: true }
    : { key: "freeze", group: "contract", label: "Freeze authority", status: "ok", value: "revoked", detail: "No one can freeze holders." });
  if (t22) {
    const ext: any[] = Array.isArray(p.extensions) ? p.extensions : [];
    const names = ext.map((e) => String(e.extension));
    const fee = ext.find((e) => e.extension === "transferFeeConfig");
    const bps = fee ? Number(fee.state?.newerTransferFee?.transferFeeBasisPoints ?? 0) : 0;
    const bad = names.filter((n) => ["permanentDelegate", "transferHook", "nonTransferable", "defaultAccountState"].includes(n));
    checks.push({ key: "ext", group: "contract", label: "Token-2022 extensions", status: bad.length ? "bad" : bps >= 1000 ? "bad" : bps > 0 ? "warn" : "ok", value: names.length ? names.join(", ") : "none", detail: bad.length ? `${bad.join(", ")}: someone can move, block or freeze holders' tokens, or the desk cannot transfer it.` : bps ? `A ${bps / 100}% transfer fee is taken on every move.` : "No risky extensions.", critical: true });
  }
  const largest = await solRpc<{ value: { address: string; amount: string }[] }>(c, "getTokenLargestAccounts", [req.address]).catch(() => null);
  if (largest && supply > 0n && !nft) {
    const top = largest.value.slice(0, 10).reduce((s, x) => s + BigInt(x.amount), 0n);
    const ch = concentrationCheck(Number((top * 10000n) / supply) / 100, 10);
    ch.detail += " (top token accounts, which include pool vaults)";
    checks.push(ch);
  } else if (!nft) checks.push(concentrationCheck(null, 10, "the RPC refused getTokenLargestAccounts"));

  let marketPriceUsd: number | null = null;
  let symbol: string | null = null;
  let name: string | null = null;
  if (!nft) {
    const m = await dexMarket(c.dexscreener, req.address);
    marketPriceUsd = m.priceUsd;
    symbol = m.symbol ?? null;
    name = m.name ?? null;
    checks.push(m.read ? liquidityCheck(m.liquidityUsd ?? 0) : liquidityCheck(null, c.dexscreener ? "DexScreener did not answer" : "no market data on devnet"));
    if (c.dexscreener) {
      const rc = await getJson(`https://api.rugcheck.xyz/v1/tokens/${req.address}/report/summary`);
      if (!rc || !Array.isArray(rc.risks)) checks.push(unknown("rugcheck", "contract", "RugCheck report", "RugCheck did not answer"));
      else {
        const lv = rc.risks.map((r: any) => String(r.level));
        const st = lv.includes("danger") ? "bad" : lv.includes("warn") ? "warn" : "ok";
        checks.push({ key: "rugcheck", group: "contract", label: "RugCheck report", status: st, value: rc.risks.length ? rc.risks.slice(0, 3).map((r: any) => r.name).join(", ") : "no risks", detail: `RugCheck score ${rc.score_normalised ?? "?"}; LP locked ${Number(rc.lpLockedPct ?? 0).toFixed(0)}%.` });
      }
    }
    if (req.unitPriceUsd !== undefined) checks.push(fairPriceCheck(req.unitPriceUsd ?? null, marketPriceUsd, c.dexscreener ? "no live market price" : "no market data on devnet"));
    if (req.lockedUnits != null) checks.push(overhangCheck(supply > 0n ? (req.lockedUnits / (Number(supply) / 10 ** decimals)) * 100 : null));
  } else {
    checks.push(unknown("floor", "nft", "Collection floor / volume", "no keyless Solana NFT floor source wired"));
  }
  return { chain: c.key, address: req.address, kind, symbol, name, marketPriceUsd, checks };
}

const riskMemo = memo<RiskReport>(60_000);

export function analyze(req: RiskRequest): Promise<RiskReport> {
  const c = otcChain(req.chain);
  if (!c) throw new Error("unknown chain");
  if (c.family === "evm" ? !isAddress(req.address) : !isSolAddress(req.address)) throw new Error("not an address on this chain");
  const key = JSON.stringify(req);
  return riskMemo(key, async () => {
    const r = c.family === "evm" ? await evmRisk(c, req) : await solRisk(c, req);
    return { ...r, summary: summarize(r.checks), at: Date.now() };
  });
}

// ── listings ──

const nativeSymbol = (c: { family: string; native?: { symbol: string } }) => (c.family === "evm" ? c.native!.symbol : "SOL");

/** USD per whole asset unit implied by a listing, or null when the pay asset is unpriced. */
export async function listingUnitUsd(l: OtcListingView): Promise<number | null> {
  const c = otcChain(l.chain);
  if (!c) return null;
  const payDec = l.payMeta.decimals ?? 18;
  const isNative = l.payToken === SOL_PAY || /^0x0{40}$/i.test(l.payToken);
  // $1 only for a VERIFIED stablecoin address (a token merely named "USDC" is priced like any other);
  // any other pay token at its live market price, else unpriced.
  const payUsd = isNative
    ? (c.family === "evm" && c.nativeUsd) || (await nativeUsd())[nativeSymbol(c as never)] || null
    : stableOf(c, l.payToken) ? 1 : (await dexMarket(c.dexscreener, l.payToken)).priceUsd;
  if (!payUsd) return null;
  const price = Number(l.price) / 10 ** payDec;
  const units = l.kind === "ERC20" || l.kind === "SPL" ? Number(l.totalTokens || l.total) / 10 ** (l.assetMeta?.decimals ?? 0) : Number(l.total);
  return units > 0 ? (price * payUsd) / units : null;
}

export async function analyzeListing(chain: string, id: string): Promise<{ listing: OtcListingView; report: RiskReport } | null> {
  const c = otcChain(chain);
  if (!c) return null;
  const all = c.family === "evm" ? await evmListings(c) : await solListings(c);
  const l = all.find((x) => x.id === id);
  if (!l) return null;
  const tokenLike = l.kind === "ERC20" || l.kind === "SPL";
  const pos = l.position;
  const address = l.kind === "VEST" || l.kind === "SPL-VEST" ? pos?.token ?? l.asset : l.kind === "LOCK" ? getAddress("0x" + BigInt(l.assetId).toString(16).padStart(40, "0")) : l.asset;
  const dec = (tokenLike ? l.assetMeta?.decimals : pos?.meta?.decimals) ?? 0;
  const lockedUnits = l.vest && tokenLike ? Number(l.remainingTokens) / 10 ** dec : pos ? Number(pos.remainingTokens) / 10 ** dec : null;
  const unit = tokenLike ? await listingUnitUsd(l) : null;
  const report = await analyze({
    chain, address,
    kind: tokenLike || l.kind === "VEST" || l.kind === "SPL-VEST" || l.kind === "LOCK" ? "token" : "nft",
    tokenId: l.kind === "ERC721" || l.kind === "ERC1155" ? l.assetId : undefined,
    unitPriceUsd: tokenLike ? unit : l.kind === "ERC721" || l.kind === "ERC1155" ? null : undefined,
    lockedUnits,
    saleUnits: tokenLike ? Number(l.remainingTokens) / 10 ** dec : null,
  });
  return { listing: l, report };
}
