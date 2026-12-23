// The one text a visitor signs to open their INK Launcher bundle wallets. The signature IS the wallets: the keys are made
// from it in the browser (lib/bundleDerive.ts), so the same wallet signing the same text gets the same bundle wallets back.
// FIXED FOREVER: one changed letter gives every visitor a different, empty set. scripts/inkpad-site.test.mjs pins it.
export const INK_BUNDLE_TEXT =
  "INK Launcher bundle wallets\n\nSign to open your bundle wallets on inklauncher.fun. This signature makes the wallets your bundle buys use, and anyone who has it controls their funds. Never share it, and never sign this text on another site. Signing costs nothing and sends no transaction.";

/** Where this browser keeps the list of them (ids only, no keys): apart from the list the shared desk's own text made. */
export const inkSetKey = (key: string): string => `${key}:ink`;

/** A wallet's result in the desk's list, in the words the rest of the site uses. */
export const INK_LEG_WORD: Record<string, string> = { queued: "Waiting", funding: "Funding", sent: "Sent", done: "Landed", failed: "Failed", skipped: "Sat out" };

/** The Unlock button while the wallet is asked for its signature (lib/inkpad/bundleSeed.ts: twice in a browser's first unlock). */
export const inkAsking = ({ n, of }: { n: number; of: number }): string => (of > 1 ? `${n} of ${of} · Sign in your wallet` : "Sign in your wallet");

/** What a sweep leaves in each wallet, and what a buy leaves it for its own transactions, in wei. Ink is cheap: the dearest trade
 *  seen cost 0.0000027 ETH, a plain payment 0.00000012 (receipts of one minute on 2026-12-22, the L1 part included). */
export const INK_GAS_KEEP = 2_000_000_000_000n; // 0.000002 ETH
export const INK_BUY_ROOM = 50_000_000_000_000n; // 0.00005 ETH
/** A wallet's row when its transaction has no receipt after a while. */
export const INK_LATE_ROW = "Ink has not confirmed it yet";
