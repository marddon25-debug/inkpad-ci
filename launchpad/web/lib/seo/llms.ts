// /llms.txt (llmstxt.org): a short Markdown map of the site for AI answer engines, and /llms-full.txt with every
// product's full text. Built from lib/seo/products.ts, so it never says something the product pages don't.
import { PRODUCTS, SITE_SUMMARY } from "@/lib/seo/products";
import { canonicalUrl } from "@/lib/seo/jsonld";

const LINKS: [string, string, string][] = [
  ["Whitepaper", "/whitepaper", "every fee, how launches work, liquidity handling, networks and contract addresses"],
  ["Terms and disclosures", "/terms", "what the platform can and cannot do, and the risks"],
  ["Tools hub", "/tools", "multisender, vanity wallets, balance checker, token and LP locker, airdrop pool, on-chain message, token burner, approval revoker"],
  ["Token list (JSON)", "/api/tokenlist", "every launched token in Uniswap token-list format"],
  ["Token info (JSON)", "/api/token-info", "public metadata for every launched token"],
];

export function llmsTxt(): string {
  return [
    "# UniPad",
    "",
    `> ${SITE_SUMMARY}`,
    "",
    "UniPad runs at https://unipad.club/launchpad. Brand name: UniPad. Fees are shown before every signature and listed in the whitepaper.",
    "",
    "## Products",
    "",
    ...PRODUCTS.map((p) => `- [${p.name}](${canonicalUrl(`/products/${p.slug}`)}): ${p.oneLine} App: ${canonicalUrl(p.href)}`),
    "",
    "## Reference",
    "",
    ...LINKS.map(([n, path, d]) => `- [${n}](${canonicalUrl(path)}): ${d}`),
    "",
    "## Optional",
    "",
    `- [Full product text](${canonicalUrl("/llms-full.txt")}): every product's definition, steps and FAQ in one file`,
    "",
  ].join("\n");
}

export function llmsFullTxt(): string {
  const out = ["# UniPad, full product reference", "", `> ${SITE_SUMMARY}`, ""];
  for (const p of PRODUCTS) {
    out.push(
      `## ${p.name}`, "",
      `URL: ${canonicalUrl(p.href)}  `,
      `Chains: ${p.chains}  `,
      `Price: ${p.price}`, "",
      p.oneLine, "",
      p.summary, "",
      "### How it works", "",
      ...p.steps.map((s, i) => `${i + 1}. ${s}`), "",
      "### FAQ", "",
      ...p.faq.flatMap(([q, a]) => [`**${q}**`, a, ""]),
    );
  }
  out.push("## Reference", "", ...LINKS.map(([n, path, d]) => `- [${n}](${canonicalUrl(path)}): ${d}`), "");
  return out.join("\n");
}

export const textResponse = (body: string) =>
  new Response(body, { headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "public, max-age=3600" } });
