// INK Launcher's link-preview cards (1200 x 630), drawn by next/og: one for the site, one per token. The backgrounds are
// taken from the site's own moving pictures (lib/inkpad/cardArt.ts): the mark rising from the ink, and a coin that holds
// the token's own logo. next/og has one weight of one face, so headings are thickened with an outline of their own colour.
import { ImageResponse } from "next/og";
import { INK_COIN_ART, INK_SITE_ART } from "@/lib/inkpad/cardArt";
import { INKPAD } from "@/lib/inkpad/site";
import { inkCardText } from "@/lib/inkpad/tokenMeta";
import { within } from "@/lib/within";

export const INK_CARD_SIZE = { width: 1200, height: 630 };
const FG = "#FFFFFF";
const MUT = "#DDD2FF";
const LIT = "#CDB8FF";
/** Letters on the pale coin. */
const DEEP = "#3B0FA8";
/** The coin in the background picture: its middle and radius. */
const COIN = { x: 956, y: 224, r: 144 };

const bold = (px: number, color: string = FG) => ({ color, WebkitTextStrokeWidth: `${px}px`, WebkitTextStrokeColor: color }) as const;
const frame = { width: "100%", height: "100%", display: "flex", position: "relative", backgroundColor: INKPAD.themeColor, color: FG } as const;

function Art({ src }: { src: string }) {
  return <img src={src} width={INK_CARD_SIZE.width} height={INK_CARD_SIZE.height} style={{ position: "absolute", left: 0, top: 0, width: INK_CARD_SIZE.width, height: INK_CARD_SIZE.height }} alt="" />;
}

/** Every card ends in black ink, as the site's own ground does: the name and the address stand on it. */
function Night() {
  return <div style={{ position: "absolute", left: 0, right: 0, bottom: 0, height: 300, display: "flex", backgroundImage: "linear-gradient(180deg, rgba(13,6,32,0), rgba(13,6,32,0.62) 46%, rgba(13,6,32,0.94))" }} />;
}

/** The mark: three columns standing in a disc of Ink's purple. */
function Mark({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64">
      <circle cx="32" cy="32" r="32" fill={INKPAD.accent} />
      <path d="M14.5 58.79V36A5 5 0 0 1 24.5 36V63.11A32 32 0 0 1 14.5 58.79ZM27 63.61V17A5 5 0 0 1 37 17V63.61A32 32 0 0 1 27 63.61ZM39.5 63.11V27.5A5 5 0 0 1 49.5 27.5V58.79A32 32 0 0 1 39.5 63.11Z" fill="#FFFFFF" />
    </svg>
  );
}

/** What stands in the coin, centred. */
function InCoin({ size, children }: { size: number; children: React.ReactNode }) {
  return <div style={{ position: "absolute", left: COIN.x - size / 2, top: COIN.y - size / 2, width: size, height: size, display: "flex", alignItems: "center", justifyContent: "center" }}>{children}</div>;
}

function Foot({ host }: { host: string }) {
  return (
    <div style={{ position: "absolute", left: 64, right: 64, bottom: 40, display: "flex", alignItems: "center", justifyContent: "space-between" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 18 }}><Mark size={56} /><div style={{ fontSize: 34, ...bold(1) }}>{INKPAD.name}</div></div>
      <div style={{ fontSize: 32, ...bold(1) }}>{host}</div>
    </div>
  );
}

/** Served again after five minutes: a price on a shared card may be a few minutes old. */
const CACHE = { "cache-control": "public, max-age=300, s-maxage=300, stale-while-revalidate=86400" };

const png = (bytes: ArrayBuffer, keep: boolean) => new Response(bytes, { headers: { "content-type": "image/png", ...(keep ? CACHE : { "cache-control": "no-store" }) } });

/** The last cards drawn, for as long as nothing on them changes: a picture costs far more of the server's time than any
 *  other answer, and every address nobody launched asks for the site's. */
const drawn = new Map<string, Promise<ArrayBuffer>>();
function once(key: string, card: () => ImageResponse): Promise<ArrayBuffer> {
  const had = drawn.get(key);
  if (had) return had;
  if (drawn.size > 19) drawn.delete(drawn.keys().next().value!);
  const p = card().arrayBuffer();
  drawn.set(key, p);
  p.catch(() => drawn.delete(key));
  return p;
}

/** `keep` false: this card stands in for a token that did not read just now, so nobody stores it. */
export async function inkSiteCard(host: string, keep = true): Promise<Response> {
  return png(await once("", () => siteCard(host)), keep);
}

type Token = { symbol: string; name: string; logo: string; stats: { k: string; v: string }[] };

/** Drawn whole before anything is answered. Letters the card's one face lacks (an emoji, Chinese …) are asked of two other
 *  sites while it is drawn: four seconds for those, then the same card without them. */
export async function inkTokenCard(t: Token, host: string): Promise<Response> {
  const key = JSON.stringify([t.symbol, t.name, t.stats, t.logo.length]);
  const whole = await within(once(key, () => tokenCard(t, host)), 4_000).catch(() => { drawn.delete(key); return null; });
  if (whole) return png(whole, true);
  return png(await once(`${key} plain`, () => tokenCard({ ...t, symbol: inkCardText(t.symbol) || "TOKEN", name: inkCardText(t.name) }, host)), false);
}

function siteCard(host: string): ImageResponse {
  return new ImageResponse(
    (
      <div style={frame}>
        <Art src={INK_SITE_ART} />
        <Night />
        <div style={{ position: "absolute", left: 64, top: 118, display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: 112, lineHeight: 1.06, letterSpacing: -3, ...bold(4) }}>Drop a token</div>
          <div style={{ fontSize: 112, lineHeight: 1.06, letterSpacing: -3, ...bold(4, LIT) }}>{`on ${INKPAD.chainLabel}.`}</div>
        </div>
        <Foot host={host} />
      </div>
    ),
    INK_CARD_SIZE,
  );
}

function tokenCard(t: Token, host: string): ImageResponse {
  const ticker = `$${t.symbol.slice(0, 14)}`, name = t.name.length > 32 ? `${t.name.slice(0, 31)}…` : t.name;
  const long = t.stats.reduce((n, s) => n + s.v.length, 0), fig = long > 30 ? 32 : long > 24 ? 38 : 46; // (a long price stays clear of the coin)
  return new ImageResponse(
    (
      <div style={frame}>
        <Art src={INK_COIN_ART} />
        <Night />
        {t.logo ? (
          <InCoin size={232}><img src={t.logo} width={232} height={232} style={{ width: 232, height: 232, borderRadius: 116, objectFit: "cover" }} alt="" /></InCoin>
        ) : (
          <InCoin size={232}><div style={{ fontSize: 104, ...bold(4, DEEP) }}>{(t.symbol || "?").slice(0, 2).toUpperCase()}</div></InCoin>
        )}
        <div style={{ position: "absolute", left: 64, top: 76, width: 720, display: "flex", flexDirection: "column" }}>
          <div style={{ fontSize: ticker.length > 11 ? 70 : ticker.length > 8 ? 84 : 112, lineHeight: 1.06, letterSpacing: -2, ...bold(4) }}>{ticker}</div>
          <div style={{ fontSize: 38, color: MUT, marginTop: 10 }}>{name}</div>
        </div>
        <div style={{ position: "absolute", left: 64, top: 322, display: "flex", gap: 44 }}>
          {t.stats.map((s) => (
            <div key={s.k} style={{ display: "flex", flexDirection: "column" }}>
              <div style={{ fontSize: 21, color: MUT, letterSpacing: 2 }}>{s.k}</div>
              <div style={{ fontSize: fig, marginTop: 4, ...bold(1.5) }}>{s.v}</div>
            </div>
          ))}
        </div>
        <Foot host={host} />
      </div>
    ),
    INK_CARD_SIZE,
  );
}
