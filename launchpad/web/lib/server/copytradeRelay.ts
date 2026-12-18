// The copytrade log relay: ONE upstream logsSubscribe per followed wallet, shared by every open
// /copytrade tab, streamed to the tabs over SSE (app/api/copytrade/stream).
//
// Why a relay at all (measured 2026-10-27): the only keyless Solana websocket that delivers
// logsSubscribe notifications, wss://api.mainnet-beta.solana.com, answers 403 to any handshake
// carrying an Origin header - i.e. to every browser - while publicnode, dRPC and OnFinality accept
// browsers but delivered 0 notifications in 40 s for a wallet mainnet-beta reported 480 trades
// for. A server connects without an Origin. A user with their own websocket (a Helius key) can add
// it in the tab, which then listens to both and acts on whichever is first.
//
// It carries PUBLIC data only: wallet addresses in, their transactions' log lines out. No key,
// signature or account of the user passes through it. Each notification is trimmed to the lines
// the copier reads (pump event data + the Token-2022 hint) before it leaves.
//
// Upstreams: SOLANA_WS_URL (comma separated, optional, e.g. a paid endpoint) + mainnet-beta.
// Every upstream carries every wallet; a signature is forwarded once, from the first to deliver.
//
// Backstop: mainnet-beta is the only keyless websocket that delivers at all, and it drops
// notifications under load (a copied wallet's sell went missing on 2026-10-27, so the copy sold
// ~54 s late). So the relay also polls each followed wallet's newest signatures over HTTP and
// forwards any trade the sockets missed, typically 1-2 s after it confirmed. Late beats never.
import { PUMP_AMM_PROGRAM, PUMP_PROGRAM, TOKEN_2022_PROGRAM, isSwapLike } from "@/lib/copytrade/pumpEvents";
export { isSwapLike };

/** `any`: not a pump trade, but a swap of some other venue by a wallet the tab asked "any" for
 *  (logs are not forwarded; the tab reads the transaction itself). */
export interface RelayEvent { w: string; sig: string; slot: number; logs: string[]; at: number; any?: true }
type Client = { wallets: Set<string>; any: Set<string>; send: (e: RelayEvent) => void };
/** One socket of one upstream URL: it carries the wallets that hash to `shard` of `of` (and at most SUBS_PER_SOCKET). */
interface Upstream { url: string; shard: number; of: number; ws: WebSocket | null; live: boolean; subs: Map<number, string>; ids: Map<string, number>; pending: Map<number, string>; queue: string[]; backoff: number; timer: ReturnType<typeof setTimeout> | null }

/** 25 copied + 60 watched (lib/client/copytrade/engine.ts MAX_WATCH). */
export const RELAY_MAX_WALLETS_PER_CLIENT = 85;
// 10k-user sizing (2026-10-29). The old caps (400 tabs, 2,000 wallets) refused tab 401. Tabs are cheap here
// (an index entry per wallet, no upstream of their own); per-wallet upstream subscriptions are what costs, so
// they are spread over SOCKETS sockets per URL and capped per socket. A wallet past that budget is still served:
// the leaderboard collector's program-wide pump stream (lib/server/copytrade/leaderboard.ts) taps every pump
// trade into forward() whoever made it, so tap-only wallets get their pump trades from there.
const MAX_CLIENTS = Number(process.env.COPYTRADE_RELAY_MAX_CLIENTS) || 8_000;
const SOCKETS = Math.max(1, Math.min(16, Number(process.env.COPYTRADE_RELAY_SOCKETS) || 4));
const SUBS_PER_SOCKET = Number(process.env.COPYTRADE_RELAY_SUBS_PER_SOCKET) || 1_000;
/** logsSubscribe requests per socket per second: a reconnect storm after a deploy must not trip the upstream's limiter. */
const SUB_RATE = 50;
/** FNV-1a shard of a wallet over a URL's sockets. */
const shardOf = (w: string, n: number) => { let h = 0x811c9dc5; for (let i = 0; i < w.length; i++) { h ^= w.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; } return h % n; };
const isAddr = (s: string) => /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s);

/** Only the log lines the copier reads: pump event payloads, and whether Token-2022 was invoked.
 *  A transaction that never touched pump is dropped (null). */
export function trimLogs(logs: readonly string[]): string[] | null {
  const touched = logs.some((l) => l.startsWith(`Program ${PUMP_PROGRAM} invoke`) || l.startsWith(`Program ${PUMP_AMM_PROGRAM} invoke`));
  if (!touched) return null;
  const out = logs.filter((l) => l.startsWith("Program data: "));
  const t22 = logs.find((l) => l.startsWith(`Program ${TOKEN_2022_PROGRAM} invoke`));
  if (t22) out.push(t22);
  return out.length ? out : null;
}

class Relay {
  private clients = new Set<Client>();
  private refs = new Map<string, number>();
  // wallet → the tabs following it (and asking "any" for it): an event touches only its own tabs, not all 10k.
  private byWallet = new Map<string, Set<Client>>();
  private anyBy = new Map<string, Set<Client>>();
  private tapHits = 0;
  private ups: Upstream[];
  private recent = new Map<string, number>(); // `${wallet}:${sig}` → time forwarded
  private reqId = 1;
  private lastSig = new Map<string, string>(); // wallet → newest signature the backstop has seen
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollCursor = 0;
  private httpUrls = [...String(process.env.SOLANA_RPC_URL || "").split(","), "https://api.mainnet-beta.solana.com"].map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u));

  constructor() {
    // SOLANA_WS_PUBLIC=off drops the keyless mainnet-beta socket (a paid SOLANA_WS_URL alone, or local tests).
    const pub = process.env.SOLANA_WS_PUBLIC === "off" ? [] : ["wss://api.mainnet-beta.solana.com"];
    const urls = [...String(process.env.SOLANA_WS_URL || "").split(","), ...pub].map((u) => u.trim()).filter((u) => /^wss?:\/\//.test(u));
    this.ups = [...new Set(urls)].slice(0, 3).flatMap((url) => Array.from({ length: SOCKETS }, (_, shard) => ({ url, shard, of: SOCKETS, ws: null, live: false, subs: new Map(), ids: new Map(), pending: new Map(), queue: [], backoff: 1000, timer: null })));
    if (process.env.SOLANA_WS_PUBLIC === "off") this.httpUrls = this.httpUrls.filter((u) => !u.includes("api.mainnet-beta.solana.com"));
    // The program-wide pump stream: every pump trade, whoever made it, so a followed wallet needs no socket of its own.
    (globalThis as { __copytradeTap?: (w: string, sig: string, slot: number, logs: readonly string[]) => void }).__copytradeTap = (w, sig, slot, logs) => {
      if (!this.byWallet.has(w) || this.recent.has(`${w}:${sig}`)) return;
      this.tapHits++;
      this.forward(w, sig, slot, logs, "tap");
    };
  }

  stats() { return { clients: this.clients.size, wallets: this.refs.size, backstopHits: this.backstopHits, tapHits: this.tapHits, upstreams: this.ups.map((u) => ({ host: new URL(u.url).host, shard: u.shard, live: u.live, subs: u.subs.size, queued: u.queue.length })) }; }
  private owns(u: Upstream, w: string) { return shardOf(w, u.of) === u.shard; }

  /** Register a tab watching `wallets`; returns the unsubscribe. Throws on limits. */
  attach(wallets: string[], send: Client["send"], anyWallets: string[] = []): () => void {
    const ws = [...new Set(wallets.filter(isAddr))].slice(0, RELAY_MAX_WALLETS_PER_CLIENT);
    if (this.clients.size >= MAX_CLIENTS) throw new Error("relay full");
    const c: Client = { wallets: new Set(ws), any: new Set(anyWallets.filter((w) => ws.includes(w))), send };
    this.clients.add(c);
    for (const w of ws) {
      (this.byWallet.get(w) ?? this.byWallet.set(w, new Set()).get(w)!).add(c);
      if (c.any.has(w)) (this.anyBy.get(w) ?? this.anyBy.set(w, new Set()).get(w)!).add(c);
      const n = this.refs.get(w) ?? 0;
      this.refs.set(w, n + 1);
      if (n === 0) for (const u of this.ups) if (this.owns(u, w)) this.sub(u, w);
    }
    for (const u of this.ups) if (!u.ws) this.open(u);
    if (!this.pollTimer) { this.pollTimer = setInterval(() => void this.poll(), 1000); (this.pollTimer as { unref?: () => void }).unref?.(); }
    return () => {
      if (!this.clients.delete(c)) return;
      for (const w of c.wallets) {
        const b = this.byWallet.get(w); b?.delete(c); if (b && !b.size) this.byWallet.delete(w);
        const a = this.anyBy.get(w); a?.delete(c); if (a && !a.size) this.anyBy.delete(w);
        const n = (this.refs.get(w) ?? 1) - 1;
        if (n > 0) { this.refs.set(w, n); continue; }
        this.refs.delete(w);
        this.lastSig.delete(w);
        for (const u of this.ups) if (this.owns(u, w)) this.unsub(u, w);
      }
      if (!this.clients.size) {
        for (const u of this.ups) this.close(u);
        if (this.pollTimer) clearInterval(this.pollTimer);
        this.pollTimer = null;
      }
    };
  }

  /** Send one transaction's pump logs to every tab following `w`, once per signature. */
  private forward(w: string, sig: string, slot: number, rawLogs: readonly string[], via: "ws" | "poll" | "tap" = "ws") {
    const key = `${w}:${sig}`;
    if (this.recent.has(key)) return;
    const logs = trimLogs(rawLogs);
    if (!logs) {
      // Not pump: forwarded (without logs) only to tabs that asked "any" for this wallet.
      if (!isSwapLike(rawLogs) || !this.anyBy.get(w)?.size) return;
      const at = Date.now();
      this.recent.set(key, at);
      if (via === "poll") this.backstopHits++;
      const e: RelayEvent = { w, sig, slot, logs: [], at, any: true };
      for (const c of this.anyBy.get(w) ?? []) { try { c.send(e); } catch { /* client gone */ } }
      return;
    }
    const at = Date.now();
    this.recent.set(key, at);
    if (this.recent.size > 20_000) for (const [k, t] of this.recent) { if (at - t > 120_000) this.recent.delete(k); else break; }
    if (via === "poll") this.backstopHits++;
    const e: RelayEvent = { w, sig, slot, logs, at };
    for (const c of this.byWallet.get(w) ?? []) { try { c.send(e); } catch { /* client gone */ } }
  }
  private backstopHits = 0;
  private async http<T>(method: string, params: unknown[]): Promise<T | null> {
    for (const url of this.httpUrls) {
      try {
        const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(4000) });
        const j = await r.json();
        if (j?.result !== undefined) return j.result as T;
      } catch { /* next url */ }
    }
    return null;
  }
  /** Backstop: two wallets per second (mainnet-beta allows ~40 calls of one method per 10 s), newest signatures since the last look; any successful
   *  one the sockets have not forwarded is read and forwarded. The first look only sets the cursor. */
  private polling = false;
  private async poll() {
    if (this.polling || !this.refs.size) return;
    this.polling = true;
    try {
      const all = [...this.refs.keys()];
      const pick = Array.from({ length: Math.min(2, all.length) }, (_, i) => all[(this.pollCursor + i) % all.length]);
      this.pollCursor = (this.pollCursor + pick.length) % Math.max(1, all.length);
      await Promise.all(pick.map(async (w) => {
        const until = this.lastSig.get(w);
        const sigs = await this.http<{ signature: string; err: unknown; slot: number }[]>("getSignaturesForAddress", [w, { limit: until ? 50 : 1, commitment: "confirmed", ...(until ? { until } : {}) }]);
        if (!sigs?.length) return;
        this.lastSig.set(w, sigs[0].signature);
        if (!until) return;
        const fresh = sigs.filter((x) => !x.err && !this.recent.has(`${w}:${x.signature}`)).slice(0, 6);
        await Promise.all(fresh.map(async (x) => {
          const t = await this.http<{ slot: number; meta: { err: unknown; logMessages?: string[] } | null; transaction: { message: { accountKeys: string[] } } }>("getTransaction", [x.signature, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 1 }]);
          // Only the wallet's own trades: a spam transfer that merely mentions it is not a trade.
          if (!t?.meta || t.meta.err || t.transaction.message.accountKeys[0] !== w) return;
          this.forward(w, x.signature, t.slot, t.meta.logMessages ?? [], "poll");
        }));
      }));
    } finally { this.polling = false; }
  }

  /** Queue a logsSubscribe; drained at SUB_RATE per second per socket. Past SUBS_PER_SOCKET the wallet is tap-only. */
  private sub(u: Upstream, w: string) {
    if (!u.live || !u.ws || u.ids.has(w) || u.queue.includes(w)) return;
    u.queue.push(w);
  }
  private drain(u: Upstream) {
    for (let i = 0; i < SUB_RATE && u.queue.length && u.live && u.ws; i++) {
      if (u.ids.size + u.pending.size >= SUBS_PER_SOCKET) { u.queue.length = 0; return; }
      const w = u.queue.shift()!;
      if (!this.refs.has(w) || u.ids.has(w) || [...u.pending.values()].includes(w)) continue;
      const id = this.reqId++;
      u.pending.set(id, w);
      try { u.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "logsSubscribe", params: [{ mentions: [w] }, { commitment: "processed" }] })); } catch { u.pending.delete(id); }
    }
  }
  private unsub(u: Upstream, w: string) {
    const sid = u.ids.get(w);
    if (sid === undefined) return;
    u.ids.delete(w);
    u.subs.delete(sid);
    try { u.ws?.send(JSON.stringify({ jsonrpc: "2.0", id: this.reqId++, method: "logsUnsubscribe", params: [sid] })); } catch { /* closing */ }
  }
  private close(u: Upstream) {
    if (u.timer) clearTimeout(u.timer);
    u.timer = null;
    const ws = u.ws;
    u.ws = null; u.live = false; u.subs.clear(); u.ids.clear(); u.pending.clear(); u.queue.length = 0;
    try { ws?.close(); } catch { /* closed */ }
  }
  private open(u: Upstream) {
    if (u.ws || !this.clients.size) return;
    let ws: WebSocket;
    try { ws = new WebSocket(u.url); } catch { this.retry(u); return; }
    u.ws = ws;
    let ping: ReturnType<typeof setInterval> | null = null;
    let drainer: ReturnType<typeof setInterval> | null = null;
    ws.onopen = () => {
      u.live = true; u.backoff = 1000;
      for (const w of this.refs.keys()) if (this.owns(u, w)) this.sub(u, w);
      this.drain(u);
      drainer = setInterval(() => this.drain(u), 1000);
      ping = setInterval(() => { try { ws.send(JSON.stringify({ jsonrpc: "2.0", id: this.reqId++, method: "getHealth" })); } catch { /* closing */ } }, 25_000);
    };
    ws.onmessage = (ev) => {
      let m: { id?: number; result?: unknown; method?: string; params?: { subscription: number; result: { context: { slot: number }; value: { signature: string; err: unknown; logs: string[] | null } } } };
      try { m = JSON.parse(String(ev.data)); } catch { return; }
      if (m.id !== undefined && u.pending.has(m.id)) {
        const w = u.pending.get(m.id)!;
        u.pending.delete(m.id);
        if (typeof m.result === "number") {
          if (this.refs.has(w)) { u.subs.set(m.result, w); u.ids.set(w, m.result); }
          else try { ws.send(JSON.stringify({ jsonrpc: "2.0", id: this.reqId++, method: "logsUnsubscribe", params: [m.result] })); } catch { /* closing */ }
        }
        return;
      }
      if (m.method !== "logsNotification" || !m.params) return;
      const w = u.subs.get(m.params.subscription);
      const v = m.params.result.value;
      if (!w || v.err || !v.logs) return;
      this.forward(w, v.signature, m.params.result.context.slot, v.logs);
    };
    ws.onclose = () => {
      if (ping) clearInterval(ping);
      if (drainer) clearInterval(drainer);
      if (u.ws !== ws) return;
      u.ws = null; u.live = false; u.subs.clear(); u.ids.clear(); u.pending.clear(); u.queue.length = 0;
      this.retry(u);
    };
    ws.onerror = () => { /* onclose follows */ };
  }
  private retry(u: Upstream) {
    if (u.timer || !this.clients.size) return;
    u.timer = setTimeout(() => { u.timer = null; this.open(u); }, u.backoff);
    u.backoff = Math.min(20_000, u.backoff * 2);
  }
}

// One relay per server process (kept across dev hot reloads).
const g = globalThis as { __copytradeRelay?: Relay };
export function copytradeRelay(): Relay {
  g.__copytradeRelay ??= new Relay();
  return g.__copytradeRelay;
}
