// INK Launcher in plain text for AI answer engines (llmstxt.org), served at /llms.txt. Only what the site itself says and
// the contracts do; a figure an owner can change is named with the page that reads it, never written down here.
import { withBase } from "@/lib/basePath";
import { inkChain } from "@/components/inkpad/inkChain";
import { inkAirdropAddress } from "./airdrop";
import { INK_POOL_WALLETS_MAX } from "./pool";
import { INKPAD, INKPAD_LINKS, inkOwnHost } from "./site";

const WHAT: Record<string, string> = {
  "/ink": "the tokens launched here with live prices, and the tools for those who launch and trade",
  "/ink/terminal": "the tokens that trade on Ink, launched here or elsewhere: chart, landed trades and a buy and sell box, beside the whole list",
  "/ink/launch": "launch a token: name, logo, links, the coin it pairs with, its opening market cap and an optional first buy",
  "/ink/portfolio": "the connected wallet's tokens and ETH on Ink",
  "/ink/bridge": "move ETH, USDC and other coins between Ink and other networks",
  "/ink/tools": "every tool on one page",
  "/ink/bundle": "buy and sell one token from many of your own wallets at once",
  "/ink/airdrop": "send one token to many wallets",
  "/ink/referrals": "referral links",
  "/ink/docs": "how launches, pools and fees work, with the contract addresses",
};

export function inkLlmsText(): string {
  const at = (p: string) => `https://${inkOwnHost()}${withBase(p)}`;
  const pad = inkChain()?.contracts.launchpad;
  const pages = [...INKPAD_LINKS, { href: "/ink/bundle", label: "Bundler" }, ...(inkAirdropAddress() ? [{ href: "/ink/airdrop", label: "Multisender" }] : [])];
  return [
    `# ${INKPAD.name}`,
    "",
    `> ${INKPAD.description}`,
    "",
    `${INKPAD.name} runs at https://${inkOwnHost()} on ${INKPAD.chainLabel} (chain ${INKPAD.chainId}), an Ethereum layer 2. On X: ${INKPAD.x}`,
    "",
    "## How it works",
    "",
    "- One transaction creates a token with a fixed supply of 1,000,000,000 and opens its own Uniswap v4 pool. The creator adds no liquidity.",
    `- The creator can buy in the same transaction, before anybody else, also for an airdrop to up to ${INK_POOL_WALLETS_MAX} wallets, and can set a creator tax up to the pad's cap.`,
    "- The pool's own fee is 0%. A trade pays the platform fee and the token's creator tax.",
    `- The current fees and limits are read from the contract and shown on ${at("/ink/docs")}`,
    "- Names, logos and descriptions are written by each token's creator and are not checked.",
    "",
    "## Pages",
    "",
    ...pages.map((l) => `- [${l.label}](${at(l.href)})${WHAT[l.href] ? `: ${WHAT[l.href]}` : ""}`),
    ...(pad ? ["", "## Contracts", "", `- Launchpad: ${pad}`, `- Those that launches and trades use, with links: ${at("/ink/docs")}`] : []),
    "",
  ].join("\n");
}
