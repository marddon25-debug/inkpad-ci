import type { Metadata } from "next";
import { withBase } from "@/lib/basePath";
import { EarlyFetch } from "@/components/EarlyFetch";
import { CORE_TOKENS } from "@/lib/starknet/constants";
import { snAddress } from "@/lib/starknet/encode";
import { getLaunch } from "@/lib/server/starknet/launches";
import { externalTokens } from "@/lib/server/starknet/external";

// A Starknet token's terminal is a STARKPad page from the first byte: its own title and icons
// (Starknet addresses are felts, up to 64 hex digits; EVM addresses are exactly 40), and link
// previews that name the token (from the launch registry or the board's list: both cached reads).
const ICONS: Metadata["icons"] = {
  icon: [{ url: withBase("/starkpad-icon.svg"), type: "image/svg+xml" }, { url: withBase("/starkpad-32.png"), sizes: "32x32", type: "image/png" }],
  shortcut: withBase("/starkpad-32.png"),
  apple: [{ url: withBase("/starkpad-180.png"), sizes: "180x180" }],
};
const SITE = "https://starkpad.fun";
const MARK = `${SITE}/launchpad/starkpad-512.png`;
const one = (s: string) => s.replace(/\s+/g, " ").trim();

async function tokenMeta(addr: string): Promise<{ name: string; symbol: string; image: string; about: string } | null> {
  const find = async () => {
    const core = CORE_TOKENS.find((t) => BigInt(t.address) === BigInt(addr));
    if (core) return { name: core.name, symbol: core.symbol, image: "", about: "" };
    const l = await getLaunch(addr).catch(() => null);
    if (l) return { name: l.name, symbol: l.symbol, image: l.profile?.image ?? "", about: l.profile?.description ?? "" };
    const e = (await externalTokens().catch(() => [])).find((t) => BigInt(t.token) === BigInt(addr));
    return e ? { name: e.name, symbol: e.symbol, image: e.logo, about: "" } : null;
  };
  // A preview is never worth a slow first byte: no answer in 1.2 s, the generic card.
  return Promise.race([find().catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), 1200))]);
}

export async function generateMetadata({ params }: { params: Promise<{ address: string }> }): Promise<Metadata> {
  const { address } = await params;
  const hex = /^0x([0-9a-fA-F]+)$/.exec(address)?.[1] ?? "";
  if (hex.length <= 40) return {};
  // (a 64-digit address past the felt range is another chain's, an Aptos one: the generic card)
  const addr = snAddress(address);
  const t = addr ? await tokenMeta(addr) : null;
  const sym = t?.symbol ? `$${one(t.symbol).slice(0, 16)}` : "";
  const title = t ? `${one(t.name).slice(0, 48) || sym}${sym && one(t.name) ? ` (${sym})` : ""} · STARKPad` : "STARKPad terminal";
  const description = t?.about ? one(t.about).slice(0, 160) : `Chart, trades, holders and one-transaction swaps for ${sym || "a Starknet token"} on STARKPad.`;
  // Absolute (link previews need it): a stored logo is served by the app itself, under its base path.
  const img = t?.image && !t.image.startsWith("data:") ? (t.image.startsWith("/") ? `${SITE}${t.image}` : /^https:\/\//.test(t.image) ? t.image : "") : "";
  const images = img ? [{ url: img, alt: sym || "Token logo" }] : [{ url: MARK, width: 512, height: 512, alt: "STARKPad" }];
  return {
    title: { absolute: title },
    description,
    // (only for a token known to be Starknet's: the same address shape serves other chains)
    ...(t ? { alternates: { canonical: `${SITE}/launchpad/terminal/${addr}?chain=starknet` } } : {}),
    openGraph: { title, description, siteName: "STARKPad", type: "website", ...(t ? { url: `${SITE}/launchpad/terminal/${addr}?chain=starknet` } : {}), images },
    twitter: { card: "summary", title, description, images: images.map((i) => i.url) },
    icons: ICONS,
  };
}

// A Starknet token page's data and 15m chart start loading with the HTML (same URLs the page polls).
const SN_BUILD = 'if(!/[?&]chain=starknet(&|$)/.test(q))return;var a=m[1];return["/api/terminal/"+a+"?chain=starknet","/api/starknet/chart?token="+a+"&tf=15m"]';

export default function TerminalLayout({ children }: { children: React.ReactNode }) {
  return (
    <>
      <EarlyFetch match="/terminal/(0x[0-9a-fA-F]{41,64})/?$" build={SN_BUILD} />
      {children}
    </>
  );
}
