/**
 * Multi-wallet bundle buys, chain-agnostic: up to MAX_BUNDLE_WALLETS recipients, split into the
 * legs that fit the launch transaction (atomic with create) and follow-up chunks that each fit one
 * transaction. Pure (no imports), so node tests load it directly.
 *
 * Execution contract every chain follows (see runBundleChunks):
 *   - chunks run strictly in order, each one RE-QUOTED against live state right before it is
 *     signed, with a slippage minimum per leg;
 *   - the first chunk that fails stops the run: nothing after it is signed, and every wallet is
 *     reported as filled / failed / not sent, so the creator knows exactly who holds tokens.
 */

/** The most recipients one bundle takes, on every chain. */
export const MAX_BUNDLE_WALLETS = 200;

/** One recipient: its address, the native amount (raw units) spent for it, and, for a burner
 *  this page generated, its secret (private key / seed) so the creator can download it. */
export interface BundleWallet {
  address: string;
  amount: bigint;
  secret?: string;
}

/** Measured per-transaction capacity of a chain, in buy legs. */
export interface BundleCapacity {
  /** Legs that fit in the launch transaction itself (0 = the chain cannot bundle at create). */
  atLaunch: number;
  /** Legs one follow-up transaction carries. */
  perChunk: number;
}

export interface BundlePlan {
  /** Wallet indexes bought inside the launch transaction. */
  launch: number[];
  /** Wallet indexes per follow-up transaction, in order. */
  chunks: number[][];
}

/** Split `n` wallets: the first `atLaunch` go into the launch tx, the rest into `perChunk` chunks.
 *  `atLaunch` may be 0 (post-launch bulk buys, or a chain without an atomic bundle). */
export function planBundle(n: number, cap: BundleCapacity): BundlePlan {
  if (!Number.isInteger(n) || n < 0) throw new Error("Wallet count must be a whole number.");
  if (n > MAX_BUNDLE_WALLETS) throw new Error(`At most ${MAX_BUNDLE_WALLETS} wallets per bundle.`);
  const atLaunch = Math.max(0, Math.floor(cap.atLaunch));
  const per = Math.floor(cap.perChunk);
  const launch: number[] = [];
  for (let i = 0; i < Math.min(n, atLaunch); i++) launch.push(i);
  const chunks: number[][] = [];
  if (n > launch.length) {
    if (!(per >= 1)) throw new Error("This chain cannot send follow-up bundle transactions.");
    for (let i = launch.length; i < n; i += per) {
      const c: number[] = [];
      for (let j = i; j < Math.min(n, i + per); j++) c.push(j);
      chunks.push(c);
    }
  }
  return { launch, chunks };
}

/** "1 launch tx (50) + 3 follow-ups (60, 60, 30)" */
export function describePlan(p: BundlePlan): string {
  const parts: string[] = [];
  if (p.launch.length) parts.push(`${p.launch.length} in the launch transaction`);
  if (p.chunks.length) {
    parts.push(`${p.chunks.length} follow-up transaction${p.chunks.length === 1 ? "" : "s"} (${p.chunks.map((c) => c.length).join(", ")})`);
  }
  return parts.join(" + ") || "nothing to send";
}

// ── amounts ────────────────────────────────────────────────────────────────────────────────

/** "1.5" with `decimals` -> raw units; "" / junk / negative / too many decimals -> null. */
export function parseAmount(text: string, decimals: number): bigint | null {
  const t = String(text ?? "").trim();
  const m = /^(\d{1,30})(?:\.(\d*))?$/.exec(t) ?? /^()\.(\d+)$/.exec(t);
  if (!m) return null;
  const frac = m[2] ?? "";
  if (frac.length > decimals) return null;
  return BigInt(m[1] || "0") * 10n ** BigInt(decimals) + BigInt(frac.padEnd(decimals, "0") || "0");
}

/** Raw units -> "1.5" (trailing zeros trimmed, at most `maxFrac` decimals, rounded down). */
export function formatAmount(v: bigint, decimals: number, maxFrac = 6): string {
  const neg = v < 0n;
  const a = neg ? -v : v;
  const unit = 10n ** BigInt(decimals);
  const whole = a / unit;
  let frac = (a % unit).toString().padStart(decimals, "0").slice(0, Math.min(maxFrac, decimals)).replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole}${frac ? "." + frac : ""}`;
}

/** `total` split over `n` wallets; the remainder of the division goes one unit each to the first
 *  wallets, so the parts sum to `total` exactly. */
export function evenSplit(total: bigint, n: number): bigint[] {
  if (n <= 0) return [];
  const base = total / BigInt(n);
  let rem = total - base * BigInt(n);
  return Array.from({ length: n }, () => {
    const extra = rem > 0n ? 1n : 0n;
    rem -= extra;
    return base + extra;
  });
}

/** Deterministic 32-bit PRNG (mulberry32): a preview stays put until the creator re-rolls. */
export function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Each wallet a random amount in [min, max] (raw units, inclusive), from `seed`. Exact bigint
 *  arithmetic: the random fraction is taken in 1e9 steps of the range. */
export function randomSplit(n: number, min: bigint, max: bigint, seed: number): bigint[] {
  if (n <= 0) return [];
  if (min < 0n || max < min) throw new Error("The random range needs 0 <= min <= max.");
  const r = rng(seed);
  const span = max - min;
  return Array.from({ length: n }, () => min + (span * BigInt(Math.floor(r() * 1e9))) / 1_000_000_000n);
}

// ── address lists / CSV ────────────────────────────────────────────────────────────────────

export interface ParsedBundleList {
  /** In first-seen order; `amount` null when the line had none (the split fills it). */
  rows: { address: string; amount: bigint | null }[];
  /** Human-readable problems, one per bad line (first 20). */
  errors: string[];
  duplicates: number;
}

/**
 * One wallet per line: `address`, `address,amount`, `address;amount` or tab-separated (a CSV
 * export works; a header row such as "address,amount" is skipped). Duplicates are dropped (same
 * address, case-insensitive unless `caseSensitive`), lines past `max` are an error.
 */
export function parseBundleList(
  text: string,
  isAddress: (a: string) => boolean,
  decimals: number,
  opts: { max?: number; caseSensitive?: boolean; blocked?: (address: string) => string | null } = {},
): ParsedBundleList {
  const max = opts.max ?? MAX_BUNDLE_WALLETS;
  const rows: ParsedBundleList["rows"] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  let duplicates = 0;
  const lines = String(text ?? "").split(/\r?\n/);
  lines.forEach((raw, li) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const cells = line.split(/\s*[,;\t]\s*|\s+/).map((c) => c.trim().replace(/^["']|["']$/g, "")).filter((c) => c !== "");
    if (!cells.length) return;
    const [addr] = cells;
    // "1,000" / "2,500.50" from a spreadsheet splits into "1" + "000": rejoin the groups, like the tools'
    // splitListLine does (audit 2026-11-02; the bare "1" bought 1000x less)
    let amt = cells[1];
    let used = 2;
    if (amt !== undefined && /^\d{1,3}$/.test(amt)) while (used < cells.length && /^\d{3}(\.\d*)?$/.test(cells[used]) && !amt.includes(".")) amt += cells[used++];
    if (!isAddress(addr)) {
      if (li === 0 && /^(address|wallet|recipient|to|account)$/i.test(addr)) return; // header row
      if (errors.length < 20) errors.push(`Line ${li + 1}: "${addr.slice(0, 48)}" is not an address.`);
      return;
    }
    // never a wallet whose key is public, a burn address or a sweeper: the caller passes lib/recipientSafety's check
    // (this module stays import-free so its tests load it directly)
    const blocked = opts.blocked?.(addr) ?? null;
    if (blocked) { if (errors.length < 20) errors.push(`Line ${li + 1}: ${blocked}`); return; }
    let amount: bigint | null = null;
    if (amt !== undefined) {
      amount = parseAmount(amt, decimals);
      if (amount === null || amount <= 0n) {
        if (errors.length < 20) errors.push(`Line ${li + 1}: "${amt.slice(0, 32)}" is not an amount above zero.`);
        return;
      }
    }
    const key = opts.caseSensitive ? addr : addr.toLowerCase();
    if (seen.has(key)) { duplicates++; return; }
    seen.add(key);
    rows.push({ address: addr, amount });
  });
  if (rows.length > max) {
    errors.unshift(`${rows.length} wallets: at most ${max} per bundle.`);
    rows.length = max;
  }
  return { rows, errors, duplicates };
}

/** The wallets as CSV ("address,amount[,secret]") for the creator's records. */
export function bundleCsv(wallets: BundleWallet[], decimals: number, withSecrets: boolean): string {
  const head = withSecrets ? "address,amount,secret" : "address,amount";
  return [head, ...wallets.map((w) => [w.address, formatAmount(w.amount, decimals, decimals), ...(withSecrets ? [w.secret ?? ""] : [])].join(","))].join("\n") + "\n";
}

// ── supply projection ──────────────────────────────────────────────────────────────────────

/** Per wallet and total share of supply, in percent, from raw token amounts. */
export function supplyShares(tokens: bigint[], totalSupply: bigint): { pct: number[]; totalPct: number } {
  if (totalSupply <= 0n) return { pct: tokens.map(() => 0), totalPct: 0 };
  const toPct = (t: bigint) => Number((t * 10_000_000n) / totalSupply) / 100_000;
  const total = tokens.reduce((a, b) => a + b, 0n);
  return { pct: tokens.map(toPct), totalPct: toPct(total) };
}

/** `quote` reduced by `slippageBps` (rounded down), never below 1 when the quote is positive. */
export function withSlippage(quote: bigint, slippageBps: number): bigint {
  if (quote <= 0n) return 0n;
  const bps = BigInt(Math.max(0, Math.min(10_000, Math.floor(slippageBps))));
  const m = (quote * (10_000n - bps)) / 10_000n;
  return m > 0n ? m : 1n;
}

// ── execution ──────────────────────────────────────────────────────────────────────────────

export type ChunkStatus = "waiting" | "quoting" | "signing" | "confirming" | "done" | "failed" | "not-sent";
export type WalletStatus = "pending" | "filled" | "failed" | "not-sent";

export interface ChunkProgress {
  /** 0 = the launch transaction when the plan has launch legs, otherwise the first follow-up. */
  index: number;
  label: string;
  wallets: number[];
  status: ChunkStatus;
  tx?: string;
  error?: string;
  /** Raw tokens each wallet of this chunk received (same order as `wallets`), when known. */
  received?: bigint[];
}

export interface ChunkResult {
  tx: string;
  /** Tokens each wallet of the chunk received, in order, when the executor read them back. */
  received?: bigint[];
}

/** Progress rows for a plan, all waiting. `launchDone` marks the launch legs as already sent. */
export function initialProgress(plan: BundlePlan, launchDone = false): ChunkProgress[] {
  const out: ChunkProgress[] = [];
  if (plan.launch.length) {
    out.push({ index: 0, label: "Launch transaction", wallets: plan.launch, status: launchDone ? "done" : "waiting" });
  }
  plan.chunks.forEach((w, i) => out.push({ index: out.length, label: `Follow-up ${i + 1} of ${plan.chunks.length}`, wallets: w, status: "waiting" }));
  return out;
}

/**
 * Run follow-up chunks strictly in order. `exec` must re-quote the chunk against live state,
 * build it with per-leg minimums, have it signed and wait for its receipt; it throws on any
 * failure (rejected signature, revert, timeout). The first failure marks that chunk failed and
 * every later chunk "not-sent", and stops: exec is never called again.
 */
export async function runBundleChunks(
  progress: ChunkProgress[],
  exec: (chunk: ChunkProgress, setStatus: (s: ChunkStatus) => void) => Promise<ChunkResult>,
  onUpdate: (p: ChunkProgress[]) => void,
): Promise<{ ok: boolean; progress: ChunkProgress[] }> {
  let rows = progress.map((r) => ({ ...r }));
  const push = () => onUpdate(rows.map((r) => ({ ...r })));
  for (let i = 0; i < rows.length; i++) {
    if (rows[i].status === "done") continue;
    const setStatus = (s: ChunkStatus) => { rows[i] = { ...rows[i], status: s }; push(); };
    setStatus("quoting");
    try {
      const res = await exec(rows[i], setStatus);
      rows[i] = { ...rows[i], status: "done", tx: res.tx, received: res.received, error: undefined };
      push();
    } catch (e) {
      const err = e as { shortMessage?: string; message?: string };
      rows[i] = { ...rows[i], status: "failed", error: String(err?.shortMessage ?? err?.message ?? e).slice(0, 300) };
      for (let j = i + 1; j < rows.length; j++) if (rows[j].status !== "done") rows[j] = { ...rows[j], status: "not-sent" };
      push();
      return { ok: false, progress: rows };
    }
  }
  return { ok: true, progress: rows };
}

/** Per-wallet status from chunk progress (a wallet is filled only when its chunk is done). */
export function walletStatuses(n: number, progress: ChunkProgress[]): WalletStatus[] {
  const out: WalletStatus[] = Array.from({ length: n }, () => "pending");
  for (const c of progress) {
    const s: WalletStatus = c.status === "done" ? "filled" : c.status === "failed" ? "failed" : c.status === "not-sent" ? "not-sent" : "pending";
    for (const w of c.wallets) if (w < n) out[w] = s;
  }
  return out;
}

/**
 * Max-buy honesty: during a per-transaction max-buy window, a payer that is NOT exempt may not
 * buy more than the cap in one transaction, however many recipients it spreads it over. Returns
 * the problem, or null. `capTokens` null = no window active.
 */
export function maxBuyProblem(chunkTokens: bigint[], capTokens: bigint | null, exempt: boolean): string | null {
  if (exempt || capTokens === null || capTokens <= 0n) return null;
  const sum = chunkTokens.reduce((a, b) => a + b, 0n);
  if (sum > capTokens) {
    return "The max-buy window is open: one transaction may not buy more than the cap, even spread over many wallets. Lower the amounts or wait for the window to end.";
  }
  return null;
}
