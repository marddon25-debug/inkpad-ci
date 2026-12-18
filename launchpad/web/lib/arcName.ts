// Arc Name Service (.arc) — self-contained resolver for host apps. viem-only, no extra deps.
// Drop this file into an app (e.g. src/lib/arcName.ts) and use `useArcName(addr, chainId)` or
// `lookupArcName(addr, chainId)`. Forward-verified (a reverse name must resolve back to the
// address). Network-aware: returns null where ArcNS isn't deployed, so it never breaks a UI.
// Source of truth: pushapp/arcns/sdk (@arcns/sdk). Keep addresses in sync with
// pushapp/arcns/contracts/deploy + docs/DEPLOYMENTS.md.
import {
  createPublicClient,
  http,
  getAddress,
  keccak256,
  stringToBytes,
  toHex,
  concatHex,
  decodeAbiParameters,
  encodeFunctionData,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { useEffect, useState } from "react";

// ---- deployments (add Arc mainnet 5042 here once ArcNS ships there) ----
interface Dep { rpcUrls: string[]; universalResolver: Address }
export const ARCNS: Record<number, Dep> = {
  5042002: {
    rpcUrls: [
      "https://rpc.drpc.testnet.arc.io",
      "https://rpc.quicknode.testnet.arc.io",
      "https://rpc.testnet.arc.io",
    ],
    universalResolver: "0xE733F9572B9601E00c0df04E59CDa1dBC10C9d11" as Address,
  },
};

const UR_ABI = [
  { type: "function", name: "resolve", stateMutability: "view", inputs: [{ name: "name", type: "bytes" }, { name: "data", type: "bytes" }], outputs: [{ type: "bytes" }, { type: "address" }] },
  { type: "function", name: "reverse", stateMutability: "view", inputs: [{ name: "addr", type: "address" }], outputs: [{ name: "name", type: "string" }, { name: "resolver", type: "address" }] },
] as const;
const RESOLVER_ABI = [
  { type: "function", name: "addr", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }], outputs: [{ type: "address" }] },
  { type: "function", name: "text", stateMutability: "view", inputs: [{ name: "node", type: "bytes32" }, { name: "key", type: "string" }], outputs: [{ type: "string" }] },
] as const;

const ZERO = "0x0000000000000000000000000000000000000000000000000000000000000000" as Hex;
function namehash(name: string): Hex {
  let node = ZERO;
  if (name) for (const l of name.split(".").reverse()) node = keccak256(concatHex([node, keccak256(stringToBytes(l))]));
  return node;
}
function dnsEncode(name: string): Hex {
  const out: number[] = [];
  for (const l of name.split(".").filter(Boolean)) { const b = stringToBytes(l); out.push(b.length, ...b); }
  out.push(0);
  return toHex(Uint8Array.from(out));
}

const clients = new Map<number, PublicClient>();
function clientFor(chainId: number): PublicClient | null {
  const d = ARCNS[chainId];
  if (!d) return null;
  let c = clients.get(chainId);
  if (!c) { c = createPublicClient({ transport: http(d.rpcUrls[0]) }); clients.set(chainId, c); }
  return c;
}

export interface ArcProfile { name: string | null; avatar: string | null }
interface Entry extends ArcProfile { ts: number }
const cache = new Map<string, Entry>();
const POS = 5 * 60_000, NEG = 60_000;

async function resolveAddr(c: PublicClient, ur: Address, name: string): Promise<Address | null> {
  try {
    const [res] = (await c.readContract({ address: ur, abi: UR_ABI, functionName: "resolve",
      args: [dnsEncode(name), encodeFunctionData({ abi: RESOLVER_ABI, functionName: "addr", args: [namehash(name)] })] })) as [Hex, Address];
    if (!res || res === "0x") return null;
    const [a] = decodeAbiParameters([{ type: "address" }], res);
    return a === "0x0000000000000000000000000000000000000000" ? null : getAddress(a);
  } catch { return null; }
}

/** Address -> forward-verified `.arc` primary name (+ avatar) on the given Arc chain. Never throws. */
export async function lookupArcName(address: Address | string, chainId: number): Promise<ArcProfile> {
  let addr: Address;
  try { addr = getAddress(address); } catch { return { name: null, avatar: null }; }
  const key = `${chainId}:${addr}`, now = Date.now(), hit = cache.get(key);
  if (hit && now - hit.ts < (hit.name ? POS : NEG)) return { name: hit.name, avatar: hit.avatar };
  const d = ARCNS[chainId], c = clientFor(chainId);
  if (!d || !c) { cache.set(key, { name: null, avatar: null, ts: now }); return { name: null, avatar: null }; }
  try {
    const [name] = (await c.readContract({ address: d.universalResolver, abi: UR_ABI, functionName: "reverse", args: [addr] })) as [string, Address];
    if (!name) { cache.set(key, { name: null, avatar: null, ts: now }); return { name: null, avatar: null }; }
    const fwd = await resolveAddr(c, d.universalResolver, name);
    if (!fwd || getAddress(fwd) !== addr) { cache.set(key, { name: null, avatar: null, ts: now }); return { name: null, avatar: null }; }
    let avatar: string | null = null;
    try {
      const resolver = (await c.readContract({ address: d.universalResolver, abi: UR_ABI, functionName: "resolve",
        args: [dnsEncode(name), encodeFunctionData({ abi: RESOLVER_ABI, functionName: "text", args: [namehash(name), "avatar"] })] })) as [Hex, Address];
      const [v] = decodeAbiParameters([{ type: "string" }], resolver[0]); avatar = v || null;
    } catch {}
    cache.set(key, { name, avatar, ts: now });
    return { name, avatar };
  } catch { cache.set(key, { name: null, avatar: null, ts: now }); return { name: null, avatar: null }; }
}

export async function lookupArcNames(addresses: (Address | string)[], chainId: number): Promise<Record<string, ArcProfile>> {
  const uniq = Array.from(new Set(addresses.map((a) => String(a).toLowerCase())));
  const out: Record<string, ArcProfile> = {};
  await Promise.all(uniq.map(async (a) => { out[a] = await lookupArcName(a, chainId); }));
  return out;
}

export function shortAddr(a?: string | null, name?: string | null): string {
  if (name) return name;
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : "";
}

/** React: resolve an address to its `.arc` name (+ avatar). Safe with null address / unsupported chain. */
export function useArcName(address: Address | string | null | undefined, chainId: number): ArcProfile & { loading: boolean } {
  const [s, setS] = useState<ArcProfile & { loading: boolean }>({ name: null, avatar: null, loading: !!address });
  useEffect(() => {
    let alive = true;
    if (!address) { setS({ name: null, avatar: null, loading: false }); return; }
    setS((p) => ({ ...p, loading: true }));
    lookupArcName(address, chainId).then((p) => { if (alive) setS({ ...p, loading: false }); });
    return () => { alive = false; };
  }, [address, chainId]);
  return s;
}

/** React batch: map of lowercased address -> profile. */
export function useArcNames(addresses: (Address | string)[], chainId: number): { profiles: Record<string, ArcProfile>; loading: boolean } {
  const [profiles, setProfiles] = useState<Record<string, ArcProfile>>({});
  const [loading, setLoading] = useState(addresses.length > 0);
  const k = addresses.map((a) => String(a).toLowerCase()).sort().join(",");
  useEffect(() => {
    let alive = true;
    if (!addresses.length) { setProfiles({}); setLoading(false); return; }
    setLoading(true);
    lookupArcNames(addresses, chainId).then((p) => { if (alive) { setProfiles(p); setLoading(false); } });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [k, chainId]);
  return { profiles, loading };
}
