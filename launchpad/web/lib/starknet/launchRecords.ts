// StarkTools launch tools: the creator's own record of each launch made with them (kept in their browser), and what the
// manage view shows from it. Owner 2026-12-13: "make other launches more manageable and better experience for creators
// .. rather than doing something with no management". Pure: no storage, no network (the component reads and writes).

export type LaunchPadKind = "pad" | "ext";
export interface LaunchRecord {
  token: string;
  symbol: string;
  name: string;
  kind: LaunchPadKind;
  creator: string;
  tx: string;
  /** ms */
  at: number;
  decimals: number;
  /** every wallet that got an opening buy, with what it got (raw token units, as text) */
  wallets: { to: string; bought: string }[];
}

export const RECORDS_KEY = "starktools:launches:v1";
export const MAX_RECORDS = 30;

const same = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

/** The opening buys merged per wallet (a wallet with several buys appears once, with their sum). */
export function walletsOf(buys: { to: string; tokens: string }[]): { to: string; bought: string }[] {
  const out: { to: string; bought: bigint }[] = [];
  for (const b of buys) {
    const raw = BigInt(b.tokens || "0");
    const hit = out.find((x) => same(x.to, b.to));
    if (hit) hit.bought += raw; else out.push({ to: b.to, bought: raw });
  }
  return out.map((x) => ({ to: x.to, bought: String(x.bought) }));
}

/** Parses what storage holds (anything malformed is dropped, never thrown). */
export function readRecords(json: string | null): LaunchRecord[] {
  try {
    const v = JSON.parse(json ?? "[]");
    if (!Array.isArray(v)) return [];
    return v.filter((r) => r && typeof r.token === "string" && typeof r.creator === "string" && Array.isArray(r.wallets) && (r.kind === "pad" || r.kind === "ext")).slice(0, MAX_RECORDS);
  } catch {
    return [];
  }
}

/** Adds a launch (newest first, one per token, at most MAX_RECORDS). */
export function addRecord(list: LaunchRecord[], r: LaunchRecord): LaunchRecord[] {
  return [r, ...list.filter((x) => !same(x.token, r.token))].slice(0, MAX_RECORDS);
}

/** The creator's launches of one kind. */
export const recordsFor = (list: LaunchRecord[], creator: string | null | undefined, kind: LaunchPadKind) =>
  creator ? list.filter((r) => r.kind === kind && same(r.creator, creator)) : [];

export interface WalletState { to: string; bought: bigint; now: bigint | null; status: "holding" | "some sold" | "all sold" | "added" | "unread" }
export interface LaunchState { rows: WalletState[]; heldRaw: bigint; boughtRaw: bigint; unread: number }

/** What each opening wallet holds now against what it bought. `now` null = the read didn't answer (shown as unread,
 *  never as zero: "untested is not clean"). */
export function launchState(r: LaunchRecord, now: (bigint | null)[]): LaunchState {
  let held = 0n, bought = 0n, unread = 0;
  const rows = r.wallets.map((w, i): WalletState => {
    const b = BigInt(w.bought || "0"), n = now[i] ?? null;
    bought += b;
    if (n === null) { unread++; return { to: w.to, bought: b, now: null, status: "unread" }; }
    held += n;
    const status = n === 0n ? "all sold" : n < b ? "some sold" : n > b ? "added" : "holding";
    return { to: w.to, bought: b, now: n, status };
  });
  return { rows, heldRaw: held, boughtRaw: bought, unread };
}

/** wallet,bought,now as CSV (amounts in whole tokens at `decimals`). */
export function walletsCsv(s: LaunchState, decimals: number): string {
  const f = (v: bigint | null) => (v === null ? "" : (Number(v) / 10 ** decimals).toString());
  return "wallet,bought,now\n" + s.rows.map((w) => `${w.to},${f(w.bought)},${f(w.now)}`).join("\n") + "\n";
}
