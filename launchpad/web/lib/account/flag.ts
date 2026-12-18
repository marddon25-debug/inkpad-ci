// Master switch for UniPad accounts (usernames, avatars, followers, callouts). OFF by default so a
// full-tree deploy ships the feature dark: with the flag off the /api/account*, /api/callouts and
// /api/push routes answer 404 and no account UI renders. NEXT_PUBLIC_ so the browser bundle and the
// server read the same constant. (Watched SL/TP/limit orders keep their own NEXT_PUBLIC_LIVE_ORDERS.)
export const ACCOUNTS_ENABLED = process.env.NEXT_PUBLIC_ACCOUNTS === "1";
/** Chains callouts are open on. Arc first; widen once the other readers are proven. */
export const CALLOUT_CHAINS = ["arc-mainnet"] as const;
