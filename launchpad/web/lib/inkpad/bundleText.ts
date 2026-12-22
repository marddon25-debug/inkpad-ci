// The one text a visitor signs to open their INK Launcher bundle wallets. The signature IS the wallets: the keys are made
// from it in the browser (lib/bundleDerive.ts), so the same wallet signing the same text gets the same bundle wallets back.
// FIXED FOREVER: one changed letter gives every visitor a different, empty set. scripts/inkpad-site.test.mjs pins it.
export const INK_BUNDLE_TEXT =
  "INK Launcher bundle wallets\n\nSign to open your bundle wallets on inklauncher.fun. This signature makes the wallets your bundle buys use, and anyone who has it controls their funds. Never share it, and never sign this text on another site. Signing costs nothing and sends no transaction.";

/** Where this browser keeps the list of them (ids only, no keys): apart from the list the shared desk's own text made. */
export const inkSetKey = (key: string): string => `${key}:ink`;
