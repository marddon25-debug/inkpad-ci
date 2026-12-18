import "server-only";
import crypto from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import { AI_KEY_ENV } from "../ai/tradeChat";
import { siteById, type SiteId } from "../../listing/sites";
import { APP_TEXT_MAX, linksIn, type ListingData } from "../../listing/package";

/**
 * The listing agent: writes each picked site's application text in that site's shape (CoinGecko's
 * form answers, a GitHub issue body, an email to a business team, a short tracker blurb), from the
 * token's own facts only. One model call for every site at once, low effort, a hard deadline; on
 * any failure (no key, timeout, refusal, bad output) the deterministic template answers instead,
 * so the panel never waits on the model. The creator reads and edits every text before paying,
 * and the server re-checks it (lib/server/listing/orders.ts: no links that are not the token's).
 */

export const AGENT_MODEL = "claude-opus-5-5";
const DEADLINE_MS = 20_000;

export type AgentTexts = Partial<Record<SiteId, string>>;

/** The links a text may contain: the token's own, nothing else. */
export function allowedLinks(d: ListingData): Set<string> {
  return new Set([d.website, d.twitter, d.telegram, d.discord, d.pageUrl, d.explorerUrl, d.logoUrl, d.bannerUrl].filter(Boolean).map((u) => u.replace(/\/+$/, "")));
}
export function strayLinks(text: string, d: ListingData): string[] {
  const ok = allowedLinks(d);
  return linksIn(text).filter((u) => !ok.has(u.replace(/\/+$/, "")));
}

const facts = (d: ListingData) => ({
  name: d.name, symbol: d.symbol, network: d.chainName, contract: d.address, decimals: d.decimals, totalSupply: d.totalSupply,
  deployer: d.creator, description: d.description || null, website: d.website || null, x: d.twitter || null, telegram: d.telegram || null,
  discord: d.discord || null, explorer: d.explorerUrl || null, tradingPage: d.pageUrl, pool: d.poolAddress || null, dex: d.dexName || null,
  launchDate: d.launchedAt ? new Date(d.launchedAt * 1000).toISOString().slice(0, 10) : null, sourceVerified: d.contractVerified,
  contactEmail: d.contactEmail || null, launchpad: "UniPad",
});

/** What each site's text is for, so the model writes the right shape. */
function brief(id: SiteId): string {
  const s = siteById(id);
  if (id === "coingecko" || id === "coinmarketcap") return `${s.name}: answers for its listing form - one-line summary, 2-4 sentence project description, then "Contract:", "Explorer:", "Website:", "Socials:" lines.`;
  if (id === "binancealpha") return `${s.name}: answers for its application form - project overview, tokenomics (supply, decimals, launch), and trading venue, as short labelled paragraphs.`;
  if (id === "uniswaplist") return `${s.name}: a GitHub issue body requesting addition to the default token list: name, symbol, chain, address, decimals, logo link, website.`;
  if (id === "ave") return `${s.name}: a short, polite email to its business team asking for verified token info, with the facts as lines.`;
  if (id === "trustwallet" || id === "panora" || id === "tonassets") return `${s.name}: the description field for its asset entry (at most 300 characters, plain).`;
  return `${s.name}: a neutral token description for its listing form (at most 400 characters).`;
}

/** The template answer: facts in labelled lines. Always correct, never creative. */
export function templateText(id: SiteId, d: ListingData): string {
  const about = d.description || `${d.name} (${d.symbol}) is a token on ${d.chainName}, launched on UniPad.`;
  const socials = [d.twitter && `X: ${d.twitter}`, d.telegram && `Telegram: ${d.telegram}`, d.discord && `Discord: ${d.discord}`].filter(Boolean) as string[];
  const launched = d.launchedAt ? new Date(d.launchedAt * 1000).toISOString().slice(0, 10) : "";
  const facts = [
    `Name: ${d.name}`,
    `Symbol: ${d.symbol}`,
    `Network: ${d.chainName}`,
    `Contract: ${d.address}`,
    `Decimals: ${d.decimals}`,
    d.totalSupply && `Total supply: ${d.totalSupply}`,
    launched && `Launch date: ${launched}`,
    d.explorerUrl && `Explorer: ${d.explorerUrl}`,
    d.website && `Website: ${d.website}`,
    ...socials,
    d.logoUrl && `Logo: ${d.logoUrl}`,
    `Trading: ${d.pageUrl}${d.dexName ? ` (${d.dexName})` : ""}`,
  ].filter(Boolean) as string[];
  const block = facts.join("\n");
  const contact = [d.contactEmail, d.contactTelegram].filter(Boolean).join(" / ");
  const out = (() => {
    switch (id) {
      case "coingecko":
      case "coinmarketcap":
      case "coinranking":
      case "livecoinwatch":
      case "coincarp":
        return `Summary: ${d.name} (${d.symbol}) on ${d.chainName}.\n\nDescription: ${about}\n\n${block}${contact ? `\nProject contact: ${contact}` : ""}`;
      case "binancealpha":
      case "gatelisting":
      case "mexclisting":
        return [
          `Project overview: ${about}`,
          `Tokenomics: ${d.totalSupply || "-"} total supply, ${d.decimals} decimals, contract ${d.address} on ${d.chainName}${launched ? `, launched ${launched}` : ""}.`,
          `Trading venue: ${d.dexName || "on-chain pool"} via ${d.pageUrl}`,
          d.contractVerified === true ? "Source code: verified on the explorer." : "",
          `Links: ${[d.website, ...[d.twitter, d.telegram, d.discord]].filter(Boolean).join(" ") || "-"}`,
          contact ? `Contact: ${contact}` : "",
        ].filter(Boolean).join("\n\n");
      case "uniswaplist":
        return `Token addition request: ${d.name} (${d.symbol})\n\nchainId network: ${d.chainName}\naddress: ${d.address}\ndecimals: ${d.decimals}\nlogoURI: ${d.logoUrl || "-"}\nwebsite: ${d.website || "-"}\n\n${about}`;
      case "ave":
      case "bitgetwallet":
        return `Hello,\n\nPlease add verified token info for ${d.name} (${d.symbol}) on ${d.chainName}.\n\n${block}\n\nAbout: ${about}${contact ? `\n\nContact: ${contact}` : ""}\n\nThank you.`;
      case "trustwallet":
      case "panora":
      case "tonassets":
      case "debank":
        return about.slice(0, 300);
      default:
        return `${about}\n\n${block}`;
    }
  })();
  return out.slice(0, APP_TEXT_MAX);
}

/** A real Anthropic API key, not an empty or placeholder secret: without one the agent is free
 *  (templates only) and never makes a failing call. */
export const realKey = (k: string) => /^sk-ant-api\d{2}-[A-Za-z0-9_-]{60,}$/.test(k.trim());

// Same facts + same sites = same texts for 15 minutes (the panel re-asks on every pick).
const memo = new Map<string, { at: number; v: Promise<{ texts: AgentTexts; ai: boolean }> }>();

export function draftTexts(d: ListingData, sites: SiteId[]): Promise<{ texts: AgentTexts; ai: boolean }> {
  const ids = [...new Set(sites)].sort();
  const key = crypto.createHash("sha256").update(JSON.stringify([facts(d), ids])).digest("hex");
  const hit = memo.get(key);
  if (hit && Date.now() - hit.at < 15 * 60_000) return hit.v;
  const v = run(d, ids);
  memo.set(key, { at: Date.now(), v });
  // A model miss (timeout, overload) is not remembered: the next pick asks again.
  v.then((r) => { if (!r.ai && realKey(process.env[AI_KEY_ENV] || "")) memo.delete(key); }, () => memo.delete(key));
  if (memo.size > 200) memo.delete(memo.keys().next().value!);
  return v;
}

async function run(d: ListingData, ids: SiteId[]): Promise<{ texts: AgentTexts; ai: boolean }> {
  const fallback = Object.fromEntries(ids.map((id) => [id, templateText(id, d)])) as AgentTexts;
  const apiKey = (process.env[AI_KEY_ENV] || "").trim();
  if (!ids.length || !realKey(apiKey)) return { texts: fallback, ai: false };
  try {
    const client = new Anthropic({ apiKey, timeout: DEADLINE_MS, maxRetries: 0 });
    const schema = {
      type: "object",
      additionalProperties: false,
      required: ["texts"],
      properties: {
        texts: {
          type: "array",
          items: { type: "object", additionalProperties: false, required: ["site", "text"], properties: { site: { type: "string", enum: ids }, text: { type: "string" } } },
        },
      },
    };
    const res = await client.beta.messages.create({
      model: AGENT_MODEL,
      max_tokens: 6000,
      output_config: { effort: "low", format: { type: "json_schema", schema } },
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      system:
        "You prepare token listing applications for a launchpad. Write ONLY from the facts given. Never invent a team, partners, roadmap, audits, utility, " +
        "numbers, prices, or links; never promise returns or hype. If a fact is missing, leave it out. Plain text, no markdown, no HTML. " +
        "Use only the links that appear in the facts. Keep each text under " + APP_TEXT_MAX + " characters.",
      messages: [{
        role: "user",
        content: `Facts (JSON):\n${JSON.stringify(facts(d))}\n\nWrite one text per site:\n${ids.map((id) => `- ${id}: ${brief(id)}`).join("\n")}`,
      }],
    });
    if (res.stop_reason !== "end_turn") return { texts: fallback, ai: false };
    const raw = res.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === "text").map((b) => b.text).join("");
    const parsed = JSON.parse(raw) as { texts?: { site: string; text: string }[] };
    const out: AgentTexts = { ...fallback };
    let used = false;
    for (const t of parsed.texts ?? []) {
      const id = t.site as SiteId;
      const text = String(t.text ?? "").replace(/\r/g, "").trim().slice(0, APP_TEXT_MAX);
      // A text with a link that is not the token's, or HTML, falls back to the template.
      if (!ids.includes(id) || !text || /<[a-z/!]/i.test(text) || strayLinks(text, d).length) continue;
      out[id] = text;
      used = true;
    }
    return { texts: out, ai: used };
  } catch {
    return { texts: fallback, ai: false };
  }
}
