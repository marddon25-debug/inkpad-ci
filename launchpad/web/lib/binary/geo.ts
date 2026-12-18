// Geo gate of the Up / Down markets. Pure: country in, decision out. The API route
// (app/api/binary/geo) feeds it the country the edge reports; the page hides the ticket when the
// answer is no. This is the SOFT gate. The hard gate is on chain: BinaryRounds asks its access
// gate (AllowListGate) on every new bet, and neither gate can ever hold back a claim or refund.
//
// The list below is a STARTING list for counsel to edit, not legal advice: places where retail
// binary options are banned or licence-only, plus comprehensively sanctioned countries.
// Config: NEXT_PUBLIC_BINARY_GEO = "block" (default) | "off" (local development only);
//         NEXT_PUBLIC_BINARY_BLOCKED = "US,GB,..." replaces the list;
//         NEXT_PUBLIC_BINARY_ALLOWED = "AE,..." switches to allow-list mode (only these pass).

const EEA = ["AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU", "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE", "IS", "LI", "NO"];

export const DEFAULT_BLOCKED: string[] = [
  "US", // binary options only on CFTC-regulated exchanges
  "CA", // CSA ban (MI 91-102)
  "GB", // FCA retail ban
  "AU", // ASIC product intervention
  "IL", // ISA ban, including offering abroad from Israel
  ...EEA, // ESMA measure, made permanent by national regulators
  "CH", "NZ", "JP", "SG", "HK", "KR", "TR", "BR", "IN", "CN", // licence-only or prohibited retail derivatives / wagering
  "CU", "IR", "KP", "SY", "RU", "BY", // sanctions
];

export interface GeoConfig {
  mode: "block" | "off";
  blocked: string[];
  /** When non-empty, ONLY these countries pass. */
  allowed: string[];
}

const list = (s: string | undefined) => (s ?? "").split(",").map((x) => x.trim().toUpperCase()).filter((x) => /^[A-Z]{2}$/.test(x));

export function geoConfig(env: Record<string, string | undefined>): GeoConfig {
  const blocked = list(env.NEXT_PUBLIC_BINARY_BLOCKED);
  return {
    mode: env.NEXT_PUBLIC_BINARY_GEO === "off" ? "off" : "block",
    blocked: blocked.length ? blocked : DEFAULT_BLOCKED,
    allowed: list(env.NEXT_PUBLIC_BINARY_ALLOWED),
  };
}

export type GeoReason = "ok" | "gate-off" | "blocked-country" | "not-on-allow-list" | "unknown-country";

export interface GeoDecision {
  allowed: boolean;
  reason: GeoReason;
  country: string | null;
}

/** Fail closed: with the gate on, a visitor whose country the edge did not report is refused. */
export function geoDecision(country: string | null | undefined, cfg: GeoConfig): GeoDecision {
  const c = country && /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : null;
  if (cfg.mode === "off") return { allowed: true, reason: "gate-off", country: c };
  // XX = unknown, T1 = Tor exit (Cloudflare's codes)
  if (!c || c === "XX" || c === "T1") return { allowed: false, reason: "unknown-country", country: null };
  if (cfg.allowed.length) return cfg.allowed.includes(c) ? { allowed: true, reason: "ok", country: c } : { allowed: false, reason: "not-on-allow-list", country: c };
  if (cfg.blocked.includes(c)) return { allowed: false, reason: "blocked-country", country: c };
  return { allowed: true, reason: "ok", country: c };
}

/** The visitor's country from the edge headers this app sits behind (Cloudflare, Vercel, Fly). */
export function countryFromHeaders(get: (name: string) => string | null): string | null {
  return get("cf-ipcountry") || get("x-vercel-ip-country") || get("fly-client-country") || null;
}
