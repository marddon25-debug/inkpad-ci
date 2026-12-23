// The trade boxes' synchronous bits (slippage defaults, the launch-logo cap) and lazy loaders for their quote/sign code.
// lib/client/exec.ts (~14 KB gz) and lib/client/arcSwap.ts + their ABIs and viem wallet actions were in every token
// page's first load because the boxes imported them at the top. The boxes call them only from effects and handlers,
// so they now load on first need (an amount typed, a focus, Connect), warmed once the page is idle so the first
// quote never waits on a download (2026-11-11, /token first-load 647 → ~609 KB gz). exec.ts re-exports the constants:
// every other importer is unchanged.
// No imports: this module must stay tiny.

/** 2%: tight enough that a sandwich cannot pay for itself, loose enough that an honest
 *  fill in the next block (curve moves, tax steps down, a rival buy lands first) still
 *  goes through instead of reverting and burning the user's gas. */
export const DEFAULT_SLIPPAGE_BPS = 200;
export const MAX_SLIPPAGE_BPS = 5000; // 50% - past this the setting is not protection any more
/** Warn (never block) above this. Covers the 1% platform fee + 0.3% pool fee + a normal
 *  creator tax without crying wolf, so it only fires on a thin book or a live anti-snipe tax. */
export const HIGH_IMPACT_BPS = 500;

export function clampSlippageBps(v: number | undefined): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return DEFAULT_SLIPPAGE_BPS;
  const n = Math.round(v);
  if (n < 1) return 1; // 0 makes minOut == the quote exactly, which any rounding reverts
  return n > MAX_SLIPPAGE_BPS ? MAX_SLIPPAGE_BPS : n;
}

/** The launch metadata's logo cap (the renderer enforces the same one). */
export const LOGO_MAX_CHARS = 4200;

/**
 * A data-URI metadata whose logo is over LOGO_MAX_CHARS loses the logo field, never the rest
 * (a full utility launch legitimately runs ~5.5KB with pitch + socials + a normal ~2.4KB logo,
 * and must NOT lose its logo). Shared by every launch venue. metadataURI is immutable once
 * launched, so a caller that gets `logoStripped` MUST tell the user the icon is gone for good.
 */
export function stripOversizeLogo(uri: string): { metadataURI: string; logoStripped: boolean } {
  const ci = uri.indexOf(",");
  if (ci < 0) return { metadataURI: uri, logoStripped: false };
  try {
    const j = JSON.parse(uri.slice(ci + 1));
    if (typeof j.logo === "string" && j.logo.length > LOGO_MAX_CHARS) {
      delete j.logo;
      return { metadataURI: uri.slice(0, ci + 1) + JSON.stringify(j), logoStripped: true };
    }
  } catch {
    /* leave as-is */
  }
  return { metadataURI: uri, logoStripped: false };
}

// One download each, shared by every box on the page. A failed download is retried on the next call.
let execP: Promise<typeof import("@/lib/client/exec")> | null = null;
let arcSwapP: Promise<typeof import("@/lib/client/arcSwap")> | null = null;
let directSellP: Promise<typeof import("@/lib/client/directSell")> | null = null;
export const loadExec = () => (execP ??= import("@/lib/client/exec").catch((e) => { execP = null; throw e; }));
/** The same for a button that is about to send: in words when it does not come. The next press asks for it again. */
export const execNow = () => loadExec().catch(() => { throw new Error("The page could not load what this needs. Check your connection, then press again."); });
export const loadArcSwap = () => (arcSwapP ??= import("@/lib/client/arcSwap").catch((e) => { arcSwapP = null; throw e; }));
export const loadDirectSell = () => (directSellP ??= import("@/lib/client/directSell").catch((e) => { directSellP = null; throw e; }));

/** Fetch the quote/sign code without waiting for it: on first focus or hover of an amount field, on Connect, and once
 *  the page is idle after first paint. Errors are ignored here; the call that needs the code retries. */
export function warmTradeCode(): void {
  void loadExec().catch(() => {});
  void loadArcSwap().catch(() => {});
}

let idleArmed = false;
/** warmTradeCode once the browser is idle (or after 2 s where requestIdleCallback is missing). Call from a mount effect. */
export function warmTradeCodeWhenIdle(): void {
  if (idleArmed || typeof window === "undefined") return;
  idleArmed = true;
  const w = window as Window & { requestIdleCallback?: (cb: () => void, o?: { timeout: number }) => number };
  if (w.requestIdleCallback) w.requestIdleCallback(warmTradeCode, { timeout: 4_000 });
  else setTimeout(warmTradeCode, 2_000);
}
