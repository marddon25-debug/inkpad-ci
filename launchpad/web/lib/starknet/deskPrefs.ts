// THE BUNDLE DESK'S PREFS, SAVED FOR THE SIGNED-IN WALLET (owner 2026-12-12: "make sure after section drags and
// customized, they must be saved for that wallet signature"). One blob per wallet: the layout (places, collapse,
// heights, Holder book / Trade history columns, STRK view, chart mix), wallet names + notes, "hide our wallets /
// trades", the Holder alert rules per token, the alert settings, the STRK price alerts and the recent tokens.
// Settings and public addresses only, never a key.
//
// Pure (no I/O, no React): the browser and app/api/starknet/desk-prefs run the SAME cleaning here, which is the desk's
// own parsers (parseLayout, parseLabels, parseHide, parseRules, parseAlertSettings, parseStrkAlerts, readRecentTokens)
// applied to every field. Tests: scripts/starknet-desk-prefs.test.mjs.
//
// Who the wallet is comes ONLY from an existing signed session, never from the request body:
//   - a Starknet wallet: the "STARKPad orders" SNIP-12 capability it already signs for advanced orders (x-sn-cond-auth,
//     checked by the account's own is_valid_signature, lib/server/starknet/conditions.ts);
//   - an EVM wallet: the site's account sign-in token (x-account-session, lib/server/account/session.ts).
// No new kind of signature and no new signed text.
import { parseHide, parseLabels, parseLayout, type DeskHide, type DeskLayout, type Labels } from "./deskLayout";
import { parseAlertSettings, parseRules, type AlertRule, type AlertSettings } from "./holderAlerts";
import { parseStrkAlerts, type StrkAlert } from "./strkAlerts";
import { readRecentTokens, type RecentToken } from "./deskRecent";

export const DESK_PREFS_MAX_BYTES = 64 * 1024;
/** Tokens that may carry saved alert rules (each up to 50 rules, parseRules' own cap). */
export const DESK_PREFS_MAX_ALERT_TOKENS = 100;
export const DESK_PREFS_DEBOUNCE_MS = 1_500;
export const DESK_PREFS_NOTE = "Loaded your saved desk layout";
export const DESK_PREFS_TEXT_WALLET = "Saved to your wallet";
export const DESK_PREFS_TEXT_BROWSER = "Saved in this browser (sign in to keep it on every device)";

export interface DeskPrefs {
  v: 1;
  /** ms of the last change (informational) */
  at: number;
  /** null = the default arrangement (never arranged, or Reset layout) */
  layout: DeskLayout | null;
  labels: Labels;
  hide: DeskHide;
  /** saved Holder alert rules by token (the lowercase token as the desk keys it); a token absent = its defaults */
  alerts: Record<string, AlertRule[]>;
  /** null = the defaults */
  alertSettings: AlertSettings | null;
  strkAlerts: StrkAlert[];
  recent: RecentToken[];
}

const FIELDS = ["v", "at", "layout", "labels", "hide", "alerts", "alertSettings", "strkAlerts", "recent"] as const;
const TOKEN_KEY = /^0x[0-9a-f]{1,64}$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

export const emptyDeskPrefs = (at = 0): DeskPrefs => ({ v: 1, at, layout: null, labels: {}, hide: { holders: false, trades: false }, alerts: {}, alertSettings: null, strkAlerts: [], recent: [] });

/** UTF-8 bytes of the stored form. */
export const prefsBytes = (p: unknown): number => new TextEncoder().encode(JSON.stringify(p)).length;

/** Strict read of a prefs blob (a PUT body, or what the server stored): junk shapes are REFUSED with a reason, the
 *  fields' contents are cleaned by the desk's own parsers, and the result must fit DESK_PREFS_MAX_BYTES. */
export function parseDeskPrefs(raw: unknown): { ok: true; prefs: DeskPrefs } | { ok: false; error: string } {
  const no = (error: string) => ({ ok: false as const, error });
  if (!isObj(raw)) return no("Send the desk prefs as an object.");
  if (raw.v !== 1) return no("Unknown prefs version.");
  for (const k of Object.keys(raw)) if (!(FIELDS as readonly string[]).includes(k)) return no(`Unknown field: ${k.slice(0, 40)}`);
  if (raw.at !== undefined && (typeof raw.at !== "number" || !Number.isSafeInteger(raw.at) || raw.at < 0)) return no("at: a time in ms.");
  if (raw.layout !== undefined && raw.layout !== null && !isObj(raw.layout)) return no("layout: an object or null.");
  if (raw.labels !== undefined && !isObj(raw.labels)) return no("labels: an object.");
  if (raw.hide !== undefined && !isObj(raw.hide)) return no("hide: an object.");
  if (raw.alerts !== undefined && !isObj(raw.alerts)) return no("alerts: an object of token -> rules.");
  if (raw.alertSettings !== undefined && raw.alertSettings !== null && !isObj(raw.alertSettings)) return no("alertSettings: an object or null.");
  if (raw.strkAlerts !== undefined && !Array.isArray(raw.strkAlerts)) return no("strkAlerts: a list.");
  if (raw.recent !== undefined && !Array.isArray(raw.recent)) return no("recent: a list.");
  // cheap guard before any parsing work: the raw form may not be wildly over the cap either
  if (prefsBytes(raw) > DESK_PREFS_MAX_BYTES * 2) return no("Desk prefs are too large.");

  const alerts: Record<string, AlertRule[]> = {};
  const entries = Object.entries((raw.alerts ?? {}) as Record<string, unknown>);
  if (entries.length > DESK_PREFS_MAX_ALERT_TOKENS) return no(`Alerts on at most ${DESK_PREFS_MAX_ALERT_TOKENS} tokens.`);
  for (const [k, v] of entries) {
    if (!TOKEN_KEY.test(k)) return no("alerts: keys are token addresses.");
    if (!Array.isArray(v)) return no("alerts: each token's rules are a list.");
    const rules = parseRules(JSON.stringify(v));
    if (rules.length) alerts[k] = rules; // an empty list reads as "no saved rules" (the desk's own store does the same)
  }
  const prefs: DeskPrefs = {
    v: 1,
    at: typeof raw.at === "number" ? raw.at : 0,
    layout: raw.layout ? parseLayout(JSON.stringify(raw.layout), false) : null,
    labels: parseLabels(JSON.stringify(raw.labels ?? {})),
    hide: parseHide(JSON.stringify(raw.hide ?? {})),
    alerts,
    alertSettings: raw.alertSettings ? parseAlertSettings(JSON.stringify(raw.alertSettings)) : null,
    strkAlerts: parseStrkAlerts(raw.strkAlerts ?? []),
    recent: readRecentTokens(raw.recent ?? []),
  };
  if (prefsBytes(prefs) > DESK_PREFS_MAX_BYTES) return no("Desk prefs are over 64 KB.");
  return { ok: true, prefs };
}

/** The content without the timestamp, for "is it the same arrangement". */
const content = (p: DeskPrefs) => { const n = parseDeskPrefs(p); return JSON.stringify({ ...(n.ok ? n.prefs : p), at: 0 }); };
export const samePrefs = (a: DeskPrefs, b: DeskPrefs): boolean => content(a) === content(b);
/** Nothing arranged or saved on this browser yet. */
export const isEmptyPrefs = (p: DeskPrefs): boolean => samePrefs(p, emptyDeskPrefs());

/** What sign-in does with the two copies: the server has none -> keep and upload this browser's (first sign-in keeps
 *  what the user already arranged; nothing to upload when this browser has nothing either); the server has one -> it
 *  wins, with the one-line note when it differs from this browser. */
export function decideSync(server: DeskPrefs | null, local: DeskPrefs): { action: "upload" | "none"; prefs: DeskPrefs; note: "" } | { action: "load"; prefs: DeskPrefs; note: string } {
  if (!server) return { action: isEmptyPrefs(local) ? "none" : "upload", prefs: local, note: "" };
  return { action: "load", prefs: server, note: samePrefs(server, local) ? "" : DESK_PREFS_NOTE };
}

// ── who: only a verified session names the wallet ───────────────────────────────────────────────────────────────

export const SN_AUTH_HEADER = "x-sn-cond-auth";
export const ACCOUNT_HEADER = "x-account-session";
/** The store key of a verified wallet id ("sn:0x…" / "evm:0x…"). */
export const deskPrefsKey = (id: string): string => `desk-prefs:v1:${id}`;
const SN_ID = /^sn:0x[0-9a-f]{1,64}$/, EVM_ID = /^evm:0x[0-9a-f]{40}$/;
export const validWalletId = (id: unknown): id is string => typeof id === "string" && (SN_ID.test(id) || EVM_ID.test(id));

/** The maker a Starknet capability header claims (checked afterwards by the verifier; "" when unreadable). */
export function snHeaderMaker(header: string | null | undefined): string {
  if (!header || header.length > 8_000) return "";
  try {
    const s = typeof Buffer !== "undefined" ? Buffer.from(header, "base64").toString("utf8") : atob(header);
    const m = String((JSON.parse(s) as { maker?: unknown }).maker ?? "").trim().toLowerCase();
    if (!/^0x[0-9a-f]{1,64}$/.test(m) || BigInt(m) === 0n) return "";
    return "0x" + BigInt(m).toString(16);
  } catch { return ""; }
}

export interface Verifiers {
  /** true when the request's x-sn-cond-auth is `maker`'s own valid signature */
  sn: (maker: string) => Promise<boolean>;
  /** the EVM wallet the x-account-session token speaks for, or null (absent when accounts are off) */
  evm?: () => Promise<string | null>;
}
/** The signed-in wallet id of a request, or null. A Starknet capability first (it names its own maker), then the
 *  account session. Nothing the caller sends outside the signed header can pick the wallet. */
export async function resolveDeskWallet(get: (name: string) => string | null, v: Verifiers): Promise<string | null> {
  const snHeader = get(SN_AUTH_HEADER);
  if (snHeader) {
    const maker = snHeaderMaker(snHeader);
    if (maker && (await v.sn(maker))) return `sn:${maker}`;
    return null;
  }
  if (get(ACCOUNT_HEADER) && v.evm) {
    const a = await v.evm();
    return a && /^0x[0-9a-fA-F]{40}$/.test(a) ? `evm:${a.toLowerCase()}` : null;
  }
  return null;
}

// ── the API's core (app/api/starknet/desk-prefs/route.ts wires KV and the verifiers) ───────────────────────────────

export interface PrefsStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: DeskPrefs): Promise<void>;
}
/** GET -> {prefs: DeskPrefs | null}; PUT body {prefs} -> {ok, prefs}. `who` is the verified id (null = 401). */
export async function handleDeskPrefs(method: string, who: string | null, body: unknown, store: PrefsStore, now = Date.now()): Promise<{ status: number; body: Record<string, unknown> }> {
  if (!validWalletId(who)) return { status: 401, body: { error: "Sign in with your wallet to save the desk to it." } };
  const key = deskPrefsKey(who);
  if (method === "GET") {
    const raw = await store.get(key);
    if (raw === null || raw === undefined) return { status: 200, body: { prefs: null } };
    const p = parseDeskPrefs(raw);
    return { status: 200, body: { prefs: p.ok ? p.prefs : null } };
  }
  if (method === "PUT") {
    const p = parseDeskPrefs(isObj(body) ? body.prefs : undefined);
    if (!p.ok) return { status: p.error.includes("64 KB") || p.error.includes("too large") ? 413 : 400, body: { error: p.error } };
    const prefs = { ...p.prefs, at: Math.min(p.prefs.at || now, now) };
    await store.put(key, prefs);
    return { status: 200, body: { ok: true, prefs } };
  }
  return { status: 405, body: { error: "GET or PUT." } };
}

// ── browser change signal: the desk's stores (lib/client/deskLayout.ts, deskAlerts.ts, strkAlerts.ts, the desk's
// recents) announce a saved change; lib/client/deskPrefs.ts debounces the PUT (`now` = at once, for Reset layout) ──
export const DESK_PREFS_EVENT = "starkpad:desk-prefs-changed";
export function emitDeskPrefsChanged(now = false): void {
  if (typeof window === "undefined" || typeof CustomEvent === "undefined") return;
  window.dispatchEvent(new CustomEvent(DESK_PREFS_EVENT, { detail: { now } }));
}
