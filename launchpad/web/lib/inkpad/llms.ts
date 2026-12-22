// INK Launcher in plain text for AI answer engines (llmstxt.org), served at /llms.txt. Only what the site itself says and
// the contracts do; a figure an owner can change is named with the page that reads it, never written down here.
import { withBase } from "@/lib/basePath";
import { inkChain } from "@/components/inkpad/inkChain";
import { INKPAD, INKPAD_LINKS, inkOwnHost } from "./site";

const WHAT: Record<string, string> = {
  "/ink": "every token launched here, with live prices",
  "/ink/terminal": "one token's chart, landed trades and a buy and sell box, beside the whole list",
  "/ink/launch": "launch a token: name, logo, links, the coin it pairs with, its opening market cap and an optional first buy",
  "/ink/portfolio": "the connected wallet's tokens and ETH on Ink",
  "/ink/bridge": "move ETH or USDC between Ink and other chains",
  "/ink/tools": "the bundler and the multisender",
  "/ink/referrals": "referral links",
  "/ink/docs": "how launches, pools and fees work, with the contract addresses",
};

export function inkLlmsText(): string {
  const at = (p: string) => `https://${inkOwnHost()}${withBase(p)}`;
  const pad = inkChain()?.contracts.launchpad;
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
    "- The creator can buy in the same transaction, before anybody else, and can set a creator tax up to the pad's cap.",
    "- The pool's own fee is 0%. A trade pays the platform fee and the token's creator tax.",
    `- The current fees and limits are read from the contract and shown on ${at("/ink/docs")}`,
    "- Names, logos and descriptions are written by each token's creator and are not checked.",
    "",
    "## Pages",
    "",
    ...INKPAD_LINKS.map((l) => `- [${l.label}](${at(l.href)})${WHAT[l.href] ? `: ${WHAT[l.href]}` : ""}`),
    ...(pad ? ["", "## Contracts", "", `- Launchpad: ${pad}`, `- All of them, with links: ${at("/ink/docs")}`] : []),
    "",
  ].join("\n");
}
