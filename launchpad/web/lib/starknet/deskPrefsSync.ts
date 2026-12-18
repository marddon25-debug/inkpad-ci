// The bundle desk's prefs sync engine (lib/starknet/deskPrefs.ts has the data rules). No browser globals and no React:
// the network, the local copy and the timers are handed in, so node --test drives it (scripts/starknet-desk-prefs.test.mjs)
// and lib/client/deskPrefs.ts wires it to localStorage, fetch and the desk's stores.
//
// Rules: this browser's copy is always written first and the UI never waits on the network; signed in, a change is
// PUT after DESK_PREFS_DEBOUNCE_MS (a Reset layout at once); on sign-in the server copy is read once and decideSync
// says load or upload; any network failure leaves the desk exactly as it was, on this browser's copy.
import { DESK_PREFS_DEBOUNCE_MS, DESK_PREFS_MAX_BYTES, decideSync, parseDeskPrefs, prefsBytes, type DeskPrefs } from "./deskPrefs";

export interface SyncAuth { id: string; headers: Record<string, string> }
export interface SyncState {
  /** "wallet" = the server holds this desk for the signed-in wallet; "browser" = this browser only */
  mode: "wallet" | "browser";
  /** the one-line note after the server copy was loaded ("" = none) */
  note: string;
  /** signed in but the last read / write did not reach the server (still saved in this browser) */
  offline: boolean;
  /** signed in and the first read is still on its way */
  loading: boolean;
  /** this browser's copy is over the size cap: kept here only */
  tooBig: boolean;
}
export interface SyncDeps {
  fetchJson: (method: "GET" | "PUT", headers: Record<string, string>, body?: unknown) => Promise<{ status: number; body: unknown }>;
  readLocal: () => DeskPrefs;
  applyLocal: (p: DeskPrefs) => void;
  /** the server refused the session (401): the caller drops its cached token */
  onUnauthorized?: (auth: SyncAuth) => void;
  setTimer?: (f: () => void, ms: number) => unknown;
  clearTimer?: (t: unknown) => void;
  debounceMs?: number;
  now?: () => number;
}

export function createDeskPrefsSync(d: SyncDeps) {
  const setT = d.setTimer ?? ((f, ms) => setTimeout(f, ms));
  const clrT = d.clearTimer ?? ((t) => clearTimeout(t as ReturnType<typeof setTimeout>));
  const debounce = d.debounceMs ?? DESK_PREFS_DEBOUNCE_MS;
  const now = d.now ?? Date.now;
  let auth: SyncAuth | null = null;
  let ready = false; // the sign-in read has finished (until then local changes wait for its decision)
  let gen = 0;
  let timer: unknown = null;
  let state: SyncState = { mode: "browser", note: "", offline: false, loading: false, tooBig: false };
  const subs = new Set<() => void>();
  const set = (p: Partial<SyncState>) => { state = { ...state, ...p }; subs.forEach((f) => f()); };

  const unauthorized = (a: SyncAuth) => { if (auth === a) { auth = null; ready = false; set({ mode: "browser", loading: false, offline: false }); } d.onUnauthorized?.(a); };

  async function put(): Promise<boolean> {
    const a = auth, g = gen;
    if (!a || !ready) return false;
    const local = { ...d.readLocal(), at: now() };
    if (prefsBytes(local) > DESK_PREFS_MAX_BYTES) { set({ tooBig: true }); return false; }
    try {
      const r = await d.fetchJson("PUT", a.headers, { prefs: local });
      if (g !== gen) return false;
      if (r.status === 401) { unauthorized(a); return false; }
      if (r.status === 413) { set({ tooBig: true }); return false; }
      if (r.status !== 200) { set({ offline: true }); return false; }
      set({ mode: "wallet", offline: false, tooBig: false });
      return true;
    } catch {
      if (g === gen) set({ offline: true });
      return false;
    }
  }

  async function signInRead(a: SyncAuth, g: number) {
    try {
      const r = await d.fetchJson("GET", a.headers);
      if (g !== gen) return;
      if (r.status === 401) { unauthorized(a); return; }
      if (r.status !== 200) { set({ loading: false, offline: true }); return; }
      const raw = (r.body as { prefs?: unknown } | null)?.prefs;
      const server = raw ? parseDeskPrefs(raw) : null;
      const decision = decideSync(server && server.ok ? server.prefs : null, d.readLocal());
      ready = true;
      if (decision.action === "load") {
        d.applyLocal(decision.prefs);
        set({ mode: "wallet", loading: false, offline: false, note: decision.note });
      } else if (decision.action === "upload") {
        set({ loading: false });
        await put();
      } else {
        set({ mode: "wallet", loading: false, offline: false });
      }
    } catch {
      if (g === gen) set({ loading: false, offline: true });
    }
  }

  return {
    getState: () => state,
    subscribe(f: () => void) { subs.add(f); return () => { subs.delete(f); }; },
    /** The signed-in wallet (null = signed out). A new header for the same wallet (a renewed signature) only swaps it. */
    setAuth(next: SyncAuth | null): Promise<void> {
      if (next && auth && next.id === auth.id) { auth = next; return Promise.resolve(); }
      if (!next && !auth) return Promise.resolve();
      gen++;
      if (timer !== null) { clrT(timer); timer = null; }
      auth = next;
      ready = false;
      if (!next) { set({ mode: "browser", note: "", offline: false, loading: false }); return Promise.resolve(); }
      set({ loading: true, note: "", offline: false });
      return signInRead(next, gen);
    },
    /** A pref changed (already saved in this browser): PUT after the debounce when signed in. */
    changed() {
      if (!auth || !ready) return;
      if (timer !== null) clrT(timer);
      timer = setT(() => { timer = null; void put(); }, debounce);
    },
    /** PUT now (Reset layout). */
    flush(): Promise<boolean> {
      if (timer !== null) { clrT(timer); timer = null; }
      return put();
    },
    clearNote() { if (state.note) set({ note: "" }); },
  };
}
export type DeskPrefsSync = ReturnType<typeof createDeskPrefsSync>;
