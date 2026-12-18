// StarkTools: every STARKPad tool in one list (the hub at /starknet/tools). `tool` entries run on the hub page itself
// (?tool=<id>); `href` entries are STARKPad pages or tabs that already exist and are linked, not rebuilt. Copy rules
// (pinned by scripts/starktools.test.mjs): STARKPad's name only, no emojis, no dashes as decoration. Tools that create
// artificial market activity (volume, two-sided self-trading, chart painting, holder-count inflation) are not listed
// and not built (docs/STARKTOOLS_PARITY_PLAN.md section 3).

import { STARKTOOLS_LAUNCH } from "./flag";

export type StarkToolGroup = "Wallets and sending" | "Tokens and locks" | "Trading" | "Creators" | "Research";
export const STARK_TOOL_GROUPS: readonly StarkToolGroup[] = ["Wallets and sending", "Tokens and locks", "Trading", "Creators", "Research"];
export type StarkToolId = "balances" | "approvals" | "snapshot" | "vanity" | "launch-pad" | "launch-ext";

export interface StarkTool {
  id: string;
  name: string;
  group: StarkToolGroup;
  /** one line for the card */
  desc: string;
  /** what it costs, in words (no new fee: network fee only unless an existing fee applies) */
  cost: string;
  /** set: runs on the hub (?tool=id) */
  tool?: StarkToolId;
  /** set: an existing STARKPad page or tab */
  href?: string;
  /** shown only when the existing flag for it is on */
  needs?: "starknetTools";
  isNew?: boolean;
}

const TOOLS_TAB = "/starknet#tools";

/** Off unless NEXT_PUBLIC_STARKTOOLS_LAUNCH=1 (flag.ts): not listed, not openable. */
export const LAUNCH_TOOLS: readonly StarkTool[] = [
  { id: "vanity", tool: "vanity", isNew: true, group: "Creators", name: "Vanity address", desc: "Pick how your token's address ends, found on your own device with every core, then launch with it.", cost: "Free, nothing is signed" },
  { id: "launch-pad", tool: "launch-pad", isNew: true, group: "Creators", name: "Launch and bundle on STARKPad", desc: "Launch on STARKPad's curve and send your opening buy to up to 50 wallets in the same transaction.", cost: "Network fee, plus the bundle fee on buys for other wallets" },
  { id: "launch-ext", tool: "launch-ext", isNew: true, group: "Creators", name: "Launch and bundle on an Ekubo pad", desc: "Launch on another Starknet launchpad from your own wallet, with your opening buys sent to up to 50 wallets in the launch transaction.", cost: "That pad's creation fee, plus the bundle fee on buys for other wallets" },
];

export const STARK_TOOLS: readonly StarkTool[] = [
  // ── built for StarkTools (this hub) ──
  { id: "balances", tool: "balances", isNew: true, group: "Wallets and sending", name: "Balance checker", desc: "See what up to 500 wallets hold: STRK, ETH, USDC and any token. Import and export CSV.", cost: "Free, no wallet needed" },
  { id: "approvals", tool: "approvals", isNew: true, group: "Tokens and locks", name: "Approvals", desc: "See which contracts can still spend your tokens, and revoke them in one transaction.", cost: "Network fee only" },
  { id: "snapshot", tool: "snapshot", isNew: true, group: "Research", name: "Holder snapshot", desc: "The top holders of a STARKPad launch as an airdrop list, split by holding or equally.", cost: "Free, read-only" },
  // ── already on STARKPad: linked ──
  { id: "multisend", href: TOOLS_TAB, group: "Wallets and sending", name: "Multisend", desc: "Send a token to many wallets in as few transactions as your wallet allows. Paste or import a list.", cost: "Network fee only" },
  { id: "wallets", href: TOOLS_TAB, needs: "starknetTools", group: "Wallets and sending", name: "Wallets and collect", desc: "Generate wallets, fund them and collect them back into one.", cost: "Network fee only" },
  { id: "bridge", href: "/starknet#bridge", group: "Wallets and sending", name: "Bridge", desc: "Move tokens into or out of Starknet.", cost: "Route fees, shown before you sign" },
  { id: "burn", href: TOOLS_TAB, group: "Tokens and locks", name: "Burn", desc: "Burn tokens for good.", cost: "Network fee only" },
  { id: "lock", href: TOOLS_TAB, group: "Tokens and locks", name: "Token lock", desc: "Lock tokens until a date. Nobody can unlock early.", cost: "Network fee only" },
  { id: "lp-lock", href: TOOLS_TAB, group: "Tokens and locks", name: "LP lock", desc: "Lock an Ekubo position until a date; its fees stay collectable.", cost: "Network fee only" },
  { id: "launch", href: "/starknet#launch", group: "Creators", name: "Launch a token", desc: "Create a token with its pool in one transaction.", cost: "See the launch page" },
  { id: "creator", href: "/starknet/creator", group: "Creators", name: "Creator fees", desc: "Claim what your launches earned.", cost: "Network fee only" },
  { id: "rewards", href: "/starknet/rewards", group: "Creators", name: "Rewards", desc: "Holder rewards, referrals and points in one place.", cost: "Network fee only" },
  { id: "trade", href: "/starknet#trade", group: "Trading", name: "Swap", desc: "Trade any Starknet token at the best route.", cost: "Route fees, shown before you sign" },
  { id: "orders", href: "/starknet#trade", group: "Trading", name: "Orders", desc: "Limit, stop, take profit, trailing stop, DCA and TWAP on each token's page.", cost: "Network fee per fill" },
  { id: "bundle", href: "/starknet/bundle", group: "Trading", name: "Bundle manager", desc: "Up to 100 of your own wallets: fund, buy, sell and sweep any token.", cost: "See the bundle page" },
  { id: "portfolio", href: "/starknet#portfolio", group: "Research", name: "Portfolio", desc: "Your holdings and their value.", cost: "Free" },
  ...(STARKTOOLS_LAUNCH ? LAUNCH_TOOLS : []),
];

/** The tools shown: `starknetTools` is the existing NEXT_PUBLIC_STARKNET_TOOLS flag for the wallets tab. */
export const visibleTools = (flags: { starknetTools: boolean }) => STARK_TOOLS.filter((t) => !t.needs || flags[t.needs]);
export const starkToolById = (id: string | null | undefined): StarkTool | null => STARK_TOOLS.find((t) => t.tool && t.id === id) ?? null;
