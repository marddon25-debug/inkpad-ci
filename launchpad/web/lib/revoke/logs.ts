// Fetching a wallet's approval logs from one source (lib/revoke/sources.ts). Runs in the browser and in node (the
// control script and tests pass their own fetch). A source either returns EVERY log it was asked for or throws: a span
// that failed is never skipped quietly, because a missing span would read as "no approvals there".
import { ALL_TOPICS, PERMIT2, TOPICS, ownerTopic, planSpans, type RawLog } from "@/lib/revoke/discover";
import { sourcesFor, type LogSource } from "@/lib/revoke/sources";

export type Fetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;
export interface ScanOpts {
  fetch?: Fetch;
  /** spans a range-capped RPC may be asked for; a longer chain is scanned newest-first and reported as partial */
  budget?: number;
  onProgress?: (done: number, total: number) => void;
  /** UniPad's keyed proxy for `etherscan` sources, e.g. /launchpad/api/revoke/logs */
  proxy?: string;
  /** Set in a browser (the site's base path, "" or "/launchpad"): sources with a `sameOrigin` door are asked there. */
  sameOriginBase?: string;
  timeoutMs?: number;
}
export class NeedsKey extends Error { constructor() { super("needs an explorer key"); } }

const num = (v: unknown): number => (typeof v === "number" ? v : typeof v === "string" && v ? Number(v.startsWith("0x") ? BigInt(v) : v) : NaN);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** Pauses between retries (ms); tests set them to 0. */
export const RETRY = { rpc: 500, explorer: 1_200, /** 1 = pace span scans to the source's `rps`; tests set 0 */ pace: 1 };

async function getJson(f: Fetch, url: string, init: Parameters<Fetch>[1], timeoutMs: number): Promise<{ status: number; body: unknown }> {
  const r = await f(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await r.text();
  try { return { status: r.status, body: JSON.parse(text) }; } catch { return { status: r.status, body: null }; }
}

interface RpcLog { address: string; topics: string[]; data: string; blockNumber: string; transactionHash: string; logIndex: string; blockTimestamp?: string; removed?: boolean }
const fromRpc = (l: RpcLog): RawLog => ({ address: l.address, topics: l.topics, data: l.data, block: num(l.blockNumber), tx: l.transactionHash, index: num(l.logIndex), ...(l.blockTimestamp ? { time: num(l.blockTimestamp) } : {}) });

async function rpcCall(f: Fetch, url: string, method: string, params: unknown[], timeoutMs: number, attempts = 3): Promise<unknown> {
  let last = "no answer";
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const { status, body } = await getJson(f, url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }, timeoutMs);
      const b = body as { result?: unknown; error?: { message?: string; data?: unknown } } | null;
      if (b && "result" in b && b.result !== undefined && !b.error) return b.result;
      last = b?.error ? `${b.error.message ?? "error"}${typeof b.error.data === "string" ? `: ${b.error.data}` : ""}` : `HTTP ${status}`;
      // a refusal about the request itself will not change on a retry
      if (b?.error && !/rate|limit reached|too many|timeout|timed out|busy|overload|temporar/i.test(last)) break;
    } catch (e) { last = e instanceof Error ? e.message : String(e); }
    await sleep(RETRY.rpc * (attempt + 1));
  }
  throw new Error(last.slice(0, 200));
}

/** "Your answer is too big": the endpoint has the logs but will not return that many at once. */
const TOO_MANY = /more than \d[\d,]* results|logs? count limit|too many (logs|results)|response (size|too large)|query returned more|limit exceeded/i;

async function rpcLogs(f: Fetch, src: Extract<LogSource, { kind: "rpc" }>, owner: string, o: Required<Pick<ScanOpts, "budget" | "timeoutMs">> & ScanOpts): Promise<{ logs: RawLog[]; full: boolean; fromBlock: number }> {
  const s = src;
  // in a browser, a source with a same-origin door: the direct call first (the visitor's own quota), the door when it fails
  const door = o.sameOriginBase !== undefined && src.sameOrigin ? `${o.sameOriginBase}${src.sameOrigin}` : null;
  const topics = [ALL_TOPICS, ownerTopic(owner)];
  const hex = (n: number) => `0x${n.toString(16)}`;
  // a span scan is hundreds of calls to one public endpoint: more patience per call, fewer in flight
  const ask = async (from: string, to: string): Promise<RawLog[]> => {
    const params = [{ fromBlock: from, toBlock: to, topics }];
    const logs = (door
      ? await rpcCall(f, s.url, "eth_getLogs", params, o.timeoutMs, 1).catch(() => rpcCall(f, door, "eth_getLogs", params, o.timeoutMs, 5))
      : await rpcCall(f, s.url, "eth_getLogs", params, o.timeoutMs, s.maxRange ? 5 : 3)) as RpcLog[];
    if (!Array.isArray(logs)) throw new Error("the log source answered with something that is not a list");
    return logs.filter((l) => !l.removed).map(fromRpc);
  };
  if (!s.maxRange) {
    // one call for the whole chain; a wallet with more logs than the endpoint returns at once (Tenderly: 20,000) is
    // read in halves, and halves of halves, until every piece fits
    let asked = 0;
    const piece = async (a: number, b: number, depth: number): Promise<RawLog[]> => {
      try { const r = await ask(hex(a), hex(b)); o.onProgress?.(++asked, asked + 1); return r; }
      catch (e) {
        if (!TOO_MANY.test(e instanceof Error ? e.message : String(e)) || depth >= 16 || a >= b) throw e;
        const mid = a + Math.floor((b - a) / 2);
        const [x, y] = await Promise.all([piece(a, mid, depth + 1), piece(mid + 1, b, depth + 1)]);
        return [...x, ...y];
      }
    };
    try { const logs = await ask("0x0", "latest"); o.onProgress?.(1, 1); return { logs, full: true, fromBlock: 0 }; }
    catch (e) {
      if (!TOO_MANY.test(e instanceof Error ? e.message : String(e))) throw e;
      const head = num(await rpcCall(f, s.url, "eth_blockNumber", [], o.timeoutMs));
      if (!Number.isFinite(head)) throw new Error("could not read the chain's height");
      return { logs: await piece(0, head, 0), full: true, fromBlock: 0 };
    }
  }
  const head = num(await rpcCall(f, s.url, "eth_blockNumber", [], o.timeoutMs).catch((e) => { if (!door) throw e; return rpcCall(f, door, "eth_blockNumber", [], o.timeoutMs); }));
  if (!Number.isFinite(head)) throw new Error("could not read the chain's height");
  const plan = planSpans(head, s.maxRange, Math.min(s.budget ?? o.budget, o.budget));
  const out: RawLog[] = [];
  let done = 0;
  // a paced source: two calls at a time, and no faster than its `rps`
  const WIDE = s.rps ? 2 : 5;
  for (let i = 0; i < plan.spans.length; i += WIDE) {
    const started = Date.now();
    const part = await Promise.all(plan.spans.slice(i, i + WIDE).map(async ([a, b]) => {
      const logs = await ask(hex(a), hex(b));
      o.onProgress?.(++done, plan.spans.length);
      return logs;
    }));
    out.push(...part.flat());
    if (s.rps && RETRY.pace) await sleep(Math.max(0, (WIDE * 1000) / s.rps - (Date.now() - started)) * RETRY.pace);
  }
  return { logs: out, full: plan.full, fromBlock: plan.fromBlock };
}

interface ScanLog { address: string; topics: Array<string | null>; data: string; blockNumber: string; transactionHash: string; logIndex: string; timeStamp?: string }
const fromScan = (l: ScanLog): RawLog => ({ address: l.address, topics: l.topics.filter((t): t is string => !!t), data: l.data, block: num(l.blockNumber), tx: l.transactionHash, index: num(l.logIndex || "0x0"), ...(l.timeStamp ? { time: num(l.timeStamp) } : {}) });

/** One Etherscan-style logs query, paged by block (a page holds 1,000 logs). */
export async function scanStyleLogs(f: Fetch, base: string, extra: string, owner: string, timeoutMs: number, onPage?: () => void): Promise<RawLog[]> {
  const me = ownerTopic(owner);
  const queries: Array<{ topic0: string; address?: string }> = [
    { topic0: TOPICS.approval }, { topic0: TOPICS.approvalForAll },
    { topic0: TOPICS.permit2Approval, address: PERMIT2 }, { topic0: TOPICS.permit2Permit, address: PERMIT2 },
  ];
  const seen = new Map<string, RawLog>();
  for (const q of queries) {
    let from = 0;
    for (let page = 0; page < 200; page++) {
      const url = `${base}${base.includes("?") ? "&" : "?"}module=logs&action=getLogs&fromBlock=${from}&toBlock=latest&topic0=${q.topic0}&topic1=${me}&topic0_1_opr=and${q.address ? `&address=${q.address}` : ""}${extra}`;
      let rows: ScanLog[] | null = null, why = "no answer";
      for (let attempt = 0; attempt < 4 && !rows; attempt++) {
        try {
          const { status, body } = await getJson(f, url, undefined, timeoutMs);
          const b = body as { status?: string; message?: string; result?: unknown } | null;
          if (status === 501) throw new NeedsKey();
          if (b && Array.isArray(b.result)) rows = b.result as ScanLog[];
          else if (b && /no (logs|records) found/i.test(`${b.message ?? ""} ${typeof b.result === "string" ? b.result : ""}`)) rows = [];
          else why = b ? `${b.message ?? ""} ${typeof b.result === "string" ? b.result : ""}`.trim() || `HTTP ${status}` : `HTTP ${status}`;
        } catch (e) { if (e instanceof NeedsKey) throw e; why = e instanceof Error ? e.message : String(e); }
        if (!rows) await sleep(RETRY.explorer * (attempt + 1));
      }
      if (!rows) throw new Error(why.slice(0, 200));
      onPage?.();
      const before = seen.size;
      for (const r of rows) { const l = fromScan(r); seen.set(`${l.tx}:${l.index}`, l); }
      if (rows.length < 1_000) break;
      const last = Math.max(...rows.map((r) => num(r.blockNumber)));
      // a full page: go on from its last block (its logs come again and are de-duplicated). A page that brought
      // nothing new means 1,000+ logs sit in one block: stop rather than loop.
      if (seen.size === before && last === from) throw new Error("the explorer returned the same page twice");
      from = last;
    }
  }
  return [...seen.values()];
}

/** Every approval log of `owner` from one source. */
export async function sourceLogs(s: LogSource, chainId: number, owner: string, opts: ScanOpts = {}): Promise<{ logs: RawLog[]; full: boolean; fromBlock: number }> {
  const f = opts.fetch ?? (fetch as unknown as Fetch);
  const o = { ...opts, budget: opts.budget ?? 600, timeoutMs: opts.timeoutMs ?? 45_000 };
  if (s.kind === "rpc") return rpcLogs(f, s, owner, o);
  let pages = 0;
  const tick = () => opts.onProgress?.(++pages, Math.max(4, pages + 1));
  if (s.kind === "blockscout") return { logs: await scanStyleLogs(f, `${s.url}/api`, "", owner, o.timeoutMs, tick), full: true, fromBlock: 0 };
  if (!opts.proxy) throw new NeedsKey();
  return { logs: await scanStyleLogs(f, `${opts.proxy}?chain=${chainId}`, "", owner, o.timeoutMs, tick), full: true, fromBlock: 0 };
}

export type ChainLogs =
  | { status: "ok"; logs: RawLog[]; /** whole history, or only from `fromBlock` on */ full: boolean; fromBlock: number; source: string }
  /** no keyless source answers for this chain: NOT scanned (never "no approvals") */
  | { status: "needs-key" }
  | { status: "no-source" }
  /** a source exists but did not answer now: NOT scanned, worth a retry */
  | { status: "failed"; error: string };

/** The chain's sources in order; the first that answers wins. */
export async function chainLogs(chainKey: string, chainId: number, owner: string, opts: ScanOpts = {}): Promise<ChainLogs> {
  const sources = sourcesFor(chainKey);
  if (!sources.length) return { status: "no-source" };
  let error = "", needsKey = false;
  for (const s of sources) {
    try {
      const r = await sourceLogs(s, chainId, owner, opts);
      return { status: "ok", ...r, source: s.kind === "etherscan" ? "explorer key" : new URL(s.url).host };
    } catch (e) {
      if (e instanceof NeedsKey) needsKey = true;
      else error = e instanceof Error ? e.message : String(e);
    }
  }
  return error ? { status: "failed", error } : needsKey ? { status: "needs-key" } : { status: "failed", error: "no source answered" };
}
