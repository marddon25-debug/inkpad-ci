// INK Launcher's link-preview cards (1200 x 630), drawn by next/og: one for the site, one per token. Colours are INK
// Launcher's own (lib/inkpad/site.ts). next/og reads a small part of CSS: hex colour stops only, linear gradients only.
import { ImageResponse } from "next/og";
import { INKPAD } from "@/lib/inkpad/site";

export const INK_CARD_SIZE = { width: 1200, height: 630 };
const BG = INKPAD.themeColor;
const FG = "#F6F4FF";
const MUT = "#A9A3BD";

/** The mark: Ink's purple disc with the three columns. */
export function InkCardMark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64">
      <circle cx="32" cy="32" r="32" fill={INKPAD.accent} />
      <path d="M14.5 58.79V36A5 5 0 0 1 24.5 36V63.11A32 32 0 0 1 14.5 58.79ZM27 63.61V17A5 5 0 0 1 37 17V63.61A32 32 0 0 1 27 63.61ZM39.5 63.11V27.5A5 5 0 0 1 49.5 27.5V58.79A32 32 0 0 1 39.5 63.11Z" fill="#FFFFFF" />
    </svg>
  );
}

const frame = { width: "100%", height: "100%", display: "flex", flexDirection: "column", justifyContent: "space-between", backgroundColor: BG, backgroundImage: `linear-gradient(135deg, #2A1560, ${BG} 52%, #1B1233)`, padding: 64, color: FG } as const;

function Foot({ host }: { host: string }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 18 }}><InkCardMark size={48} /><div style={{ fontSize: 32, fontWeight: 700 }}>{INKPAD.name}</div></div>
      <div style={{ fontSize: 28, color: INKPAD.accent2 }}>{host}</div>
    </div>
  );
}

/** Served again after five minutes: a price on a shared card may be a few minutes old. */
const CACHE = { "cache-control": "public, max-age=300, s-maxage=300, stale-while-revalidate=86400" };

export function inkSiteCard(host: string): ImageResponse {
  return new ImageResponse(
    (
      <div style={frame}>
        <InkCardMark size={132} />
        <div style={{ display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: 88, fontWeight: 800, lineHeight: 1.08 }}>Launch, trade and earn</div>
          <div style={{ fontSize: 88, fontWeight: 800, lineHeight: 1.08, color: INKPAD.accent2 }}>{`on ${INKPAD.chainLabel}.`}</div>
        </div>
        <Foot host={host} />
      </div>
    ),
    { ...INK_CARD_SIZE, headers: CACHE },
  );
}

export function inkTokenCard(t: { symbol: string; name: string; logo: string; stats: { k: string; v: string }[] }, host: string): ImageResponse {
  return new ImageResponse(
    (
      <div style={frame}>
        <div style={{ display: "flex", alignItems: "center", gap: 34 }}>
          {t.logo ? (
            <img src={t.logo} width={164} height={164} style={{ width: 164, height: 164, borderRadius: 40, objectFit: "cover" }} alt="" />
          ) : (
            <div style={{ width: 164, height: 164, borderRadius: 40, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 64, fontWeight: 800, color: FG, backgroundImage: `linear-gradient(135deg, ${INKPAD.accent}, ${INKPAD.accent2})` }}>{(t.symbol || "?").slice(0, 2).toUpperCase()}</div>
          )}
          <div style={{ display: "flex", flexDirection: "column", maxWidth: 840 }}>
            <div style={{ fontSize: 84, fontWeight: 800, lineHeight: 1.05 }}>{`$${t.symbol.slice(0, 14)}`}</div>
            <div style={{ fontSize: 36, color: MUT, marginTop: 8 }}>{t.name.slice(0, 40)}</div>
          </div>
        </div>
        <div style={{ display: "flex", gap: 72 }}>
          {t.stats.map((s) => (
            <div key={s.k} style={{ display: "flex", flexDirection: "column" }}>
              <div style={{ fontSize: 24, color: MUT, letterSpacing: 2 }}>{s.k}</div>
              <div style={{ fontSize: 54, fontWeight: 700, marginTop: 6 }}>{s.v}</div>
            </div>
          ))}
        </div>
        <Foot host={host} />
      </div>
    ),
    { ...INK_CARD_SIZE, headers: CACHE },
  );
}
