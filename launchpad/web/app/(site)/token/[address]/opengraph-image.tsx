import { ImageResponse } from "next/og";
import { headers } from "next/headers";
import { isUnipadHost } from "@/lib/site";
import { getChain, v2DexName } from "@/lib/chains";
import { addrHues } from "@/lib/format";
import { ogStats } from "@/lib/ogStats";
import { findToken } from "@/lib/server/tokenInfo";
import { ChainMark } from "@/components/ChainMarks";

/**
 * Per-token social card. A shared token link used to unfurl as the generic site card, so
 * every launch looked identical on X, Telegram and Discord - which is exactly where a
 * launch is shared. next/og is a Next 14 capability, so this adds no dependency.
 *
 * Runtime stays nodejs (the default): resolving the token pulls in lib/server/read, which
 * uses node:dns and node:http and cannot run on the edge.
 *
 * satori (what next/og renders with) parses a NARROW subset of CSS, and the failures CRASH
 * the render rather than degrading. Two that cost real time to find:
 *   - a gradient's colour stops must be plain hex. Its parser splits stops on commas, so
 *     ANY function call inside - hsl(), rgb(), in either the modern or the legacy syntax -
 *     breaks the tokenizer with "Missing )". Hence hslHex/mix below.
 *   - linear-gradient only, not layered radials with explicit sizes.
 * Check both before restyling this.
 */

/** hsl -> #rrggbb, so a gradient stop is never a function call. */
function hslHex(h: number, s: number, l: number): string {
  const S = s / 100;
  const L = l / 100;
  const k = (n: number) => (n + h / 30) % 12;
  const a = S * Math.min(L, 1 - L);
  const f = (n: number) => Math.round(255 * (L - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))));
  return `#${[f(0), f(8), f(4)].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

/** Blend two #rrggbb colours - a pre-mixed tint instead of an alpha stop. */
function mix(a: string, b: string, t: number): string {
  const p = (c: string) => [1, 3, 5].map((i) => parseInt(c.slice(i, i + 2), 16));
  const [r1, g1, b1] = p(a);
  const [r2, g2, b2] = p(b);
  const c = (x: number, y: number) => Math.round(x + (y - x) * t).toString(16).padStart(2, "0");
  return `#${c(r1, r2)}${c(g1, g2)}${c(b1, b2)}`;
}
export const size = { width: 1200, height: 630 };
export const contentType = "image/png";
export const alt = "Token on UniPad";
// Cards are fetched by crawlers, not humans. Cache hard; a price on a social card being a
// few minutes old is expected, and re-rendering per unfurl is pure waste.
export const revalidate = 300;

/**
 * The logo is creator-supplied on-chain data, and satori decodes it for real: a declared
 * png that is not a png throws mid-stream, which cannot be caught (ImageResponse renders
 * while it pipes) and would 500 that token's card forever. So the declared type is checked
 * against the actual file signature, and anything else falls back to the generated glyph.
 * webp/gif are excluded for the same reason - satori will not decode them.
 */
const OG_LOGO = /^data:image\/(png|jpe?g);base64,([A-Za-z0-9+/]+=*)$/;

function usableLogo(logo: string | undefined): string {
  const m = OG_LOGO.exec(logo ?? "");
  if (!m) return "";
  try {
    const head = Buffer.from(m[2].slice(0, 16), "base64");
    const isPng = head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47;
    const isJpg = head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    return (m[1] === "png" ? isPng : isJpg) ? (logo as string) : "";
  } catch {
    return "";
  }
}

const BG = "#0a0713";
const FG = "#f4f1fb";
const MUT = "#9d95b8";

export default async function Image({ params }: { params: Promise<{ address: string }> }) {
  const { address: routeAddress } = await params;
  // unipad.family's cards carry UniPad's name (the same server serves UniPad's and UniPad's).
  const h = await headers();
  const brand = isUnipadHost(h.get("x-forwarded-host") ?? h.get("host")) ? "UniPad" : "UniPad";
  const address = String(routeAddress ?? "");
  const hit = /^0x[0-9a-fA-F]{40}$/.test(address) ? await findToken(address.toLowerCase()).catch(() => null) : null;
  const t = hit?.token ?? null;
  const cfg = getChain(hit?.chain);

  const symbol = t?.symbol || "TOKEN";
  const name = t?.name || "Not found";
  const [h1, h2] = addrHues(t?.address || address || "0x00");
  const logo = usableLogo(t?.logo);
  const accent = cfg.color;
  // Still bonding picks the venue label: a graduated curve on a v2 chain trades on a
  // PancakeSwap (or Uniswap-v2) PAIR. Never a hard-coded "Uniswap v3" - a share card that
  // names the wrong venue sends people to a pool that does not exist.
  const preLp = !!t && t.mode === "CURVE" && !t.graduated;
  const venue = !t ? "" : preLp ? "Bonding curve" : t.gradV2 ? v2DexName(cfg) : "Uniswap v3";

  const chips = [venue, t?.kyc ? "KYC creator" : ""].filter(Boolean);
  // WHAT THIS CARD IS ALLOWED TO CLAIM, decided in `lib/ogStats.ts` because a metadata route's
  // default export cannot be called from a proof without rendering a PNG - and this is the one
  // surface where a caveat is impossible, so it is the last place to accept an unproven branch.
  // Both figures are `<quote units> * <the quote asset's USD price>`; with that reference
  // refused the dollar figure is REPLACED by the reading it came from, not softened.
  const stats = ogStats(t);

  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          flexDirection: "column",
          justifyContent: "space-between",
          backgroundColor: BG,
          backgroundImage: `linear-gradient(135deg, ${mix(BG, accent, 0.24)}, ${BG} 46%, ${mix(BG, cfg.accent2, 0.18)})`,
          padding: 64,
          color: FG,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 28 }}>
          {logo ? (
            <img src={logo} width={148} height={148} style={{ width: 148, height: 148, borderRadius: 36, objectFit: "cover" }} alt="" />
          ) : (
            <div
              style={{
                width: 148,
                height: 148,
                borderRadius: 36,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontSize: 58,
                fontWeight: 800,
                color: BG,
                backgroundImage: `linear-gradient(135deg, ${hslHex(h1, 85, 58)}, ${hslHex(h2, 80, 46)})`,
              }}
            >
              {symbol.slice(0, 2).toUpperCase()}
            </div>
          )}
          <div style={{ display: "flex", flexDirection: "column", maxWidth: 860 }}>
            <div style={{ fontSize: 74, fontWeight: 800, lineHeight: 1.05 }}>{symbol.slice(0, 14)}</div>
            <div style={{ fontSize: 34, color: MUT, marginTop: 8 }}>{name.slice(0, 44)}</div>
          </div>
        </div>

        <div style={{ display: "flex", gap: 14 }}>
          {chips.map((c) => (
            <div
              key={c}
              style={{
                display: "flex",
                fontSize: 24,
                fontWeight: 600,
                color: FG,
                border: "1px solid rgba(255,255,255,0.14)",
                backgroundColor: "rgba(255,255,255,0.05)",
                borderRadius: 999,
                padding: "10px 22px",
              }}
            >
              {c}
            </div>
          ))}
        </div>

        <div style={{ display: "flex", alignItems: "flex-end", justifyContent: "space-between" }}>
          <div style={{ display: "flex", gap: 56 }}>
            {stats.map((s) => (
              <div key={s.k} style={{ display: "flex", flexDirection: "column" }}>
                <div style={{ fontSize: 22, color: MUT, letterSpacing: 2 }}>{s.k}</div>
                <div style={{ fontSize: 44, fontWeight: 700, marginTop: 6 }}>{s.v}</div>
              </div>
            ))}
          </div>
          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 26, color: MUT }}>
              <ChainMark chainKey={cfg.key} label={cfg.label} color={cfg.color} size={34} />
              {cfg.label}
            </div>
            <div style={{ fontSize: 30, fontWeight: 700, marginTop: 10, color: FG }}>{brand}</div>
          </div>
        </div>
      </div>
    ),
    size,
  );
}
