// SERVER-SIDE OUTBOUND NETWORKING: one undici Agent behind every server `fetch` (viem's JSON-RPC
// transport included), installed once per process by instrumentation.ts.
//
// Node-only (node:dns, undici). Deliberately NOT `import "server-only"`: instrumentation.ts is not
// compiled under the react-server condition, where that guard is a no-op, so it would throw there.
//
// WHY, MEASURED ON PRODUCTION (Fly app starkpad-fun, cdg, 2026-10-16):
//
//  1. THE SHARED IPv4 EGRESS IS RATE-LIMITED BY OTHER PEOPLE'S TRAFFIC. A Fly machine without a
//     static egress IP leaves over IPv4 through a NAT address it shares with other tenants
//     (167.88.159.80 here), and over IPv6 from its own address. rpc.mainnet.arc.io (Cloudflare)
//     rate-limits per IP and answers HTTP 429 {"code":-32005,"message":"rate limit exceeded"} to
//     eth_getBalance / eth_call - never to eth_blockNumber, which is why 30/30 blockNumber probes
//     looked healthy. Same process, same minute, one call every 150 ms:
//        IPv4: 200 200 429 429 429 429 200 200 429 429   (10 of 20 throttled)
//        IPv6: 200 200 200 200 200 200 200 200 200 200   ( 0 of 20 throttled)
//     A cold 10-request burst over IPv4 came back 10/10 429; over IPv6 a 20-request burst was
//     20/20 200 and only a 40-request burst saw any 429. viem retries a 429 three times with
//     150/300/600 ms backoff, so every leg of /api/wallet failed together after ~3.4 s and the
//     route answered unread ['native','base','holdings'].
//     Fix: on Fly, resolve AAAA first so connections leave from the machine's own IPv6; Node's
//     happy-eyeballs (`autoSelectFamily`) still falls back to IPv4 after 250 ms for a host whose
//     IPv6 path is broken, and a host with no AAAA record is unaffected.
//
//  2. NO DNS CACHE. Node resolves through getaddrinfo on the 4-thread libuv pool, uncached, once
//     per new connection. 60 parallel lookups of 10 hosts took 450 ms on the machine (8 ms for
//     one); the 30-chain discover/board fan-out queues behind that on every cold socket.
//     Fix: a per-host cache (fresh 60 s, served stale up to 10 min while refreshing, single-
//     flight), so a fan-out costs one lookup per host per minute.
//
//  3. NO PER-HOST LIMIT. A fan-out could open as many sockets to one RPC as it had calls in
//     flight (30 distinct sockets to the Arc RPC in 20 s at idle), each a new TLS handshake and
//     each another chance at a per-IP limit. Fix: `connections` per origin (excess requests
//     queue inside undici, they are not refused) and keep-alive long enough to span a poll.
import dns, { type LookupAddress } from "node:dns";
import { Agent, setGlobalDispatcher } from "undici";

type Family = 4 | 6;
type LookupCallback = (err: NodeJS.ErrnoException | null, address?: string | LookupAddress[], family?: number) => void;

export interface CachedLookupOptions {
  /** Serve from cache below this age (ms). */
  freshMs?: number;
  /** Past fresh but below this, serve the cached answer and re-resolve behind it (ms). */
  staleMs?: number;
  /** Order IPv6 addresses ahead of IPv4 (the family happy-eyeballs tries first). */
  preferIpv6?: boolean;
  /** Hosts reached over IPv4 only (when they have an A record), whatever preferIpv6 says. */
  ipv4Hosts?: RegExp;
  /** Most hosts remembered; the oldest by resolve time go first. */
  max?: number;
  /** Injected for tests. Default: getaddrinfo with ADDRCONFIG, as net.connect itself does. */
  resolve?: (host: string) => Promise<LookupAddress[]>;
  now?: () => number;
}

/** KyberSwap throttles Fly's IPv6 egress: from the machine, its routes API answered 429 "Forbidden" 5 of 6 times over
 *  IPv6 and 6 of 6 OK over IPv4 (2026-11-07), so instant Uni-stock quotes failed ~85% of the time (audit R5UI-1). */
export const DEFAULT_IPV4_HOSTS = /(^|\.)kyberswap\.com$/i;

const notFound = (host: string): NodeJS.ErrnoException =>
  Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: "ENOTFOUND", hostname: host });

/**
 * A `lookup` for net.connect / tls.connect, with a TTL cache in front of getaddrinfo.
 * Honours `{ all: true }` (what Node asks for when autoSelectFamily is on) and `family`.
 */
export function createCachedLookup(opts: CachedLookupOptions = {}) {
  const freshMs = opts.freshMs ?? 60_000;
  const staleMs = Math.max(opts.staleMs ?? 600_000, freshMs);
  const max = opts.max ?? 500;
  const now = opts.now ?? Date.now;
  // ADDRCONFIG: no AAAA answers on a host with no IPv6 address configured (a laptop on an
  // IPv4-only network), so preferring IPv6 there costs nothing.
  const resolve = opts.resolve ?? ((host: string) => dns.promises.lookup(host, { all: true, order: "verbatim", hints: dns.ADDRCONFIG }));
  const cache = new Map<string, { at: number; addrs: LookupAddress[] }>();
  const inflight = new Map<string, Promise<LookupAddress[]>>();

  const ipv4Hosts = opts.ipv4Hosts ?? DEFAULT_IPV4_HOSTS;
  const order = (xs: LookupAddress[], host: string): LookupAddress[] => {
    if (ipv4Hosts.test(host) && xs.some((a) => a.family === 4)) return xs.filter((a) => a.family === 4);
    return opts.preferIpv6 ? [...xs.filter((a) => a.family === 6), ...xs.filter((a) => a.family !== 6)] : xs;
  };

  const refresh = (host: string): Promise<LookupAddress[]> => {
    let p = inflight.get(host);
    if (!p) {
      p = resolve(host)
        .then((found) => {
          if (!found.length) throw notFound(host);
          const addrs = order(found, host);
          cache.delete(host); // re-insert so Map order is resolve order (oldest first)
          cache.set(host, { at: now(), addrs });
          while (cache.size > max) cache.delete(cache.keys().next().value as string);
          return addrs;
        })
        .finally(() => inflight.delete(host));
      inflight.set(host, p);
    }
    return p;
  };

  async function addresses(host: string): Promise<LookupAddress[]> {
    const hit = cache.get(host);
    const age = hit ? now() - hit.at : Infinity;
    if (hit && age < freshMs) return hit.addrs;
    if (hit && age < staleMs) {
      // Stale: answer now, re-resolve behind. A failed re-resolve keeps the last good answer
      // until it is staleMs old - a resolver hiccup must not take every upstream down with it.
      void refresh(host).catch(() => {});
      return hit.addrs;
    }
    return refresh(host);
  }

  function lookup(hostname: string, options: unknown, callback?: LookupCallback): void {
    let cb = callback;
    let o: { family?: number | string; all?: boolean } = {};
    if (typeof options === "function") cb = options as LookupCallback;
    else if (typeof options === "number") o = { family: options };
    else if (options && typeof options === "object") o = options as typeof o;
    const fam: Family | 0 = o.family === 4 || o.family === "IPv4" ? 4 : o.family === 6 || o.family === "IPv6" ? 6 : 0;
    addresses(hostname).then(
      (all) => {
        const list = fam ? all.filter((a) => a.family === fam) : all;
        if (!list.length) return cb!(notFound(hostname));
        if (o.all) cb!(null, list);
        else cb!(null, list[0].address, list[0].family);
      },
      (err: NodeJS.ErrnoException) => cb!(err),
    );
  }

  return { lookup, addresses, get size() { return cache.size; } };
}

export interface ServerNetConfig {
  enabled: boolean;
  preferIpv6: boolean;
  perHost: number;
}

/**
 * Pure: what the environment asks for. SERVER_NET=off disables the whole layer, SERVER_NET=on
 * forces it. Off by default on Vercel: a custom Agent / socket `lookup` silently fails on
 * Vercel's fetch runtime (measured, see fetchStatus in lib/server/read.ts).
 */
export function serverNetConfig(env: Record<string, string | undefined>): ServerNetConfig {
  const v6 = env.SERVER_NET_PREFER_IPV6?.trim();
  const mode = env.SERVER_NET?.trim();
  const perHost = Number.parseInt(env.SERVER_FETCH_PER_HOST ?? "", 10);
  return {
    enabled: mode === "on" ? true : mode === "off" ? false : !env.VERCEL,
    // Default on only where it was measured to matter: a Fly machine (shared IPv4 NAT egress,
    // own IPv6). Anywhere else the OS's own address order is kept.
    preferIpv6: v6 === "1" || v6 === "true" ? true : v6 === "0" || v6 === "false" ? false : !!env.FLY_MACHINE_ID,
    perHost: Number.isFinite(perHost) && perHost >= 1 && perHost <= 256 ? perHost : 24,
  };
}

const INSTALLED = Symbol.for("launchpad.serverNet");

/** Install the shared Agent as the process's global dispatcher. Idempotent. */
export function installServerNet(
  env: Record<string, string | undefined> = process.env,
  lookupOpts: Pick<CachedLookupOptions, "resolve"> = {},
): ServerNetConfig | null {
  const g = globalThis as unknown as Record<symbol, ServerNetConfig | null | undefined>;
  if (g[INSTALLED] !== undefined) return g[INSTALLED] ?? null;
  const cfg = serverNetConfig(env);
  if (!cfg.enabled) {
    g[INSTALLED] = null;
    return null;
  }
  const { lookup } = createCachedLookup({ ...lookupOpts, preferIpv6: cfg.preferIpv6 });
  setGlobalDispatcher(
    new Agent({
      // Per-origin socket cap = per-host concurrency (HTTP/1.1, no pipelining). Requests past it
      // wait in undici's queue; nothing is refused.
      connections: cfg.perHost,
      // Long enough to carry a socket across a 6-8 s poll, short of the 15 s+ idle limits of
      // the RPC CDNs. A server's own Keep-Alive hint still wins when it is shorter.
      keepAliveTimeout: 10_000,
      keepAliveMaxTimeout: 60_000,
      // A slot must not be held for undici's 300 s defaults by an upstream that stopped talking.
      // viem aborts its own calls at 10 s; nothing on this server waits a minute for headers.
      headersTimeout: 60_000,
      bodyTimeout: 60_000,
      connect: { lookup: lookup as never, autoSelectFamily: true, autoSelectFamilyAttemptTimeout: 250 },
    }),
  );
  g[INSTALLED] = cfg;
  console.log(`[net] server fetch: dns cache, keep-alive, ${cfg.perHost} sockets/host, ipv6-first=${cfg.preferIpv6}`);
  return cfg;
}
