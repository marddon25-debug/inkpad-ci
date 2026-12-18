// What the Starknet bundle desk accepts and how it words refusals, from the live desk logs (site.log, 2026-12-12: 141
// errors). Pure helpers: no network, no keys. Tested by scripts/starknet-bundle-logs.test.mjs.

/** The token address in what was pasted: a bare address, or a starkpad.fun / terminal / explorer URL holding one (the
 *  longest 0x-hex run wins: a URL can also carry a short id). Anything else comes back trimmed, unchanged. */
export function pickTokenInput(raw: string): string {
  const t = (raw ?? "").trim();
  if (/^0x[0-9a-fA-F]{1,64}$/.test(t)) return t;
  const hits = [...t.matchAll(/0x[0-9a-fA-F]{20,64}(?![0-9a-fA-F])/g)].map((m) => m[0]);
  if (!hits.length) return t;
  return hits.reduce((a, b) => (b.length > a.length ? b : a));
}

/** Whether a contract class's ABI is an account's (it validates transactions or signatures): a wallet, not a token. */
export function isAccountAbi(abi: unknown): boolean {
  let s: string;
  try { s = typeof abi === "string" ? abi : JSON.stringify(abi ?? ""); } catch { return false; }
  return /"(__validate__|__execute__|is_valid_signature|isValidSignature)"/.test(s);
}

export const TOKEN_TEXT = {
  wallet: "That's a wallet, not a token. Paste the token's contract address (or its STARKPad page link).",
  notFound: "Not found yet. Just launched? Try again in a few seconds.",
  notToken: "That address is not an ERC-20 token on Starknet.",
  notAddress: "That isn't a Starknet address. Paste the token's contract address or its STARKPad page link.",
  slow: "Starknet is slow to answer right now, so this token couldn't be checked. Try Load again in a moment.",
} as const;

/** An amount as typed: "1,000", "1 000", "10 STRK", "0,5" (a decimal comma) all read; "" when nothing usable. */
export function cleanAmount(v: string): string {
  let s = (v ?? "").trim().replace(/[^0-9.,]/g, "");
  if (!s) return "";
  // one comma followed by 1-2 or 4+ digits and no dot: a decimal comma ("0,5"); otherwise commas group thousands
  if (!s.includes(".") && /^\d*,\d{1,2}$|^\d*,\d{4,}$/.test(s)) s = s.replace(",", ".");
  s = s.replace(/,/g, "");
  const m = /^\d*(?:\.\d*)?/.exec(s)?.[0] ?? "";
  return m === "." ? "" : m;
}

/** A wallet's leg that failed only because it can't pay its own gas (the desk then offers a top-up and a retry). */
export const isGasShort = (note: string | undefined): boolean => /not enough STRK for (gas|this trade and its gas)/i.test(note ?? "");

/** The server's sell refusal for a pool with no quote side ("nobody has bought X yet") is wrong for a pool that was
 *  bought and then sold back down to nothing: the desk shows one sentence for both. */
export function poolEmptyText(msg: string): string {
  return /nobody has bought .* yet: its pool holds no/i.test(msg ?? "") ? "The pool has no STRK left to sell into. Nothing was sent" : msg;
}

/** A refused dry run in plain words (nothing was sent). The node's text nests the reason under execution_error with the
 *  class hash first, so the old pick showed "Dry run refused: class_hash:" (live log). The short strings the contracts
 *  revert with ('...') are what explain it. */
export function dryRunText(raw: string): string {
  const m = String(raw ?? "");
  if (/insufficient|exceed.*balance|balance.*(low|exceed)|u256_sub Overflow/i.test(m)) return "not enough STRK for this trade and its gas: nothing was sent";
  if (/contract not found|is not deployed|undeployed|Requested contract address .* is not deployed/i.test(m)) return "this wallet's account isn't deployed yet: fund it with STRK so it can deploy, then try again. Nothing was sent";
  if (/invalid signature|signature.*invalid|validate.*fail|is_valid_signature/i.test(m)) return "this wallet's key doesn't sign for this account (an imported key of another wallet type?): nothing was sent";
  if (/ENTRYPOINT_NOT_FOUND|entry ?point .*not found/i.test(m)) return "this account's wallet type can't run this transaction: nothing was sent";
  const quoted = [...m.matchAll(/\('([^']{2,80})'\)|"([A-Za-z][A-Za-z0-9 _/:.-]{3,80})"(?=\s*[,\]}])/g)]
    .map((x) => (x[1] ?? x[2] ?? "").trim())
    .filter((x) => !/^(0x[0-9a-f]+|class_hash|contract_address|selector|error|execution_error|revert_error|Failure reason|ENTRYPOINT_FAILED|argent\/multicall-failed|Execution failed)$/i.test(x));
  const why = quoted[quoted.length - 1] ?? m.match(/(?:Failure reason|revert(?:ed)? reason)[^A-Za-z0-9]*([A-Za-z][^"\\]{1,90})/i)?.[1];
  return `dry run refused${why ? `: ${why.trim()}` : ""}: nothing was sent`;
}

// ── u30: the token impossible to miss, wallets from another token, measured timings ──

/** "just now", "5 min ago", "3 h ago", "2 d ago" (null for an unknown or future time). */
export function ageText(atMs: number | null | undefined, now = Date.now()): string | null {
  if (!atMs || !Number.isFinite(atMs) || atMs > now + 60_000) return null;
  const s = Math.max(0, Math.floor((now - atMs) / 1000));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86_400)} d ago`;
}

const feltEq = (a: string, b: string) => { try { return BigInt(a) === BigInt(b); } catch { return false; } };

/** The warning for a run on a token other than the owner's newest launch (the 112k STRK into the old token, 2026-12-12):
 *  null when the owner launched nothing with a known time, or the newest launch IS the desk's token. */
export function newerLaunchWarning(launches: readonly { token: string; symbol: string; at?: number }[], desk: { address: string; symbol: string }, now = Date.now()): string | null {
  const newest = launches.filter((l) => typeof l.at === "number" && l.at > 0).sort((a, b) => b.at! - a.at!)[0];
  if (!newest || feltEq(newest.token, desk.address)) return null;
  const age = ageText(newest.at, now) ?? "recently";
  return `You launched $${newest.symbol} ${age === "just now" ? "just now" : age}; this run trades $${desk.symbol} (${desk.address.slice(0, 6)}…${desk.address.slice(-4)}). Check the contract before confirming.`;
}

/** "planned 4.1 s · sent 6.3 s · confirmed 9.8 s" for a run's measured phases. */
export const timingLine = (t: { plannedMs: number; sentMs: number; confirmedMs: number }): string =>
  `planned ${(t.plannedMs / 1000).toFixed(1)} s · sent ${(t.sentMs / 1000).toFixed(1)} s · confirmed ${(t.confirmedMs / 1000).toFixed(1)} s`;

/** The other tokens this owner has desk wallet sets for on this browser: their localStorage keys start with `prefix`
 *  (setKey(chain, owner, "")). The current token is left out; the token is the key's tail. */
export function otherSetTokens(keys: readonly string[], prefix: string, current: string): string[] {
  const out: string[] = [];
  for (const k of keys) {
    if (!k.startsWith(prefix)) continue;
    const t = k.slice(prefix.length);
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(t) || feltEq(t, current) || out.some((x) => feltEq(x, t))) continue;
    out.push(t);
  }
  return out;
}

/** An amount field's value after a keystroke or a paste (UX pass 2026-12-12: the desk's fields dropped a typed decimal
 *  comma, so "0,5" became "05"). A paste (more than one character at once) reads like cleanAmount ("1,000" = 1000); while
 *  typing, the first comma or dot is the decimal point ("0," then "0,5" = "0.5"), other characters are dropped. */
export function typedAmount(next: string, prev = ""): string {
  const v = next ?? "";
  if (v.length - (prev ?? "").length > 1) return cleanAmount(v);
  let s = v.replace(/[^0-9.,]/g, "").replace(/,/g, ".");
  const dot = s.indexOf(".");
  if (dot >= 0) s = s.slice(0, dot + 1) + s.slice(dot + 1).replace(/\./g, "");
  return s;
}

/** Selects a field's text on focus, so a new amount replaces the old one (a tap on a phone, a click or Tab here). */
export const selectOnFocus = (e: { currentTarget: { select: () => void } }) => { try { e.currentTarget.select(); } catch { /* not a text field */ } };
