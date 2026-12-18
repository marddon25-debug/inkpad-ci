// Error text from viem / starknet.js carries the RPC URL it called ("URL: https://…/<key>"), which may hold a key.
// Before any such text reaches a log or a caller: every URL becomes its origin-free placeholder, and anything that
// looks like a long key/token is masked (audit 2026-12-07 LOW-2). Pure: tested in scripts/server-audit-1207.test.mjs.
export function redactUrls(text: unknown, max = 300): string {
  return String(text ?? "")
    .replace(/\b(?:https?|wss?):\/\/[^\s"'<>)]+/gi, "<url>")
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, (m) => (/^0x[0-9a-fA-F]+$/.test(m) ? m : "<redacted>"))
    .slice(0, max);
}
