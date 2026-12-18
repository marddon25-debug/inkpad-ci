"use client";
// Tokens a Starknet account traded or received through STARKPad, remembered per account in this
// browser (≤ 20, newest first), so the portfolio also shows tokens that are neither core tokens nor
// STARKPad launches (a trending token bought on the Trade tab, a token bridged in). Display only.
const KEY = "starkpad:held:v1";
const MAX = 20;
const norm = (a: string) => { try { return "0x" + BigInt(a).toString(16); } catch { return ""; } };

function readAll(): Record<string, string[]> {
  try { const v = JSON.parse(localStorage.getItem(KEY) ?? "{}"); return v && typeof v === "object" ? v : {}; } catch { return {}; }
}

export function rememberStarknetToken(owner: string | undefined | null, token: string | undefined | null) {
  const o = norm(owner ?? "");
  const t = norm(token ?? "");
  if (!o || !t || o === "0x0" || t === "0x0") return;
  const all = readAll();
  all[o] = [t, ...(all[o] ?? []).filter((x) => x !== t)].slice(0, MAX);
  try { localStorage.setItem(KEY, JSON.stringify(all)); } catch { /* private mode */ }
}

export function heldStarknetTokens(owner: string | undefined | null): string[] {
  const o = norm(owner ?? "");
  if (!o) return [];
  const list = readAll()[o];
  return Array.isArray(list) ? list.filter((x) => typeof x === "string" && /^0x[0-9a-f]{1,64}$/.test(x)).slice(0, MAX) : [];
}
