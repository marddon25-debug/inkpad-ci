import "server-only";
// Logos for the OTC desk: native coins, verified stables, any token and NFT.
//
// A brand mark is only ever attached by ADDRESS, never by symbol: anyone can mint a token called
// "USDC", and a fake must not wear Circle's logo on a desk where people pay real money. So:
//   native coin / configured stablecoin address -> its brand mark (lib/pairLogos symbol table)
//   lib/generated/pairLogos.json (CoinGecko token lists, by address)
//   the token's OWN metadata: Solana Metaplex / Token-2022 metadata, an NFT's tokenURI image
//   DexScreener's token image, then Trust Wallet's asset repo (mainnets)
// Anything else returns "" and the UI draws its generated avatar.
import { getAddress, type Address } from "viem";
import { getAddressEncoder, getProgramDerivedAddress, address as kitAddress } from "@solana/kit";
import generated from "@/lib/generated/pairLogos.json";
import { pairLogo } from "@/lib/pairLogos";
import { stableOf, type OtcEvmChain, type OtcSolChain } from "@/lib/otc/config";
import { SOL_PAY } from "@/lib/otc/solLayout";
import { memo } from "./memo";

const BY_ADDRESS = (generated as { chains: Record<string, Record<string, { logo: string }>> }).chains;
const TRUST: Record<string, string> = { ethereum: "ethereum", base: "base", bsc: "smartchain", arbitrum: "arbitrum" };
const METAPLEX = "metaqbxxUerdq28cj1RbAWkYQm3ybzjb6a8bt518x1s";
const logoMemo = memo<string>(6 * 3600_000);
const jsonMemo = memo<unknown>(6 * 3600_000);

async function fetchJson(url: string, ms = 6000): Promise<any | null> {
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(ms), headers: { accept: "application/json" }, cache: "no-store" });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  }
}

/** ipfs:// and ar:// to public https gateways; anything not https (or a data: image) is dropped. */
export function httpsImage(u: unknown): string {
  let s = String(u ?? "").trim();
  if (!s) return "";
  if (s.startsWith("ipfs://")) s = `https://ipfs.io/ipfs/${s.slice(7).replace(/^ipfs\//, "")}`;
  else if (s.startsWith("ar://")) s = `https://arweave.net/${s.slice(5)}`;
  if (/^data:image\/(png|jpe?g|gif|webp|svg\+xml)[;,]/i.test(s)) return s.length < 400_000 ? s : "";
  return /^https:\/\/[^\s"'<>]+$/i.test(s) ? s : "";
}

/** A metadata JSON's image (handles data:application/json URIs and ipfs://). */
async function imageFromMetadataUri(uri: string): Promise<string> {
  const u = uri.trim();
  if (!u) return "";
  if (u.startsWith("data:application/json")) {
    try {
      const body = u.includes(";base64,") ? Buffer.from(u.split(";base64,")[1], "base64").toString("utf8") : decodeURIComponent(u.split(",")[1] ?? "");
      return httpsImage(JSON.parse(body)?.image);
    } catch {
      return "";
    }
  }
  const url = httpsImage(u);
  if (!url || url.startsWith("data:")) return "";
  const j = (await jsonMemo(url, () => fetchJson(url))) as { image?: string; image_url?: string } | null;
  return httpsImage(j?.image ?? j?.image_url);
}

async function exists(url: string): Promise<boolean> {
  try {
    const r = await fetch(url, { method: "HEAD", signal: AbortSignal.timeout(4000), cache: "no-store" });
    return r.ok;
  } catch {
    return false;
  }
}

async function dexImage(slug: string | undefined, address: string): Promise<string> {
  if (!slug) return "";
  const j = await fetchJson(`https://api.dexscreener.com/tokens/v1/${slug}/${address}`);
  if (!Array.isArray(j)) return "";
  const a = address.toLowerCase();
  const hit = j.find((p: any) => String(p?.baseToken?.address ?? "").toLowerCase() === a && p?.info?.imageUrl);
  return httpsImage(hit?.info?.imageUrl);
}

/** Logo for an ERC-20 (or the native coin, address 0x0). */
export function evmTokenLogo(c: OtcEvmChain, address: string): Promise<string> {
  if (/^0x0{40}$/i.test(address)) return Promise.resolve(pairLogo(c.native.symbol));
  const st = stableOf(c, address);
  if (st) return Promise.resolve(pairLogo(st.symbol));
  return logoMemo(`evm:${c.key}:${address.toLowerCase()}`, async () => {
    const byAddr = c.logoKey ? BY_ADDRESS[c.logoKey]?.[address.toLowerCase()]?.logo : "";
    if (byAddr) return byAddr;
    const dex = await dexImage(c.dexscreener, address);
    if (dex) return dex;
    const slug = TRUST[c.key];
    if (slug) {
      const url = `https://raw.githubusercontent.com/trustwallet/assets/master/blockchains/${slug}/assets/${getAddress(address)}/logo.png`;
      if (await exists(url)) return url;
    }
    return "";
  });
}

/** An NFT's own image: ERC-721 tokenURI(id) / ERC-1155 uri(id) -> metadata JSON -> image. */
export function evmNftImage(c: OtcEvmChain, read: (fn: "tokenURI" | "uri", id: bigint) => Promise<string | null>, collection: string, id: string): Promise<string> {
  return logoMemo(`nft:${c.key}:${collection.toLowerCase()}:${id}`, async () => {
    const n = BigInt(id);
    let uri = (await read("tokenURI", n)) ?? (await read("uri", n)) ?? "";
    // ERC-1155 {id} substitution: lowercase hex, 64 chars
    if (uri.includes("{id}")) uri = uri.replace("{id}", n.toString(16).padStart(64, "0"));
    return uri ? imageFromMetadataUri(uri) : "";
  });
}

const enc = getAddressEncoder();

function borshStr(b: Uint8Array, o: number): [string, number] {
  if (o + 4 > b.length) return ["", b.length];
  const len = new DataView(b.buffer, b.byteOffset + o, 4).getUint32(0, true);
  const end = Math.min(b.length, o + 4 + len);
  return [Buffer.from(b.slice(o + 4, end)).toString("utf8").replace(/\0+$/g, "").trim(), end];
}

export interface SolMeta { name: string; symbol: string; uri: string }

/** Token-2022 TokenMetadata extension (type 19) inside the mint account, if any. */
export function token2022Metadata(mintData: Uint8Array): SolMeta | null {
  let i = 166;
  while (mintData.length > 166 && i + 4 <= mintData.length) {
    const t = mintData[i] | (mintData[i + 1] << 8);
    const l = mintData[i + 2] | (mintData[i + 3] << 8);
    if (t === 0) break;
    if (t === 19) {
      const v = mintData.slice(i + 4, i + 4 + l);
      let o = 64; // update authority + mint
      const [name, o1] = borshStr(v, o); o = o1;
      const [symbol, o2] = borshStr(v, o); o = o2;
      const [uri] = borshStr(v, o);
      return { name, symbol, uri };
    }
    i += 4 + l;
  }
  return null;
}

/** Metaplex token metadata (legacy SPL mints and most NFTs). */
export async function metaplexMetadata(rpc: (method: string, params: unknown[]) => Promise<any>, mint: string): Promise<SolMeta | null> {
  try {
    const [pda] = await getProgramDerivedAddress({ programAddress: kitAddress(METAPLEX), seeds: ["metadata", enc.encode(kitAddress(METAPLEX)), enc.encode(kitAddress(mint))] });
    const r = await rpc("getAccountInfo", [pda, { encoding: "base64" }]);
    if (!r?.value) return null;
    const b = Uint8Array.from(Buffer.from(r.value.data[0], "base64"));
    let o = 1 + 32 + 32;
    const [name, o1] = borshStr(b, o); o = o1;
    const [symbol, o2] = borshStr(b, o); o = o2;
    const [uri] = borshStr(b, o);
    return { name, symbol, uri };
  } catch {
    return null;
  }
}

/** Logo for a Solana mint (or SOL itself). `meta` is the mint's own metadata when already read. */
export function solTokenLogo(c: OtcSolChain, mint: string, meta: SolMeta | null): Promise<string> {
  if (mint === SOL_PAY) return Promise.resolve(pairLogo("SOL"));
  const st = (c.stables ?? []).find((s) => s.address === mint);
  if (st) return Promise.resolve(pairLogo(st.symbol));
  return logoMemo(`sol:${c.key}:${mint}`, async () => {
    if (meta?.uri) {
      const img = await imageFromMetadataUri(meta.uri);
      if (img) return img;
    }
    return dexImage(c.dexscreener, mint);
  });
}

export type { Address };
