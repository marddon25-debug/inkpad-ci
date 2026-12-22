import "server-only";
import { inkCardLogo, inkLogoBytes } from "@/lib/inkpad/tokenMeta";

// A token's logo as the link-preview card can draw it. The card's drawer (next/og) knows PNG and JPEG only, while the launch
// form writes WebP wherever the browser can: those tokens were shared with two letters in place of their logo. sharp (part
// of this build: lib/server/logoResize.ts) turns any of them into a PNG of the coin's own size, and finds a broken file
// before the drawer does, which would lose the whole card. Without sharp a PNG or JPEG still goes in as it is.

type Sharp = (typeof import("sharp"))["default"];
let lib: Promise<Sharp | null> | undefined;
const loadSharp = () => (lib ??= import(/* turbopackOptional: true */ "sharp").then((m) => (m.default ?? m) as unknown as Sharp, () => null));

/** `px`: the size it is drawn at. "" when there is no logo that can be drawn (the card shows the ticker's letters). */
export async function inkDrawableLogo(dataUri: string | null | undefined, px: number): Promise<string> {
  const l = inkLogoBytes(dataUri);
  if (!l) return "";
  const sharp = await loadSharp();
  if (!sharp) return inkCardLogo(dataUri);
  try {
    const out = await sharp(Buffer.from(l.base64, "base64"), { limitInputPixels: 2048 * 2048, failOn: "error", animated: false })
      .timeout({ seconds: 3 }).resize(px, px, { fit: "cover", kernel: "cubic" }).png().toBuffer();
    return `data:image/png;base64,${out.toString("base64")}`;
  } catch { return ""; }
}
