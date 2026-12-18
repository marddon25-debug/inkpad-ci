// FIND A WALLET IN A STARKNET HOLDER LIST (owner 2026-12-12: "i bought using this: 0x5023…F215 and it doesn't show me
// the address in holders ... need to include everything and always").
//
// A Starknet token is held by Starknet addresses only. An EVM (or Solana) wallet never appears there itself: on
// starkpad.fun it buys through the STARKPad account its one signature opens (lib/starknet/virtualAccount.ts), a
// different, 64-hex Starknet address that the server cannot compute (it is ground from the signature). The browser
// that opened the account remembers the pair (lib/client/knownAccounts.ts, public facts only), so the holder lists
// can show the EVM / Solana wallet beside its Starknet holder row and find it when the EVM address is typed.
// Pure: no storage, no network (the caller passes the remembered records); node-tested in
// scripts/starknet-holder-find.test.mjs.

export type LinkKind = "evm" | "solana";
export interface WalletLink { kind: LinkKind; source: string; address: string }

const FELT = /^0x[0-9a-fA-F]{1,64}$/;
const EVM = /^0x[0-9a-fA-F]{40}$/;
const SOL = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
/** Starknet / EVM hex, canonical (lowercase, no leading zeros): the same rule as lib/devWallets.ts canonical. */
export const hexKey = (a: string): string => {
  const s = String(a ?? "").trim().toLowerCase();
  return /^0x[0-9a-f]+$/.test(s) ? "0x" + (s.slice(2).replace(/^0+/, "") || "0") : s;
};

/** The remembered STARKPad accounts (the knownAccounts map: "evm:1:0xabc…" / "solana:2:<base58>" -> address or
 *  { a, c }) as links. A damaged line is skipped, never guessed. */
export function parseKnownLinks(map: unknown): WalletLink[] {
  if (!map || typeof map !== "object") return [];
  const out: WalletLink[] = [];
  for (const [id, v] of Object.entries(map as Record<string, unknown>)) {
    const m = /^(evm|solana):\d+:(.+)$/.exec(id);
    if (!m) continue;
    const kind = m[1] as LinkKind, source = m[2];
    if (kind === "evm" ? !EVM.test(source) : !SOL.test(source)) continue;
    const a = typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { a?: unknown }).a === "string" ? (v as { a: string }).a : "";
    if (!FELT.test(a)) continue;
    out.push({ kind, source: kind === "evm" ? source.toLowerCase() : source, address: a });
  }
  return out;
}

/** Starknet address (canonical) -> the wallets known to own it (newest record wins when two name one wallet). */
export function linksByStarknet(links: readonly WalletLink[]): Map<string, WalletLink[]> {
  const m = new Map<string, WalletLink[]>();
  for (const l of links) {
    const k = hexKey(l.address);
    const list = m.get(k) ?? [];
    if (!list.some((x) => x.kind === l.kind && x.source === l.source)) list.push(l);
    m.set(k, list);
  }
  return m;
}

export type HolderQuery =
  | { kind: "empty" }
  | { kind: "invalid" }
  /** 40 hex: an EVM wallet, and also a (short) Starknet address: both are looked for */
  | { kind: "evm"; evm: string; starknet: string }
  | { kind: "starknet"; starknet: string }
  | { kind: "solana"; solana: string }
  /** part of an address (at least 4 hex digits): rows whose address contains it */
  | { kind: "partial"; text: string };

export function parseHolderQuery(raw: string): HolderQuery {
  const s = String(raw ?? "").trim();
  if (!s) return { kind: "empty" };
  if (EVM.test(s)) return { kind: "evm", evm: s.toLowerCase(), starknet: hexKey(s) };
  if (FELT.test(s) && s.length > 42) return { kind: "starknet", starknet: hexKey(s) };
  if (SOL.test(s) && !/^0x/i.test(s)) return { kind: "solana", solana: s };
  const t = s.toLowerCase().replace(/^0x/, "");
  if (/^[0-9a-f]{4,64}$/.test(t)) return { kind: "partial", text: t };
  return { kind: "invalid" };
}

export interface HolderFind<R> {
  /** the rows that match (holder list order) */
  rows: R[];
  /** Starknet addresses the query maps to through a remembered account (EVM / Solana queries) */
  mapped: string[];
  /** words for the result: what was looked for and why nothing matched */
  note: string | null;
}

/** The rows of a holder list a query names: a Starknet address (full or part), or an EVM / Solana wallet through the
 *  STARKPad account this browser remembers for it. Never hides that an EVM address is not a Starknet holder. */
export function findHolders<R extends { address: string }>(rows: readonly R[], raw: string, links: readonly WalletLink[]): HolderFind<R> {
  const q = parseHolderQuery(raw);
  if (q.kind === "empty") return { rows: [...rows], mapped: [], note: null };
  if (q.kind === "invalid") return { rows: [], mapped: [], note: "Not an address: paste a Starknet, EVM or Solana address (or 4+ hex digits of one)." };
  if (q.kind === "partial") {
    const hit = rows.filter((r) => hexKey(r.address).slice(2).padStart(64, "0").includes(q.text) || hexKey(r.address).includes(q.text));
    return { rows: hit, mapped: [], note: hit.length ? null : "No holder address contains that." };
  }
  const want = new Set<string>();
  const mapped: string[] = [];
  if (q.kind === "starknet" || q.kind === "evm") want.add(q.starknet);
  if (q.kind === "evm" || q.kind === "solana") {
    const src = q.kind === "evm" ? q.evm : q.solana;
    for (const l of links) if (l.kind === q.kind && l.source === src) { const k = hexKey(l.address); if (!mapped.includes(k)) mapped.push(k); want.add(k); }
  }
  const hit = rows.filter((r) => want.has(hexKey(r.address)));
  let note: string | null = null;
  if (q.kind === "evm" || q.kind === "solana") {
    const label = q.kind === "evm" ? "An EVM" : "A Solana";
    if (!mapped.length) note = `${label} address is not a Starknet holder itself. Its STARKPad account (opened with the wallet's signature on starkpad.fun) holds the tokens: open it in this browser once, or paste that Starknet address.`;
    else if (!hit.length) note = `Its STARKPad account ${mapped.map(short).join(", ")} holds none of this token now.`;
  } else if (!hit.length) note = "This Starknet address holds none of this token now.";
  return { rows: hit, mapped, note };
}

const short = (a: string) => (a.length > 12 ? `${a.slice(0, 6)}…${a.slice(-4)}` : a);
/** "EVM 0x5023…f215" / "SOL 7xKX…AsU": the wallet behind a holder row, for its tag. */
export const linkTag = (l: WalletLink): string => `${l.kind === "evm" ? "EVM" : "SOL"} ${short(l.source)}`;
