// Per-chain REAL brand logos as inline SVG (zero network cost, crisp at any size, in each
// chain's official brand colors). Marks are the authentic logomarks (Ethereum faceted
// diamond, Base notched coin, Optimism "op", Arbitrum, Unichain, Robinhood feather, Arc).
// Family is derived from the chain key so every variant (ethereum-sepolia, base-sepolia,
// robinhood-testnet, …) maps correctly (lib/chainFamily.ts). A bridge-provider network passes its
// own logo URL as `src` (proxied same-origin); our mark, then a lettered disc, is the fallback.
import { familyOf, providerFamily, FAMILY_COLOR, MONO_FAMILIES, chainDisplayName, type Family } from "@/lib/chainFamily";
import { addrHues } from "@/lib/format";

/** Disc behind the black-and-white marks, so a light glyph reads on light AND dark surfaces. */
export const MONO_BG = "#0d0f14";

/** Arc's arch on a dark ground: Circle's two hues (indigo -> plum) at on-dark lightness.
 *  Measured >= 6.5:1 against ink #060514, navy #04162c, STARKPad #0c0c4f and the medallion face. */
export const ARC_ON_DARK = ["#8895FC", "#EA7BB1"] as const;

/** The surface a mark sits on. Every site runs dark, so "dark" is the default; "light" brings back
 *  the brand's print colours where a mark has a dark-ground variant (Arc). */
export type MarkGround = "dark" | "light";

// The authentic logomarks, each on a 0 0 24 24 grid in official brand colors.
function Mark({ fam, color, gid, muted = false, ground = "dark" }: { fam: Family; color: string; gid: string; muted?: boolean; ground?: MarkGround }) {
  // Gradient-filled marks (arc, zora, polygon) carry their brand's OWN luminance, and
  // `grayscale(1)` only removes saturation - it cannot lift a dark brand off a dark card.
  // Circle's Arc gradient (#182680 -> #842D56) greyed out to near-black and disappeared
  // entirely in the "Pending deployments" lane. Muted marks therefore drop the gradient for
  // the neutral tint, which is what every stroke/globe mark already does.
  const gfill = muted ? color : `url(#${gid})`;
  switch (fam) {
    case "ethereum": // Ethereum faceted diamond (official brand palette)
      return (
        <>
          <path fill="#8FFCF3" d="M12 3v6.651l5.625 2.516z" />
          <path fill="#CABCF8" d="m12 3-5.625 9.166L12 9.653z" />
          <path fill="#CBA7F5" d="M12 16.478V21l5.625-7.784z" />
          <path fill="#74A0F3" d="M12 21v-4.522l-5.625-3.262z" />
          <path fill="#CBA7F5" d="m12 15.43 5.625-3.263L12 9.652z" />
          <path fill="#74A0F3" d="M6.375 12.167 12 15.43V9.652z" />
          <path
            fill="#627EEA"
            fillRule="evenodd"
            d="m12 15.43-5.625-3.263L12 3l5.624 9.166zm-5.252-3.528 5.161-8.41v6.114zm-.077.229 5.238-2.327v5.364zm5.418-2.327v5.364l5.234-3.037zm0-.198 5.161 2.296-5.161-8.41z"
            clipRule="evenodd"
          />
          <path
            fill="#627EEA"
            fillRule="evenodd"
            d="m12 16.406-5.625-3.195L12 21l5.624-7.79zm-4.995-2.633 4.904 2.79v4.005zm5.084 2.79v4.005l4.905-6.795z"
            clipRule="evenodd"
          />
        </>
      );
    case "base": // Base coin - blue circle with the horizontal notch (official mark, #0052FF)
      return (
        <path
          fill="#0052FF"
          d="M11.9993 21C16.9701 21 21 16.9706 21 12C21 7.0294 16.9701 3 11.9993 3 7.2846 3 3.4186 6.6247 3.031 11.2386h11.8908v1.5228H3.031C3.4186 17.3753 7.2846 21 11.9993 21Z"
        />
      );
    case "optimism": // Optimism "op" wordmark (official red #FE0420)
      return (
        <path
          fill="#FE0420"
          fillRule="evenodd"
          d="M3.966 15.8q.979.7 2.512.7 1.854 0 2.962-.838 1.108-.85 1.559-2.562.27-1.05.464-2.163.063-.398.064-.663 0-.874-.451-1.499a2.7 2.7 0 0 0-1.237-.95Q9.053 7.5 8.062 7.5q-3.644 0-4.52 3.437a40 40 0 0 0-.477 2.163q-.058.335-.065.674 0 1.314.966 2.026m4.65-2.775c-.247.957-.926 1.58-1.958 1.58-1.02 0-1.368-.69-1.184-1.58a27 27 0 0 1 .464-2.05c.265-1.034.89-1.58 1.956-1.58 1.017 0 1.348.68 1.173 1.58a30 30 0 0 1-.451 2.05m3.902 3.385q.076.09.214.089h1.704a.38.38 0 0 0 .238-.089.36.36 0 0 0 .138-.232l.538-2.52h1.733c1.094 0 1.95-.53 2.576-1.002q.953-.707 1.266-2.186.075-.348.075-.67 0-1.117-.851-1.71-.84-.591-2.23-.591h-3.333a.38.38 0 0 0-.238.09.38.38 0 0 0-.138.232l-1.73 8.356a.3.3 0 0 0 .038.232m6.09-5.966c-.157.689-.757 1.319-1.462 1.319h-1.44l.496-2.369h1.503c.512 0 .94.102.94.665q0 .165-.037.385"
          clipRule="evenodd"
        />
      );
    case "arbitrum": // Arbitrum One (official navy/blue/white mark)
      return (
        <>
          <path
            fill="#213147"
            d="M4.515 8.471v7.056c0 .45.245.867.64 1.092l6.205 3.529a1.3 1.3 0 0 0 1.28 0l6.203-3.53c.396-.224.64-.64.64-1.09V8.47c0-.45-.244-.867-.64-1.091L12.64 3.85a1.3 1.3 0 0 0-1.28 0L5.155 7.38a1.25 1.25 0 0 0-.639 1.091"
          />
          <path
            fill="#12AAFF"
            d="m13.353 13.368-.885 2.39a.3.3 0 0 0 0 .205l1.523 4.112 1.76-1.001-2.113-5.706a.152.152 0 0 0-.285 0m1.774-4.019a.152.152 0 0 0-.285 0l-.885 2.39a.3.3 0 0 0 0 .205l2.494 6.732 1.761-1.001z"
          />
          <path
            fill="#9DCCED"
            d="M11.998 4.115a.3.3 0 0 1 .126.033l6.715 3.818a.25.25 0 0 1 .126.214v7.635c0 .089-.048.17-.126.214l-6.715 3.819a.25.25 0 0 1-.126.032.3.3 0 0 1-.125-.032l-6.715-3.815a.25.25 0 0 1-.126-.215V8.182c0-.089.048-.17.126-.215l6.715-3.818a.26.26 0 0 1 .125-.034m0-1.115c-.238 0-.478.06-.692.183L4.593 7A1.36 1.36 0 0 0 3.9 8.182v7.635c0 .487.264.938.693 1.181l6.714 3.819a1.41 1.41 0 0 0 1.386 0l6.714-3.818a1.36 1.36 0 0 0 .693-1.182V8.182A1.36 1.36 0 0 0 19.407 7l-6.716-3.817A1.4 1.4 0 0 0 11.998 3"
          />
          <path fill="#213147" d="m7.559 18.685.617-1.666 1.244 1.018-1.163 1.046z" />
          <path
            fill="#fff"
            d="M11.433 7.635H9.731a.3.3 0 0 0-.285.197l-3.649 9.852 1.761 1.001 4.018-10.849a.15.15 0 0 0-.143-.2m2.979-.001h-1.703a.3.3 0 0 0-.284.197l-4.167 11.25 1.761 1 4.535-12.246a.15.15 0 0 0-.142-.2"
          />
        </>
      );
    case "unichain": // Unichain (official pink notched mark, #F50DB4)
      return (
        <path
          fill="#F50DB4"
          d="M21 11.829A8.83 8.83 0 0 1 12.171 3h-.342v8.829H3v.342A8.83 8.83 0 0 1 11.829 21h.342v-8.829H21z"
        />
      );
    case "robinhood": // Robinhood feather (official lime, #CCFF00)
      return (
        <path
          fill="#CCFF00"
          d="M5.104 21h.399c.072 0 .145-.036.169-.096 3.009-7.632 6.283-11.412 8.337-13.675.085-.097.049-.169-.072-.169h-3.673a.42.42 0 0 0-.339.169l-2.634 3.25c-.387.481-.483.927-.483 1.565v3.322c-.858 2.396-1.402 4.02-1.8 5.49-.025.093.011.144.096.144M18.359 3.485c-.568-.602-3.13-.626-4.314-.169a2.3 2.3 0 0 0-.592.35 31 31 0 0 0-2.5 2.383c-.085.084-.05.168.072.168h4.072c.374 0 .592.217.592.59v4.575c0 .12.097.156.169.048l2.453-3.19c.399-.518.52-.674.628-1.397.145-1.059.06-2.684-.58-3.358m-5.256 12.134 1.68-2.757a.5.5 0 0 0 .048-.216V8.047c0-.12-.085-.168-.17-.072-2.525 2.805-4.494 5.754-6.319 9.305-.046.09.012.169.121.133l3.77-1.156c.425-.13.665-.3.87-.638"
        />
      );
    case "arc": { // Arc (Circle's chain) - the gradient arch mark
      // Circle's print gradient (#182680 -> #842D56) is a DARK mark: on our ink / navy / STARKPad
      // grounds it measured 1.6-2.2:1 at its brightest pixel and simply disappeared. On a dark
      // ground we draw the same arch with the same two hues (indigo 233deg -> plum 331deg) lifted
      // to Arc's on-dark lightness (>= 5:1 on every dark ground); a light ground keeps the print
      // gradient, which is already ~10:1 there.
      const [top, bottom] = ground === "light" ? ["#182680", "#842D56"] : ARC_ON_DARK;
      return (
        <>
          <path
            fill={gfill}
            d="M3.5 20.999c.146-4.407.893-8.519 2.142-11.717C7.223 5.231 9.513 3 12.088 3s4.865 2.231 6.447 6.283c.822 2.107 1.427 4.61 1.786 7.334q.048.366.087.737.015.024.013.041s.21 1.317.256 3.604h-.024c-.313-.256-4-3.153-10.112-2.314.093-1.035.22-2.04.383-3.005l.027-.146a24.5 24.5 0 0 1 6.104.57q-.007-.056-.017-.115c-.33-2.06-.819-3.945-1.448-5.556-1.029-2.635-2.371-4.271-3.502-4.271-1.132 0-2.474 1.636-3.503 4.271q-.375.958-.679 2.034a30 30 0 0 0-.718 3.213A40 40 0 0 0 6.662 21H3.5z"
          />
          <defs>
            <linearGradient id={gid} x1="12.088" x2="12.088" y1="3" y2="21" gradientUnits="userSpaceOnUse">
              <stop stopColor={top} />
              <stop offset="1" stopColor={bottom} />
            </linearGradient>
          </defs>
        </>
      );
    }
    case "bnb": // BNB Chain (official gold, #F0B90B)
      return (
        <path
          fill="#F0B90B"
          d="M7.09 5.755 12 3l4.91 2.755-1.8 1.02L12 5.035l-3.105 1.74zm9.82 3.48-1.8-1.02L12 9.955l-3.105-1.74-1.805 1.02v2.035l3.1 1.74v3.475l1.81 1.02 1.805-1.02V13.01l3.105-1.74zm0 5.515v-2.04l-1.8 1.02v2.035zm1.285.72-3.105 1.735v2.04l4.91-2.76v-5.51l-1.805 1.015zM16.39 7.495l1.8 1.02v2.035L20 9.535v-2.04l-1.805-1.02L16.39 7.5zm-6.2 10.45v2.035L12 21l1.805-1.02v-2.03L12 18.965l-1.805-1.02zm-3.1-3.2 1.8 1.02V13.73l-1.8-1.02v2.04zm3.1-7.25L12 8.515l1.805-1.02L12 6.475 10.195 7.5zm-4.385 1.02 1.805-1.02-1.8-1.02L4 7.5v2.04l1.805 1.015zm0 3.475L4 10.975v5.51l4.91 2.76V17.2l-3.1-1.735v-3.48z"
        />
      );
    case "avalanche": // Avalanche (official red, #E84142)
      return (
        <path
          fill="#E84142"
          d="M7.515 19.874H4.492c-.637 0-.952 0-1.142-.118A.75.75 0 0 1 3 19.16c-.011-.224.146-.495.461-1.04l7.47-12.982c.32-.551.484-.827.687-.928a.76.76 0 0 1 .697 0c.202.101.36.377.675.928l1.542 2.643.005.012c.253.374.454.781.596 1.209.085.337.085.703 0 1.046a5 5 0 0 1-.596 1.22l-3.926 6.84-.011.023c-.201.408-.46.788-.766 1.125a2.36 2.36 0 0 1-.927.534c-.32.084-.675.084-1.39.084m7.645 0h4.33c.648 0 .968 0 1.16-.123a.75.75 0 0 0 .347-.596c.012-.22-.14-.478-.443-.991l-.034-.055-2.171-3.657-.023-.044c-.304-.507-.461-.765-.658-.866a.75.75 0 0 0-.692 0c-.202.1-.36.371-.675.91l-2.172 3.662v.012c-.32.538-.477.81-.466 1.029a.76.76 0 0 0 .348.601c.187.118.507.118 1.149.118"
        />
      );
    case "scroll": // Scroll (official parchment)
      return (
        <>
          <path fill="#FFEEDA" d="M19.714 15.163V4.728a1.59 1.59 0 0 0-1.585-1.579H7.24A4.31 4.31 0 0 0 3 7.464c0 .793.214 1.475.538 2.075.275.496.71.965 1.137 1.316.124.097.062.055.434.283a5 5 0 0 0 1.096.469l-.007 6.244c.014.297.042.58.124.848a2.78 2.78 0 0 0 1.682 1.882c.345.138.738.227 1.158.234l8.698.028a3.14 3.14 0 0 0 3.136-3.143c.008-1.034-.51-1.958-1.282-2.537" />
          <path fill="#EBC28E" d="M19.93 17.777a2.077 2.077 0 0 1-2.075 2.006l-5.982-.021a3.13 3.13 0 0 0 .765-2.054c0-1.227-.73-2.075-.73-2.075h5.954c1.144 0 2.075.93 2.075 2.075z" />
          <path fill="#101010" d="M5.247 9.974c-.69-.655-1.172-1.496-1.172-2.502V7.37c.055-1.71 1.461-3.088 3.17-3.136h10.891c.283.013.51.213.51.503v9.215c.248.041.372.076.614.165.193.07.454.221.454.221V4.736a1.59 1.59 0 0 0-1.585-1.579H7.24A4.31 4.31 0 0 0 3 7.472c0 1.372.627 2.543 1.647 3.364.07.055.138.13.317.13a.52.52 0 0 0 .531-.53c0-.235-.103-.317-.248-.462" />
          <path fill="#101010" d="M17.857 14.558h-8.54a1.043 1.043 0 0 0-1.034 1.04v1.227a1.09 1.09 0 0 0 1.075 1.048h.634v-1.048h-.64v-1.199h.344c1.082 0 1.875 1 1.875 2.075 0 .95-.869 2.164-2.316 2.067-1.282-.082-1.978-1.226-1.978-2.067V7.293a.86.86 0 0 0-.855-.855h-.855v1.069h.635v10.2c-.035 2.075 1.475 3.116 3.053 3.116l8.609.028A3.14 3.14 0 0 0 21 17.708a3.143 3.143 0 0 0-3.143-3.15m2.075 3.219a2.077 2.077 0 0 1-2.075 2.005l-5.983-.02a3.13 3.13 0 0 0 .765-2.055c0-1.226-.73-2.074-.73-2.074h5.955c1.144 0 2.074.93 2.074 2.075zM15.552 7.7H9.114V6.63h6.438c.29 0 .53.235.53.531a.524.524 0 0 1-.53.538" />
          <path fill="#101010" d="M15.552 12.71H9.114v-1.062h6.438c.29 0 .53.235.53.531a.52.52 0 0 1-.53.53m1.138-2.508H9.113V9.133h7.568a.53.53 0 0 1 .531.53.52.52 0 0 1-.524.538" />
        </>
      );
    case "blast": // Blast (official yellow, #FCFC03)
      return (
        <>
          <path fill="#FCFC03" d="m17.183 11.894 2.838-1.415L21 7.476l-1.957-1.424H6.013L3 8.29h15.316l-.813 2.518H11.36l-.591 1.841h6.142l-1.725 5.3 2.878-1.425 1.026-3.177-1.927-1.415z" />
          <path fill="#FCFC03" d="m7.33 15.67 1.774-5.521-1.967-1.473-2.955 9.271h11.005l.737-2.276z" />
        </>
      );
    case "mode": // Mode (official lime, #DFFE00)
      return (
        <path
          fill="#DFFE00"
          d="M20.984 19.963h-3.511v-7.938l1.406-4.527-.998-.355-4.553 12.82h-2.672L6.1 7.143l-.994.355 1.405 4.527v7.941H3V4.034h5.227l3.243 9.118v2.68h1.06v-2.68l3.243-9.118H21v15.93z"
        />
      );
    case "zora": // Zora (official radial gradient orb)
      return (
        <>
          <path fill={gfill} d="M12 21a9 9 0 1 1 0-18 9 9 0 0 1 0 18" />
          <defs>
            <radialGradient id={gid} cx="0" cy="0" r="1" gradientTransform="rotate(180 8.043 3.92)scale(15.2029)" gradientUnits="userSpaceOnUse">
              <stop offset=".007" stopColor="#F2CEFE" />
              <stop offset=".191" stopColor="#AFBAF1" />
              <stop offset=".498" stopColor="#4281D3" />
              <stop offset=".667" stopColor="#2E427D" />
              <stop offset=".823" stopColor="#230101" />
              <stop offset="1" stopColor="#8F6B40" />
            </radialGradient>
          </defs>
        </>
      );
    case "linea": // Linea (brand mark is black; render light so it reads on the dark bg)
      return (
        <path
          fill="#E9ECF3"
          d="M17.633 21H3.478V5.921h3.238v12.157h10.917zm.001-12.159c1.595 0 2.889-1.307 2.889-2.92S19.229 3 17.633 3c-1.595 0-2.888 1.308-2.888 2.92 0 1.614 1.293 2.921 2.889 2.921"
        />
      );
    case "polygon": // Polygon (official purple gradient)
      return (
        <>
          <path
            fill={gfill}
            d="m16.364 15.217 4.27-2.435a.73.73 0 0 0 .366-.627V7.284a.72.72 0 0 0-.366-.627l-4.27-2.435a.74.74 0 0 0-.732 0l-4.27 2.435a.72.72 0 0 0-.366.627v8.704l-2.994 1.707-2.994-1.707v-3.415l2.994-1.707 1.974 1.127V9.702l-1.608-.918a.75.75 0 0 0-.732 0l-4.27 2.435a.72.72 0 0 0-.366.627v4.87c0 .258.14.498.366.627l4.27 2.436a.75.75 0 0 0 .732 0l4.27-2.436a.72.72 0 0 0 .366-.626V8.012l.053-.03 2.94-1.677 2.994 1.707v3.415l-2.994 1.707-1.972-1.124v2.291l1.606.916a.75.75 0 0 0 .732 0z"
          />
          <defs>
            <linearGradient id={gid} x1="2.942" x2="20.119" y1="17.194" y2="7.101" gradientUnits="userSpaceOnUse">
              <stop stopColor="#A726C1" />
              <stop offset=".88" stopColor="#803BDF" />
              <stop offset="1" stopColor="#7B3FE4" />
            </linearGradient>
          </defs>
        </>
      );
    case "monad": // Monad - the purple diamond brandmark (official #836EF9)
      // The inner void is a real HOLE (mask), not a dark ellipse painted on top: the old
      // version hardcoded #0b0713, which is invisible on a dark chip and a navy smudge on a
      // light one. A mask renders correctly on any background, in either theme.
      return (
        <>
          <mask id={`${gid}-monad`}>
            <rect x="0" y="0" width="24" height="24" fill="black" />
            <rect x="6.7" y="6.7" width="10.6" height="10.6" rx="2.6" transform="rotate(45 12 12)" fill="white" />
            <ellipse cx="12" cy="12" rx="2.15" ry="4.15" transform="rotate(45 12 12)" fill="black" />
          </mask>
          <rect x="0" y="0" width="24" height="24" fill="#836EF9" mask={`url(#${gid}-monad)`} />
        </>
      );
    case "plasma": // Plasma - stacked green bars (official #00E58A)
      return (
        <>
          <rect x="4.5" y="6" width="15" height="3.4" rx="1.7" fill="#00E58A" />
          <rect x="4.5" y="10.3" width="15" height="3.4" rx="1.7" fill="#00E58A" opacity="0.8" />
          <rect x="4.5" y="14.6" width="15" height="3.4" rx="1.7" fill="#00E58A" opacity="0.55" />
        </>
      );
    case "elysium": // Elysium - the official ElysPad mark (owner 2026-11-03): blue rounded E, mint wave, gold dot on deep teal
      return (
        <g transform="scale(0.06)">
          <circle cx="200" cy="200" r="200" fill="#04171B" />
          <path d="M198 123H129V278H253" fill="none" stroke="#34B7DD" strokeWidth="34" strokeLinecap="round" strokeLinejoin="round" />
          <path d="M130 199C150 178 172 176 190 197S232 222 253 200" fill="none" stroke="#97FCE4" strokeWidth="35" strokeLinecap="round" />
          <circle cx="265" cy="125" r="23" fill="#F4C76A" />
        </g>
      );
    case "giwa": // GIWA - PLACEHOLDER mark (no official asset on file yet): a stacked roof tile ("giwa") in Upbit blue
      return (
        <>
          <circle cx="12" cy="12" r="10" fill="#0A3CFF" />
          <path d="M5.5 10.2c2-2.6 4.2-3.9 6.5-3.9s4.5 1.3 6.5 3.9" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
          <path d="M6.5 13.6c1.7-1.9 3.5-2.8 5.5-2.8s3.8.9 5.5 2.8" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" opacity=".85" />
          <path d="M7.8 16.9c1.3-1.2 2.7-1.8 4.2-1.8s2.9.6 4.2 1.8" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" opacity=".7" />
        </>
      );
    case "litvm": // LitVM - PLACEHOLDER mark (no official asset on file yet): Litecoin's slanted L on Litecoin blue
      return (
        <>
          <circle cx="12" cy="12" r="10" fill="#345D9D" />
          <path d="M10.4 6.5h2.3l-1.5 6.1 1.9-.8-.4 1.6-1.9.8-.7 2.7h5.4l-.5 2H7.9l1-3.9-1.3.5.4-1.6 1.3-.5z" fill="#fff" />
        </>
      );
    case "nvnm": // NVNM Chain - PLACEHOLDER mark (no official asset on file yet): an N whose stroke ends in an anchor dot (the chain anchors proofs)
      return (
        <>
          <circle cx="12" cy="12" r="10" fill="#1B1340" stroke="#7C5CFF55" strokeWidth=".7" />
          <path d="M8 16.2V7.8l8 8.4V7.8" fill="none" stroke="#A892FF" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
          <circle cx="16" cy="7.8" r="1.5" fill="#fff" />
        </>
      );
    case "rome": // Rome Protocol (Ostia) - PLACEHOLDER mark (no official asset on file yet): a three-column portico in terracotta
      return (
        <>
          <circle cx="12" cy="12" r="10" fill="#E0533D" />
          <path d="M6.2 9.3 12 5.9l5.8 3.4z" fill="#fff" />
          <path d="M8 10.9v5M12 10.9v5M16 10.9v5" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" />
          <path d="M6.4 17.6h11.2" stroke="#fff" strokeWidth="1.7" strokeLinecap="round" />
        </>
      );
    case "hyperliquid": // Hyperliquid / HyperEVM - mint disc with the two-lobed wave (#97FCE4 on #0F1A1F)
      return (
        <>
          <circle cx="12" cy="12" r="10" fill="#0F1A1F" stroke="#97FCE433" strokeWidth=".7" />
          <path fill="#97FCE4" d="M6.2 12c0-2.6 1.4-4.3 3.1-4.3 1.9 0 2.4 1.9 2.7 3.1.3-1.2.8-3.1 2.7-3.1 1.7 0 3.1 1.7 3.1 4.3s-1.4 4.3-3.1 4.3c-1.9 0-2.4-1.9-2.7-3.1-.3 1.2-.8 3.1-2.7 3.1-1.7 0-3.1-1.7-3.1-4.3Z" />
        </>
      );
    case "stable": // Stable - Tether-family hexagon with a T (USDT0 gas, #26A17B)
      return (
        <>
          <path fill="#26A17B" d="M12 2.6 20.2 7v10L12 21.4 3.8 17V7z" />
          <path fill="#fff" d="M13.05 11.2v-1.3h3V7.9H7.95v1.98h3v1.32c-2.44.11-4.27.6-4.27 1.18s1.83 1.07 4.27 1.18v3.66h2.1v-3.66c2.43-.11 4.26-.6 4.26-1.18s-1.83-1.07-4.26-1.18m0 2.02v-.01c-.06 0-.37.03-1.04.03-.54 0-.92-.02-1.06-.03v.01c-2.13-.09-3.72-.46-3.72-.9s1.59-.81 3.72-.9v1.46c.14.01.53.03 1.07.03.64 0 .97-.03 1.03-.03v-1.46c2.12.09 3.71.46 3.71.9s-1.59.81-3.71.9" />
        </>
      );
    case "sui": // Sui - rounded water droplet (official brand blue, #4DA2FF)
      return (
        <path
          fill="#4DA2FF"
          d="M12 2.6c2.9 3.2 5.4 6.3 5.4 9.8a5.4 5.4 0 1 1-10.8 0c0-3.5 2.5-6.6 5.4-9.8m0 3.2c-1.7 2-3.3 4.1-3.3 6.6a3.3 3.3 0 0 0 6.6 0c0-2.5-1.6-4.6-3.3-6.6"
        />
      );
    case "aptos": // Aptos - the OFFICIAL ribbon-rows brandmark (from cryptologos.cc, viewBox
      // 479.3x481.2), scaled to a 20x20 mark centered in the 24x24 grid. The old teal squiggle
      // was a wrong guess - this is the real APT logo, in the brand teal.
      return (
        <g transform="translate(2 2) scale(0.04173)" fill="#06B6A4">
          <path d="M371.2,161h-42.4c-4.9,0-9.6-2.1-12.9-5.8l-17.2-19.4c-2.6-2.9-6.2-4.6-10.1-4.6s-7.5,1.7-10.1,4.6l-14.8,16.7c-4.8,5.4-11.8,8.6-19,8.6H12.6C6,179.8,1.7,199.7,0,220.4h219.1c3.9,0,7.5-1.6,10.2-4.4l20.4-21.3c2.5-2.7,6.1-4.2,9.7-4.2h0.8c3.9,0,7.5,1.7,10.1,4.6l17.2,19.4c3.3,3.7,8,5.8,12.9,5.8h178.8c-1.7-20.6-6-40.6-12.6-59.4L371.2,161L371.2,161z" />
          <path d="M132.6,345.2c3.9,0,7.5-1.6,10.2-4.4l20.4-21.3c2.6-2.7,6.1-4.2,9.8-4.2h0.8c3.9,0,7.6,1.7,10.1,4.5l17.2,19.4c3.3,3.7,8,5.8,12.9,5.8h242.4c9.1-18.8,15.7-38.9,19.7-60H243.4c-4.9,0-9.6-2.1-12.9-5.8L213.3,260c-2.6-2.9-6.2-4.5-10.1-4.5s-7.6,1.7-10.1,4.5l-14.8,16.7c-4.8,5.5-11.8,8.6-19.1,8.6H3.3c4,21.1,10.6,41.2,19.7,60L132.6,345.2L132.6,345.2z" />
          <path d="M304.5,96.1c3.9,0,7.5-1.6,10.2-4.4l20.4-21.3c2.5-2.7,6.1-4.2,9.8-4.2h0.8c3.9,0,7.5,1.7,10.1,4.6L373,90.3c3.3,3.7,8,5.8,12.9,5.8H432C388.1,37.7,318.3,0,239.7,0S91.2,37.7,47.3,96.1H304.5z" />
          <path d="M212,404.7h-63c-4.9,0-9.6-2.1-12.9-5.8l-17.2-19.4c-2.6-2.9-6.2-4.5-10.1-4.5s-7.6,1.7-10.1,4.5l-14.8,16.7c-4.8,5.5-11.8,8.6-19.1,8.6h-1c43.9,47,106.4,76.5,175.9,76.5s131.9-29.5,175.9-76.5L212,404.7L212,404.7z" />
        </g>
      );
    case "starknet": // Starknet - navy disc, coral wave, white sparkles (brand navy #0C0C4F + coral #EC796B)
      return (
        <>
          <circle cx="12" cy="12" r="10" fill="#0C0C4F" stroke="#ffffff2e" strokeWidth=".7" />
          <path fill="#EC796B" d="M4.6 14.6c1.5 2.6 4.6 3.7 7.3 2.8 2.4-.8 3.6-2.9 4.7-4.7 1-1.6 2-3 3.8-3.6-1.3-.7-3-.5-4.4.4-1.7 1.1-2.5 2.9-3.8 4.3-1.6 1.7-4.1 2.4-7.6.8z" />
          <path fill="#FAFAFA" d="m8.3 5.6.6 1.4 1.4.6-1.4.6-.6 1.4-.6-1.4-1.4-.6 1.4-.6z" />
          <circle cx="16.9" cy="16.1" r="1.3" fill="#FAFAFA" />
        </>
      );
    // The marks below are each network's official logomark glyph on the same 24 grid (the web3icons
    // set), drawn in the brand's own color; marks whose brand is black and white are drawn light.
    case "near": // NEAR - the N with the two ribbons (brand green #00EC97)
      return <path fill="#00EC97" d="m16.823 4.818-3.343 4.96c-.228.342.217.742.537.462l2.915-2.857c.085-.074.21-.023.21.102v8.944c0 .12-.16.171-.227.086L7.337 4.605A1.64 1.64 0 0 0 6.04 4C5.012 4 4 4.52 4 5.71v12.575a1.708 1.708 0 0 0 3.16.892l3.337-4.96c.228-.342-.212-.742-.532-.462l-2.897 2.914c-.085.074-.21.023-.21-.104v-8.92c0-.125.16-.17.227-.085l9.56 11.835c.32.394.8.605 1.297.605C18.978 20 20 19.485 20 18.292V5.715a1.715 1.715 0 0 0-3.177-.892z" />;
    case "stellar": // Stellar - the ringed rocket orbit (brand black/white)
      return <path fill="#F5F7FA" d="M6.512 12.754A5.97 5.97 0 0 1 7.2 9.13a5.67 5.67 0 0 1 2.005-2.11 5.37 5.37 0 0 1 2.744-.792 5.36 5.36 0 0 1 2.76.733l1.268-.674c-1-.76-2.197-1.22-3.449-1.324a6.53 6.53 0 0 0-3.603.749 6.9 6.9 0 0 0-2.697 2.602 7.3 7.3 0 0 0-.978 4.225 1.33 1.33 0 0 1-.154.726c-.12.221-.298.4-.514.515L4 14.09v1.442l16-8.503V5.587zM20 8.472 7.37 15.178 4 16.97v1.44l13.491-7.169q.047.38.047.76a6 6 0 0 1-.734 2.873 5.67 5.67 0 0 1-2.008 2.112 5.37 5.37 0 0 1-2.748.791 5.36 5.36 0 0 1-2.762-.738l-.068.038-1.195.635c1 .76 2.196 1.22 3.447 1.325a6.53 6.53 0 0 0 3.603-.748 6.9 6.9 0 0 0 2.698-2.6 7.3 7.3 0 0 0 .979-4.23 1.33 1.33 0 0 1 .154-.726c.117-.219.296-.398.514-.515l.582-.31z" />;
    case "tron": // TRON - the faceted triangle (brand red #FF060A)
      return <path fill="#FF060A" fillRule="evenodd" clipRule="evenodd" d="M5.261 4.165a.5.5 0 0 1 .492-.15l10.58 2.59a.5.5 0 0 1 .176.082l2.153 1.57a.504.504 0 0 1 .12.687L11.374 19.78a.5.5 0 0 1-.887-.116L5.161 4.669a.5.5 0 0 1 .1-.503m1.746 2.705 3.697 10.41.609-5.394zm5.296 5.19-.618 5.488 5.23-7.653zm5.084-3.494-3.37 1.582 2.258-2.392zm-2.13-1.194L7.032 5.361l4.823 5.616z" />;
    case "solana": // Solana - the three slanted bars (brand gradient #9945FF -> #14F195)
      return (
        <>
          <defs>
            <linearGradient id={gid} x1="4" y1="19" x2="19" y2="5" gradientUnits="userSpaceOnUse">
              <stop stopColor="#9945FF" />
              <stop offset="1" stopColor="#14F195" />
            </linearGradient>
          </defs>
          <path fill={gfill} d="M17.7 8.358a.55.55 0 0 1-.365.145H4.515c-.455 0-.684-.52-.37-.825l2.106-2.03a.54.54 0 0 1 .364-.15h12.87c.46 0 .685.524.365.83zm0 10.005c-.1.09-.23.14-.365.14H4.515c-.455 0-.684-.516-.37-.82l2.106-2.036a.53.53 0 0 1 .364-.145h12.87c.46 0 .685.52.365.825zm0-7.72a.55.55 0 0 0-.365-.14H4.515c-.455 0-.684.515-.37.82l2.106 2.035c.1.091.23.143.364.144h12.87c.46 0 .685-.52.365-.824z" />
        </>
      );
    case "zksync": // ZKsync - the two opposed arrows (brand black/white)
      return <path fill="#F5F7FA" fillRule="evenodd" clipRule="evenodd" d="m20 12-4.539-3.998v2.93l-4.506 2.931 4.506.002V16zM4 12l4.539 4v-2.9l4.475-2.934-4.473-.001V8z" />;
    case "ink": // Ink - the ink-drop disc (brand violet #7757E2)
      return <path fill="#8F75F0" fillRule="evenodd" clipRule="evenodd" d="M21 12a9 9 0 1 0-18 0 9 9 0 0 0 18 0m-7.716 6.736c0 .61-.5 1.107-1.212 1.12l-.059.001h-.026a7.857 7.857 0 1 1 .083-15.714c.803.014 1.214.51 1.214 1.121 0 .622-.549 1.079-1.13 1.079-.583 0-.611 0-1.168.045-.557.044-1.133.501-1.133 1.12 0 .624.506 1.126 1.133 1.126h4.94c.625 0 1.131.502 1.131 1.121 0 .62-.506 1.122-1.131 1.122h-7.61c-.626 0-1.132.503-1.132 1.125 0 .62.506 1.121 1.133 1.121h3.836c.625 0 1.131.502 1.131 1.124 0 .619-.506 1.12-1.13 1.12h-1.168c-.627 0-1.133.503-1.133 1.122 0 .622.519 1.075 1.133 1.122l.133.01c.216.016.335.025.453.03.142.006.285.006.6.006.624 0 1.112.46 1.112 1.079" />;
    case "world": // World Chain - the World globe (brand black/white)
      return <path fill="#F5F7FA" d="M16.011 5.07A7.84 7.84 0 0 0 12 4a7.84 7.84 0 0 0-4.011 1.07 8 8 0 0 0-2.92 2.919A7.84 7.84 0 0 0 4 12q0 2.173 1.07 4.011a8 8 0 0 0 2.919 2.92A7.84 7.84 0 0 0 12 20a7.84 7.84 0 0 0 4.011-1.07 8 8 0 0 0 2.92-2.919A7.84 7.84 0 0 0 20 12a7.84 7.84 0 0 0-1.07-4.011 8 8 0 0 0-2.919-2.92m-3.52 9.827c-.914 0-1.627-.268-2.185-.78a2.44 2.44 0 0 1-.735-1.293h8.646a6.6 6.6 0 0 1-.624 2.073zm-2.92-3.7c.111-.49.357-.935.735-1.292.558-.512 1.27-.78 2.184-.78h5.103a6 6 0 0 1 .624 2.073zM6.585 8.814a6.24 6.24 0 0 1 2.273-2.295 6.17 6.17 0 0 1 3.164-.847c1.16 0 2.206.29 3.165.847.49.29.913.624 1.314 1.025h-4.033c-.914 0-1.738.2-2.451.58a4.03 4.03 0 0 0-1.65 1.582 4.6 4.6 0 0 0-.534 1.515H5.85a6 6 0 0 1 .78-2.384zm8.58 8.669A6.17 6.17 0 0 1 12 18.33a6.17 6.17 0 0 1-3.164-.847 6.24 6.24 0 0 1-2.273-2.295 5.9 5.9 0 0 1-.78-2.362h1.983c.09.534.267 1.047.535 1.515.4.668.958 1.18 1.649 1.582.713.379 1.538.58 2.451.58h4.011a6 6 0 0 1-1.27.98z" />;
    case "xlayer": // X Layer - the X of squares (brand black/white)
      return <path fill="#F5F7FA" d="M4 4h5.333v5.333H4zm10.667 5.333H9.333v5.334H4V20h5.333v-5.333h5.334V20H20v-5.333h-5.333zm0 0V4H20v5.333z" />;
    case "mantle": // Mantle - the segmented ring (brand black/white)
      return <path fill="#F5F7FA" d="m12.825 6.74.41-2.645A8 8 0 0 0 12 4h-.005v5.4H12c.23 0 .45.03.67.085l.7-2.63c-.18-.05-.36-.085-.545-.115M10.7 9.75 9.35 7.435c-.15.09-.31.19-.455.3l-1.605-2.2c.335-.25.695-.47 1.065-.66L9.58 7.26c.25-.125.5-.235.765-.32l-.83-2.55a8 8 0 0 1 1.22-.29l.43 2.69q-.27.039-.54.115l.7 2.585c-.22.055-.43.145-.625.26M4.865 8.375l2.43 1.235c-.125.25-.235.5-.32.765l-2.59-.84q.195-.599.48-1.16m11.7.975L14.25 10.7q.171.291.26.62l2.585-.7q.076.27.115.54l2.69-.425a8 8 0 0 0-.295-1.225l-2.55.835c-.08-.265-.19-.52-.315-.77l2.38-1.225c-.19-.37-.41-.73-.655-1.065l-2.2 1.605c.11.15.21.3.3.46M14.46 4.385c.4.13.79.29 1.16.48L14.385 7.29a5 5 0 0 0-.76-.315zm.195 3-1.36 2.36c.2.115.38.25.54.415l3.81-3.825a8 8 0 0 0-.95-.815L15.12 7.69q-.225-.165-.465-.3zm-4.91 3.32-2.36-1.36c.095-.16.2-.315.305-.465L5.52 7.305c.25-.34.52-.66.815-.95l3.825 3.81q-.241.24-.415.54m-2.89-.075 2.63.7q-.084.324-.085.67H4c0-.415.03-.835.1-1.24l2.64.41c.03-.18.07-.365.115-.54m9.85 3.76 2.43 1.235c.19-.375.35-.765.48-1.16l-2.59-.84a5.4 5.4 0 0 1-.32.765m-3.4-.14 1.34 2.315q.241-.135.46-.3l1.605 2.2c-.335.25-.695.47-1.065.66L14.42 16.74c-.25.125-.5.235-.77.32l.835 2.55c-.4.125-.81.225-1.225.29l-.425-2.69q.27-.039.54-.115l-.7-2.585q.331-.089.625-.26zm-5.87.4L9.75 13.3c-.115-.19-.2-.4-.26-.62l-2.585.7q-.076-.27-.115-.54l-2.69.425q.099.624.295 1.225l2.55-.835q.128.396.315.77L4.88 15.65c.19.37.41.73.655 1.065l2.2-1.605c-.11-.15-.21-.3-.3-.46m2.105 4.965c-.4-.13-.79-.29-1.16-.48l1.23-2.425q.375.188.765.315zm-.195-3 1.36-2.36a2.6 2.6 0 0 1-.54-.41l-3.81 3.825c.295.29.615.565.95.81l1.575-2.165q.225.158.465.3m4.91-3.32 2.355 1.36q-.135.246-.3.47l2.165 1.57q-.367.511-.81.955l-3.825-3.815q.241-.24.415-.54m-2.925 1.22-.7 2.63c.18.05.36.085.545.115l-.41 2.645c.405.065.82.095 1.235.095h.005v-5.4H12q-.339-.001-.67-.085m3.185-1.845q.084-.324.085-.67H20c0 .415-.03.835-.1 1.24l-2.64-.41c-.03.18-.07.365-.115.54z" />;
    case "berachain": // Berachain - the bear and the beads (brand orange #FB9942)
      return <path fill="#FB9942" d="M11.503 11.158a1 1 0 0 1-.032-.135l-.013-.064-.035-.136c.208-.303 1.202-1.884.071-2.9-1.255-1.126-2.722.35-2.722.35l.004.007a3.63 3.63 0 0 0-2.07-.006c-.008-.009-1.47-1.474-2.722-.35-1.252 1.123.1 2.94.107 2.95a1 1 0 0 0-.033.131C3.922 11.783 3 12.023 3 13.378s.965 2.47 2.934 2.47h.808c.003.004.336.458 1.02.458.633 0 1.052-.455 1.056-.459h.77c1.97 0 2.934-1.088 2.934-2.469 0-1.262-.8-1.557-1.019-2.22m9.409-1.548s.146-1.306-.967-1.586V7.5h-.862v.51c-1.174.25-1.023 1.6-1.023 1.6v.224s-.151 1.35 1.023 1.6v1.12c-1.237.218-1.081 1.612-1.081 1.612v.223s-.151 1.35 1.023 1.6v.51h.862v-.523c1.113-.28.966-1.587.966-1.587a.086.086 0 0 0 .089-.084v-.054a.086.086 0 0 0-.088-.085s.145-1.295-.953-1.583v-1.15h-.013c1.175-.25 1.024-1.599 1.024-1.599A.087.087 0 0 0 21 9.75v-.054a.087.087 0 0 0-.088-.085m-.703 4.556h-.079a.087.087 0 0 0-.088.085v.054c0 .046.04.085.088.085h.08c0 .81-.28.946-.374.969a.024.024 0 0 1-.03-.023v-.258c0-.143-.095-.221-.19-.263a.46.46 0 0 0-.377 0c-.095.042-.19.12-.19.263v.258a.024.024 0 0 1-.029.023c-.093-.023-.374-.158-.374-.97v-.223c0-.81.28-.947.373-.97.016-.003.03.008.03.023v.258c0 .143.096.221.19.264a.47.47 0 0 0 .378 0c.094-.043.188-.121.188-.264v-.258c0-.015.015-.026.03-.023.094.023.374.158.374.97m-.02-4.332h.078c0 .812-.28.947-.374.97a.024.024 0 0 1-.03-.023v-.258c0-.143-.094-.221-.188-.264a.46.46 0 0 0-.378 0c-.095.043-.189.12-.189.264v.258c0 .015-.015.026-.03.022-.094-.023-.374-.159-.374-.969V9.61c0-.811.28-.947.374-.97a.024.024 0 0 1 .03.024v.258c0 .142.095.22.189.263.12.054.258.054.378 0 .094-.042.189-.12.189-.263v-.258c0-.016.014-.027.03-.023.094.023.373.16.373.97h-.079a.086.086 0 0 0-.088.084v.054c0 .047.04.085.088.085m-3.589 2.082s.152-1.357-1.033-1.601v-1.22C16.72 8.835 16.57 7.5 16.57 7.5h-.645c0 .812-.28.947-.373.97a.024.024 0 0 1-.03-.023v-.259c0-.142-.095-.22-.19-.263a.46.46 0 0 0-.377 0c-.094.043-.189.12-.189.263v.259c0 .015-.015.026-.03.022-.094-.023-.373-.159-.373-.969h-.645s-.155 1.385 1.07 1.609v1.204c-1.194.24-1.04 1.603-1.04 1.603v.224s-.154 1.364 1.04 1.603v1.149c-1.225.223-1.07 1.608-1.07 1.608h.645c0-.811.28-.946.373-.969a.024.024 0 0 1 .03.023v.258c0 .143.095.221.19.264a.47.47 0 0 0 .377 0c.094-.043.189-.121.189-.264v-.258c0-.016.015-.027.03-.023.094.023.373.16.373.97h.645s.15-1.336-1.004-1.596v-1.163c1.185-.245 1.033-1.602 1.033-1.602a.087.087 0 0 0 .088-.085v-.054a.086.086 0 0 0-.088-.085m-.723.224h.079c0 .812-.28.947-.374.97a.024.024 0 0 1-.03-.023v-.258c0-.143-.095-.221-.189-.264a.46.46 0 0 0-.378 0c-.094.043-.189.121-.189.264v.258c0 .015-.015.026-.03.023-.094-.024-.373-.16-.373-.97v-.224c0-.811.28-.947.373-.97a.024.024 0 0 1 .03.024v.258c0 .143.095.22.19.263a.46.46 0 0 0 .377 0c.094-.042.189-.12.189-.263v-.258c0-.016.015-.027.03-.023.094.023.374.16.374.97h-.08a.087.087 0 0 0-.087.084v.054c0 .047.04.085.088.085" />;
    case "flare": // Flare - the two bars and the dot (brand pink #E62058)
      return <path fill="#E62058" d="M15.892 10.01H7.999A3.99 3.99 0 0 0 4 13.903c0 .057.044.105.105.105h7.893a3.99 3.99 0 0 0 3.999-3.897.106.106 0 0 0-.105-.105zM19.891 4H8a3.986 3.986 0 0 0-3.995 3.897c0 .057.044.105.1.105h11.897a3.99 3.99 0 0 0 4-3.897.106.106 0 0 0-.106-.105zM6.002 20a2.005 2.005 0 0 0 2.001-2.008 2.005 2.005 0 0 0-2.001-2.007A2.005 2.005 0 0 0 4 17.992C4 19.102 4.896 20 6.002 20" />;
    case "sei": // Sei - the wave disc (brand red #DF3C41)
      return <path fill="#DF3C41" d="M18.798 16.2a7.95 7.95 0 0 0-.55-9.185c-.4.099-.655.324-1.065.68a1 1 0 0 0-.11.099 3.35 3.35 0 0 1-2.34.96c-.533 0-.948-.1-1.309-.276-.309-.16-.538-.37-.694-.51l-.035-.034c-.165-.15-.27-.235-.42-.3a2 2 0 0 0-.8-.13c-.57 0-1.158.27-1.709.69-.45.346-.844.76-1.17 1.224L7.349 8.59a7 7 0 0 1 1.504-1.585 4.4 4.4 0 0 1 2.624-.999c.58 0 1.034.09 1.414.26s.635.4.814.56c.19.175.28.25.4.315.11.054.286.114.63.114.6 0 .93-.23 1.349-.6l.13-.109q.416-.385.906-.675a8.011 8.011 0 0 0-13.095 5.173 3.9 3.9 0 0 1 1.445-.29c.79-.016 1.558.25 2.17.749l.019.015c.225.16.379.27.569.35.175.075.4.135.75.135.585 0 .964-.27 1.54-.715l.034-.03c.55-.429 1.294-1.004 2.429-1.004.934 0 1.865.485 2.578.975.636.44 1.22.952 1.74 1.524l-1.124 1a8.6 8.6 0 0 0-1.47-1.29c-.65-.444-1.259-.71-1.724-.71-.59 0-.969.27-1.544.714l-.035.03c-.55.431-1.294 1.006-2.429 1.006-.535 0-.964-.1-1.334-.256-.35-.15-.625-.35-.84-.5l-.015-.01a3 3 0 0 0-.57-.349 1.9 1.9 0 0 0-.75-.135c-.574 0-1.078.235-1.463.51a7.93 7.93 0 0 0 1.769 4.298 9 9 0 0 1 .925-.85c.658-.535 1.518-1.075 2.423-1.2.575-.084 1.06 0 1.484.18.405.18.72.44.96.65l.055.05c.49.42.71.61 1.114.61.465 0 .785-.215 1.25-.584l.09-.076c.425-.335 1.049-.84 1.918-.84.385 0 .775.111 1.115.245.35.135.7.325 1.03.52.23.14.46.29.67.44zm-.91 1.199a7 7 0 0 0-.54-.35 5 5 0 0 0-.8-.41 1.6 1.6 0 0 0-.564-.14c-.315 0-.54.165-1.065.585-.474.38-1.154.916-2.189.916-.99 0-1.624-.56-2.039-.93l-.114-.1c-.225-.195-.4-.325-.581-.4a1.17 1.17 0 0 0-.67-.08c-.498.075-1.099.41-1.694.884q-.423.354-.809.75a8 8 0 0 0 5.153 1.874 8 8 0 0 0 5.912-2.6" />;
    // Terminal-indexed and bridge networks: simplified marks in each brand's own colors.
    case "sonic": // Sonic - the horizon disc (brand orange -> navy) with the wave
      return (
        <>
          <defs>
            <linearGradient id={gid} x1="5" y1="4" x2="19" y2="20" gradientUnits="userSpaceOnUse">
              <stop stopColor="#FE9A4C" />
              <stop offset="1" stopColor="#1A3B7C" />
            </linearGradient>
          </defs>
          <circle cx="12" cy="12" r="9" fill={gfill} />
          <path d="M6.4 12.2c1.9-2.7 3.7-2.7 5.6 0s3.7 2.7 5.6 0" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" />
        </>
      );
    case "celo": // Celo - black C on the brand yellow tile (#FCFF52)
      return (
        <>
          <rect x="3" y="3" width="18" height="18" rx="4.5" fill="#FCFF52" />
          <path d="M16.3 9.1a5.1 5.1 0 1 0 0 5.8" stroke="#000" strokeWidth="2.4" strokeLinecap="round" />
        </>
      );
    case "abstract": // Abstract - the green A (brand #00DE73)
      return (
        <>
          <path fill="#00DE73" d="M12 3.6 21 19.2h-4.1L12 10.7l-4.9 8.5H3z" />
          <rect x="8.6" y="15.6" width="6.8" height="2.2" rx="1.1" fill="#00DE73" />
        </>
      );
    case "apechain": // ApeChain - white A on the brand blue disc (#0054FA)
      return (
        <>
          <circle cx="12" cy="12" r="9.5" fill="#0054FA" />
          <path fill="#fff" fillRule="evenodd" d="M10.6 6.5h2.8L17.6 18h-2.7l-.9-2.6H10L9.1 18H6.4zm1.4 3.2-1.3 3.7h2.6z" />
        </>
      );
    case "soneium": // Soneium - the split circle (brand black/white)
      return (
        <>
          <circle cx="12" cy="12" r="7" fill="#F5F7FA" />
          <path d="M6.6 6.6 17.4 17.4" stroke={MONO_BG} strokeWidth="1.7" />
        </>
      );
    case "gnosis": // Gnosis Chain - the owl eyes on the brand green disc (#04795B)
      return (
        <>
          <circle cx="12" cy="12" r="9.5" fill="#04795B" />
          <circle cx="9" cy="11" r="2.4" stroke="#fff" strokeWidth="1.6" />
          <circle cx="15" cy="11" r="2.4" stroke="#fff" strokeWidth="1.6" />
          <path d="M10.6 15.4 12 16.9l1.4-1.5" stroke="#fff" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </>
      );
    case "ton": // TON - the gem on the brand blue disc (#0098EA)
      return (
        <>
          <circle cx="12" cy="12" r="10" fill="#0098EA" />
          <path fill="#fff" fillRule="evenodd" d="M8.2 7.6h7.6c1.4 0 2.3 1.5 1.6 2.7l-4.7 8.1a.8.8 0 0 1-1.4 0l-4.7-8.1c-.7-1.2.2-2.7 1.6-2.7m3 1.4H8.3c-.4 0-.6.4-.4.7l3.3 5.8zm1.6 0v6.5l3.3-5.8c.2-.3 0-.7-.4-.7z" />
        </>
      );
    case "bitcoin": // Bitcoin - the tilted B on the brand orange disc (#F7931A)
      return (
        <>
          <circle cx="12" cy="12" r="10" fill="#F7931A" />
          <g transform="rotate(14 12 12)" fill="#fff">
            <path fillRule="evenodd" d="M9 6.6h4.2c1.9 0 3 1 3 2.5 0 1-.6 1.7-1.4 2 1.1.3 1.8 1.1 1.8 2.3 0 1.8-1.3 2.9-3.4 2.9H9zm1.9 1.6v2.6h2c.9 0 1.4-.5 1.4-1.3s-.5-1.3-1.4-1.3zm0 4.2v2.9h2.3c1 0 1.6-.5 1.6-1.45s-.6-1.45-1.6-1.45z" />
            <rect x="10.4" y="5.1" width="1.2" height="2" rx=".3" />
            <rect x="12.6" y="5.1" width="1.2" height="2" rx=".3" />
            <rect x="10.4" y="16.1" width="1.2" height="2" rx=".3" />
            <rect x="12.6" y="16.1" width="1.2" height="2" rx=".3" />
          </g>
        </>
      );
    default: // no mark of our own -> a lettered disc, never a generic globe
      return null;
  }
}

/** 7-digit hex or the family color: `${c}14` alpha suffixes need a full #rrggbb. */
export const hex7 = (c: string | undefined, fam: Family) => (c && /^#[0-9a-f]{6}$/i.test(c) ? c : FAMILY_COLOR[fam]);

/** Lettered disc for a network we hold no mark for (deterministic hue from the key). */
function Monogram({ name, seed, size }: { name: string; seed: string; size: number }) {
  const [h1, h2] = addrHues(`0x${seed}`);
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <defs>
        <linearGradient id={`cl-mono-${seed.replace(/[^a-z0-9]/gi, "")}`} x1="3" y1="3" x2="21" y2="21" gradientUnits="userSpaceOnUse">
          <stop stopColor={`hsl(${h1} 70% 52%)`} />
          <stop offset="1" stopColor={`hsl(${h2} 65% 38%)`} />
        </linearGradient>
      </defs>
      <circle cx="12" cy="12" r="10" fill={`url(#cl-mono-${seed.replace(/[^a-z0-9]/gi, "")})`} />
      <text x="12" y="12" dy=".35em" textAnchor="middle" fontSize="11" fontWeight="700" fontFamily="system-ui, sans-serif" fill="#fff">
        {(name.trim()[0] || "?").toUpperCase()}
      </text>
    </svg>
  );
}

/** Marks whose brand colour is itself light (lime, yellow, mint, pale facets): on a LIGHT ground
 *  they measured 1.0-2.7:1, so there they sit on the same dark disc as the black-and-white marks.
 *  Disc marks (Bitcoin, TON, ...) carry their own ground and are left alone. */
const LIGHT_GROUND_DISC: ReadonlySet<Family> = new Set<Family>([
  "ethereum", "robinhood", "bnb", "blast", "mode", "plasma", "sui", "aptos", "near", "berachain", "abstract",
]);

/** Just the glyph at `size` px (no chip): our mark, else the lettered disc. */
export function ChainMark({ chainKey, label, size = 18, color, muted = false, provider = false, chainId, ground = "dark" }: {
  chainKey: string; label?: string; size?: number; color?: string; muted?: boolean; ground?: MarkGround;
  /** a bridge-provider network id: match our marks by exact chainId / name only */
  provider?: boolean; chainId?: number | string | null;
}) {
  const fam = provider ? providerFamily(chainKey, chainId) : familyOf(chainKey);
  if (fam === "generic") return <Monogram name={label || chainDisplayName(chainKey)} seed={chainKey || "chain"} size={size} />;
  const tint = muted ? "#8b90a0" : hex7(color, fam);
  // Unique-ish gradient id so multiple marks of one family on a page don't share an id.
  const gid = `cl-grad-${fam}-${(chainKey || "").replace(/[^a-z0-9]/gi, "")}${ground === "light" ? "-l" : ""}`;
  // Called, not <Mark/>: the token social card renders this with satori, which accepts only plain elements inside an
  // <svg> and threw "Only intrinsic elements are supported inside <svg>" (every token card 502'd; audit 2026-11-02 r3
  // UI-1). Mark is a pure function with no hooks, so React renders the same thing either way.
  const mark = Mark({ fam, color: tint, gid, muted, ground });
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true">
      {MONO_FAMILIES.has(fam) || (ground === "light" && LIGHT_GROUND_DISC.has(fam)) ? (
        <>
          <circle cx="12" cy="12" r="11" fill={MONO_BG} stroke="#ffffff22" strokeWidth=".8" />
          <g transform="translate(12 12) scale(.78) translate(-12 -12)">{mark}</g>
        </>
      ) : mark}
    </svg>
  );
}

