// The message the platform owner signs to read the top-traders snapshot (shared by the page and
// app/api/copytrade/traders). The time it was signed rides in the bytes, so a captured blob only
// opens the list for TRADERS_SIG_TTL_MS: 12 h, so a dashboard left open keeps refreshing on one
// signature (it reads public on-chain stats; nothing it opens can move funds).
export const TRADERS_SIG_TTL_MS = 12 * 60 * 60_000;
export const tradersMessage = (at: number) => `UniPad: read the copytrade top-traders list\nat: ${Math.floor(at)}`;
