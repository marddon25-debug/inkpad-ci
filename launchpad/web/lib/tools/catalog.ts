// The /tools catalog: every UniPad tool in one list, grouped like a toolbox. `page` tools run inside /tools
// (?tool=<id>); `href` tools are UniPad pages of their own, listed here so people can find them.
import { STARKNET_TOOLS } from "@/lib/starknet/toolsFlag";
export type ToolGroup = "Send & wallets" | "Lock & vest" | "Airdrops" | "Token tools" | "Launch & trade" | "Research";
export const TOOL_GROUPS: readonly ToolGroup[] = ["Send & wallets", "Lock & vest", "Airdrops", "Token tools", "Launch & trade", "Research"];

export interface ToolInfo {
  id: string;
  name: string;
  group: ToolGroup;
  /** one line for the card and the page header */
  desc: string;
  price: string;
  /** chains in words, for the card */
  chains: string;
  icon: "send" | "sparkle" | "lock" | "layers" | "gift" | "chat" | "flame" | "shield" | "search" | "rocket" | "bridge" | "swap" | "coins" | "chart" | "users";
  href?: string;
  badge?: "New" | "Popular";
  steps?: string[];
  faq?: Array<[string, string]>;
}

const NON_CUSTODIAL: [string, string] = ["Is it safe?", "Yes. Everything runs in your browser and is signed by your own wallet. UniPad never holds your keys or your tokens."];

export const TOOLS: readonly ToolInfo[] = [
  {
    id: "multisender", name: "Multisender", group: "Send & wallets", icon: "send", badge: "Popular",
    desc: "Send to up to 200 wallets at once, on one chain or across chains.",
    price: "Free within a chain · 1% across chains", chains: "32 chains incl. Solana, Arc, Base, BNB",
    steps: ["Connect and unlock", "Pick route, wallets and amount", "Review and send"],
    faq: [NON_CUSTODIAL, ["What does it cost?", "Within one chain: only the network fee. Across chains: Circle's delivery fee plus UniPad's 1%."], ["Can I get the deposits back?", "Yes. Collect sweeps USDC, coin and account rent back from emptied wallets."]],
  },
  { id: "elysium-send", name: "Elysium multisender", group: "Send & wallets", icon: "send", href: "/tools?tool=multisender&chain=elysium", badge: "New",
    desc: "Send HYPE or any token to many wallets on Elysium, or bring HYPE over from HyperEVM.", price: "Free (network fees only)", chains: "Elysium + HyperEVM" },
  {
    id: "vanity", name: "Vanity wallets", group: "Send & wallets", icon: "sparkle",
    desc: "Make a wallet address that starts or ends how you want.",
    price: "Free", chains: "Solana and every EVM chain",
    steps: ["Connect and unlock", "Type your letters", "Keep the wallet"],
    faq: [NON_CUSTODIAL, ["How long does it take?", "Each extra letter takes about 58 times longer on Solana and 16 times longer on EVM. 4 to 5 letters is quick."]],
  },
  {
    id: "balances", name: "Balance checker", group: "Send & wallets", icon: "search", badge: "New",
    desc: "See what up to 500 wallets hold.",
    price: "Free", chains: "32 chains incl. Solana",
    steps: ["Pick the chain", "Paste the wallets", "Check"],
    faq: [["Do I need a wallet?", "No. It only reads public balances."]],
  },
  {
    id: "locker", name: "Token locker", group: "Lock & vest", icon: "lock", badge: "New",
    desc: "Lock or vest tokens with a public proof page.",
    price: "Free (network fee only)", chains: "EVM chains incl. Elysium",
    steps: ["Paste the token", "Set amount and unlock date", "Lock"],
    faq: [NON_CUSTODIAL, ["Can UniPad move my locked tokens?", "No. The locker has no owner and no admin. Only the beneficiary can withdraw, and only what has unlocked."], ["Can I extend a lock?", "Yes, the beneficiary can push the date later, never earlier."]],
  },
  {
    id: "lp-locker", name: "LP locker", group: "Lock & vest", icon: "layers", badge: "New",
    desc: "Lock liquidity so holders can see it is safe.",
    price: "Free (network fee only)", chains: "EVM chains incl. Elysium",
    steps: ["Paste the LP token", "Set the unlock date", "Lock"],
    faq: [NON_CUSTODIAL, ["Do I lose my LP fees?", "No. For a v3 position, Collect fees sends the trading fees to you while the position stays locked."]],
  },
  {
    id: "lock-proof", name: "Lock lookup", group: "Lock & vest", icon: "shield", href: "/lock",
    desc: "Look up any UniPad lock.", price: "Free", chains: "UniPad launch chains",
  },
  {
    id: "airdrop", name: "Airdrop pool", group: "Airdrops", icon: "gift", badge: "New",
    desc: "Let a list of wallets claim your token.",
    price: "Free (network fee only)", chains: "EVM chains incl. Elysium",
    steps: ["Paste the token and list", "Set the end date", "Create and share"],
    faq: [NON_CUSTODIAL, ["Who pays the gas to claim?", "Each wallet claims its own share, so you only pay to create the pool. For pushing tokens to everyone yourself, use the Multisender."], ["What happens to unclaimed tokens?", "After the end date you can take them back in one click."]],
  },
  { id: "rewards", name: "Claim rewards", group: "Airdrops", icon: "coins", href: "/rewards", desc: "Claim fees and rewards owed to your wallet.", price: "Free", chains: "UniPad chains" },
  {
    id: "message", name: "On-chain message", group: "Token tools", icon: "chat", badge: "New",
    desc: "Send a message on-chain to any address.",
    price: "Network fee only", chains: "32 chains incl. Solana",
    steps: ["Paste the address", "Write the message", "Send"],
    faq: [["Who can read it?", "Anyone. It is public on the chain forever, so never put a secret in it."]],
  },
  {
    id: "burn", name: "Token burner", group: "Token tools", icon: "flame", badge: "New",
    desc: "Burn tokens for good.",
    price: "Network fee only", chains: "32 chains incl. Solana",
    steps: ["Paste the token", "Type the amount", "Burn"],
    faq: [["Can it be undone?", "No. Burned tokens are gone for good."]],
  },
  {
    // its own page since 2026-11-11 (/revoke: every approval on every chain at once); /tools?tool=revoke still opens
    // the one-pair check for old links
    id: "revoke", name: "Revoke approvals", group: "Token tools", icon: "shield", badge: "New", href: "/revoke",
    desc: "See every approval your wallet gave, on every chain, and revoke them.",
    price: "Network fee only", chains: "32 EVM chains + Solana",
    steps: ["Paste token and spender", "Check", "Revoke"],
  },
  { id: "create", name: "Token creator", group: "Token tools", icon: "rocket", href: "/create", desc: "Launch a token with its pool.", price: "From the network fee", chains: "UniPad launch chains", badge: "Popular" },
  { id: "bundle", name: "Bundler", group: "Launch & trade", icon: "users", href: "/bundle", desc: "Buy and sell a token from many wallets at once.", price: "See the page", chains: "Arc, Solana, Base, BNB and more" },
  { id: "bridge", name: "Bridge", group: "Launch & trade", icon: "bridge", href: "/bridge", desc: "Move any token between chains.", price: "Route fees", chains: "All major chains" },
  { id: "swap", name: "Swap", group: "Launch & trade", icon: "swap", href: "/swap", desc: "Trade any token at the best price.", price: "Route fees", chains: "UniPad chains" },
  { id: "otc", name: "OTC desk", group: "Launch & trade", icon: "coins", href: "/otc", desc: "Buy or sell a block of tokens with escrow.", price: "See the page", chains: "UniPad chains" },
  { id: "copytrade", name: "Copytrade", group: "Launch & trade", icon: "chart", href: "/copytrade", desc: "Copy a pump.fun wallet's trades.", price: "1% per trade", chains: "Solana" },
  { id: "stocks", name: "Uni stocks", group: "Launch & trade", icon: "chart", href: "/stocks", desc: "Buy tokenized stocks on Arc.", price: "See the page", chains: "Arc" },
  { id: "simulate", name: "Launch simulator", group: "Research", icon: "chart", href: "/simulate", desc: "See how a launch would trade.", price: "Free", chains: "UniPad chains" },
  { id: "terminal", name: "Terminal", group: "Research", icon: "chart", href: "/terminal", desc: "Live charts, trades and holders.", price: "Free", chains: "Solana, EVM, Starknet, Sui" },
  { id: "scan", name: "Scan", group: "Research", icon: "search", href: "/scan", desc: "Look up any token, wallet or transaction.", price: "Free", chains: "UniPad chains" },
  // Starknet (components/tools/StarknetTools.tsx): listed only with NEXT_PUBLIC_STARKNET_TOOLS=1
  ...(STARKNET_TOOLS ? [{
    id: "starknet", name: "Starknet tools", group: "Send & wallets" as const, icon: "send" as const, badge: "New" as const,
    desc: "Send STRK, ETH or any token to many wallets, collect them back, and generate wallets.",
    price: "Free (network fees only)", chains: "Starknet",
    steps: ["Connect your Starknet wallet", "Paste or import the wallets", "Review and send"],
    faq: [NON_CUSTODIAL, ["Can I use the wallets in Argent X or Braavos?", "No: they are OpenZeppelin accounts, which those wallets can't import. Use them here, on STARKPad or with starknet.js."], ["What does a new wallet cost?", "Its first transaction deploys its account, paid from its own STRK; the tool shows the live cost before you fund."]],
  } as ToolInfo] : []),
];

export const toolById = (id: string | null | undefined) => TOOLS.find((t) => t.id === id && !t.href) ?? null;
