// A token as INK Launcher's lists get it (/api/tokens?listed=1): without what only its own page shows, and with its picture
// by address. The pictures are written into the tokens' own metadata, two kilobytes each, and went out to every visitor again
// with every refresh of the list: with 300 launches 750 KB, every 15 seconds. By address a browser fetches each one once.
// Pure. Tested in scripts/inkpad-numbers.test.mjs.
import { withBase } from "../basePath";
import { inkLogoBytes } from "./tokenMeta";

export const inkLogoPath = (address: string): string => withBase(`/api/ink-token/${address}/logo`);

export function inkListRow<T extends { address: string; logo: string; spark?: number[]; description?: string; pitch?: string; socials?: unknown }>(t: T): Omit<T, "description" | "pitch" | "socials"> {
  const { description: _d, pitch: _p, socials: _s, ...row } = t;
  // (the card's line is 92 px high: five digits of a price draw the same one as seventeen)
  return { ...row, ...(t.spark ? { spark: t.spark.map((p) => Number(p.toPrecision(5))) } : {}), logo: inkLogoBytes(t.logo) ? inkLogoPath(t.address) : t.logo };
}
