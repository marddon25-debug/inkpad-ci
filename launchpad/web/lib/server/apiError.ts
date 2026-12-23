import { NextResponse } from "next/server";
import { nodeAway } from "./chainAnswer";

/**
 * Read + parse a JSON request body with a hard byte cap. Route handlers (unlike
 * Server Actions) don't enforce a body limit, so an unbounded req.json() is a
 * memory-DoS vector. Reads the raw text, rejects oversized bodies, then parses.
 */
export async function readJsonCapped(req: Request, maxBytes = 8192): Promise<any> {
  const text = await readTextCapped(req, maxBytes);
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    // A truncated/mangled body is the CALLER's problem - matching the 413 path below,
    // it carries a status so apiFail answers 4xx instead of logging a server error.
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
}

/** The raw body as text, with the same hard byte cap (throws status 413 past it, before buffering the rest). */
export async function readTextCapped(req: Request, maxBytes: number): Promise<string> {
  const tooBig = () => Object.assign(new Error("payload too large"), { status: 413 });
  const len = Number(req.headers.get("content-length") ?? 0);
  if (len > maxBytes) throw tooBig();
  // Stream the body and abort the moment the cumulative BYTE count passes the cap -
  // content-length is client-supplied and chunked bodies omit it, so buffering first
  // and checking after would still be a memory-DoS vector.
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw tooBig();
    }
    chunks.push(value);
  }
  if (total === 0) return "";
  const buf = new Uint8Array(total);
  let off = 0;
  for (const ch of chunks) {
    buf.set(ch, off);
    off += ch.byteLength;
  }
  return new TextDecoder().decode(buf);
}

/** How many proxies we sit behind (Vercel/nginx = 1). The Nth entry FROM THE RIGHT of the
 *  XFF chain is the peer the outermost hop we control actually saw; everything to its left
 *  was supplied by the caller. */
const PROXY_HOPS = Math.max(1, Math.trunc(Number(process.env.TRUSTED_PROXY_HOPS ?? 1)) || 1);

/**
 * Best-effort caller IP from proxy headers (for lightweight rate limiting).
 *
 * x-real-ip FIRST because our proxy overwrites it, so a client cannot forge it. XFF is
 * APPEND-only: the LEFTMOST entry is whatever the caller typed, so reading it (the previous
 * behaviour) handed every request a fresh rate-limit bucket just by rotating the header -
 * one host could then drive unbounded Sourcify recompiles and RPC-amplifying calls.
 */
export function callerIp(req: Request): string {
  // ON VERCEL the platform writes X-Forwarded-For itself, over anything the caller sent
  // (https://vercel.com/docs/headers/request-headers); CF-Connecting-IP there is only what the caller typed, so it was a
  // fresh budget per request, and everyone without it shared one.
  if (process.env.VERCEL) {
    const seen = (req.headers.get("x-forwarded-for") ?? "").split(",")[0].trim();
    return ipBucket((seen || "local").slice(0, 64));
  }
  // CLOUDFLARE FIRST (audit 2026-12-07 HIGH-3): Cloudflare overwrites any client-sent CF-Connecting-IP with the peer
  // it saw. The self-host (127.0.0.1 behind the Cloudflare tunnel) is reachable ONLY through Cloudflare, so there the
  // header is always Cloudflare's. On Fly the machine is also reachable directly (*.fly.dev), so the header counts only
  // when the hop Fly saw (Fly-Client-IP) is a Cloudflare edge address.
  // (INK Launcher behind a proxy of its own, TRUSTED_PROXY_HEADERS=1: that one passes on what a caller typed here)
  const typed = (process.env.NEXT_PUBLIC_CHAINS ?? "").trim() === "ink-mainnet" && process.env.TRUSTED_PROXY_HEADERS === "1" && !process.env.FLY_APP_NAME;
  const cf = typed ? undefined : req.headers.get("cf-connecting-ip")?.trim();
  const fly = process.env.FLY_APP_NAME ? req.headers.get("fly-client-ip")?.trim() : undefined;
  if (cf && (!process.env.FLY_APP_NAME || (fly && isCloudflareIp(fly)))) return ipBucket(cf.slice(0, 64));
  // ON FLY, Fly-Client-IP next: Fly's proxy REPLACES a client-sent Fly-Client-IP but passes a
  // client-sent X-Real-IP through untouched (measured 2026-10-16, audit C-1), so there x-real-ip
  // was a free fresh rate-limit bucket per request. FLY_APP_NAME is set by Fly on every machine.
  if (fly) return ipBucket(fly.slice(0, 64));
  // Off Fly and not via Cloudflare: X-Real-IP / X-Forwarded-For are whatever the caller typed (the Cloudflare tunnel
  // passes them through untouched), so they are trusted only when a proxy that sets them is configured
  // (TRUSTED_PROXY_HEADERS=1), or outside production (local dev, tests). Otherwise one shared bucket.
  if (!process.env.FLY_APP_NAME && !trustProxyHeaders()) return "local";
  const real = process.env.FLY_APP_NAME ? undefined : req.headers.get("x-real-ip")?.trim();
  if (real) return ipBucket(real.slice(0, 64));
  const parts = (req.headers.get("x-forwarded-for") ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  // A short chain means fewer hops than configured - take the leftmost we have rather than
  // undefined; it is still no worse than the old behaviour.
  const peer = parts[parts.length - PROXY_HOPS] ?? parts[0];
  return ipBucket((peer || "local").slice(0, 64));
}

const trustProxyHeaders = () => process.env.TRUSTED_PROXY_HEADERS === "1" || process.env.NODE_ENV !== "production";

// Cloudflare's published edge ranges (https://www.cloudflare.com/ips/, 2026-12).
const CF_V4 = ["173.245.48.0/20", "103.21.244.0/22", "103.22.200.0/22", "103.31.4.0/22", "141.101.64.0/18", "108.162.192.0/18", "190.93.240.0/20", "188.114.96.0/20", "197.234.240.0/22", "198.41.128.0/17", "162.158.0.0/15", "104.16.0.0/13", "104.24.0.0/14", "172.64.0.0/13", "131.0.72.0/22"];
const CF_V6 = ["2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32"];
const v4 = (s: string): number | null => {
  const p = s.split(".");
  if (p.length !== 4 || !p.every((x) => /^\d{1,3}$/.test(x) && Number(x) < 256)) return null;
  return p.reduce((a, x) => a * 256 + Number(x), 0);
};
const v6 = (s: string): bigint | null => {
  if (!/^[0-9a-f:]+$/i.test(s)) return null;
  const [head, tail, extra] = s.split("::");
  if (extra !== undefined) return null;
  const h = head ? head.split(":") : [], t = tail ? tail.split(":") : [];
  const full = tail === undefined ? h : [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t];
  if (full.length !== 8 || !full.every((x) => /^[0-9a-f]{1,4}$/i.test(x))) return null;
  return full.reduce((a, x) => (a << 16n) | BigInt(parseInt(x, 16)), 0n);
};
/** Whether `ip` is one of Cloudflare's edge addresses. */
export function isCloudflareIp(ip: string): boolean {
  const s = ip.trim().toLowerCase().replace(/^::ffff:(?=\d+\.)/, "");
  const a = v4(s);
  if (a !== null) return CF_V4.some((c) => { const [n, b] = c.split("/"); const m = 2 ** (32 - Number(b)); return Math.floor(a / m) === Math.floor(v4(n)! / m); });
  const x = v6(s);
  if (x === null) return false;
  return CF_V6.some((c) => { const [n, b] = c.split("/"); const sh = BigInt(128 - Number(b)); return x >> sh === v6(n)! >> sh; });
}

/** IPv6 callers are bucketed by their /64: one subscriber is handed a whole /64, so keying the
 *  full address gave a single host 2^64 fresh rate-limit buckets. IPv4 (and anything else) as is. */
export function ipBucket(ip: string): string {
  const s = ip.replace(/^\[|\](:\d+)?$/g, "").split("%")[0].toLowerCase();
  if (!s.includes(":") || !/^[0-9a-f:.]+$/.test(s)) return ip;
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/.test(s)) return s.slice(7); // IPv4-mapped
  const [head, tail = ""] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  if (t.some((x) => x.includes(".")) || h.length + t.length > 8) return ip;
  const full = s.includes("::") ? [...h, ...Array(8 - h.length - t.length).fill("0"), ...t] : h;
  if (full.length !== 8) return ip;
  return full.slice(0, 4).map((x) => (parseInt(x || "0", 16) || 0).toString(16)).join(":") + "::/64";
}

/**
 * Consistent API error responses that don't leak infra detail.
 * - 4xx (author-controlled validation) → surface the message (safe).
 * - 5xx (viem/RPC/internal) → log server-side, return a generic message so we
 *   don't leak RPC URLs, addresses, revert data, or node versions to callers.
 */
export function apiFail(scope: string, e: any, extra: Record<string, unknown> = {}) {
  // A chain node that did not answer is "come back in a moment". Its own error carries ITS status (a 429, a 403) and its
  // address and question in the text: read as ours, the caller was told off for the node's quota and shown all of it.
  const status = nodeAway(e) ? 503 : Number.isInteger(e?.status) ? (e.status as number) : 500;
  if (status >= 500) {
    // Viem errors contain the full ABI, RPC body and nested stack at every cause. Logging the
    // object produced multi-page server logs for a routine 429. Production keeps the useful
    // operational facts; development retains the full object for diagnosis.
    if (process.env.NODE_ENV === "production") {
      const cause = e?.cause?.cause ?? e?.cause;
      console.error(`[api] ${scope} failed`, {
        name: String(e?.name ?? "Error"),
        message: String(e?.shortMessage ?? e?.message ?? `${scope} failed`).slice(0, 300),
        code: cause?.code ?? e?.code,
        status: cause?.status ?? e?.status,
        // What actually failed under a wrapped "couldn't reach ..." (a node's HTTP 429, a timeout).
        ...(cause && cause !== e && cause.message ? { cause: String(cause.message).slice(0, 200) } : {}),
      });
    } else {
      console.error(`[api] ${scope} failed:`, e);
    }
  }
  // A 5xx message is hidden (it may carry internals) unless the thrower marked it `expose`.
  const error = status < 500 || e?.expose === true ? String(e?.message ?? `${scope} failed`) : `${scope} failed`;
  return NextResponse.json({ error, ...extra }, { status });
}
