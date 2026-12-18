// UniPad's products, written once for people, search engines and AI answer engines: /products,
// /products/<slug>, /llms.txt, /llms-full.txt and the sitemap all read this list.
//
// Every sentence is a claim the live product keeps (tools catalog, page metadata, contracts). No
// fee number appears here unless it is fixed in code and shown before signing; everything else
// points at the page, which shows the exact fee, and at the whitepaper. Search phrases in `queries`
// are what people type for this kind of tool; they are used as keywords, never repeated as filler.

export interface Product {
  slug: string;
  name: string;
  /** The app page that does the work (under the basePath). */
  href: string;
  /** One-line definition: what it is, in plain words. */
  oneLine: string;
  /** Longer factual summary, two or three sentences. */
  summary: string;
  steps: [string, string, string];
  faq: [string, string][];
  chains: string;
  price: string;
  category: "FinanceApplication" | "UtilitiesApplication" | "DeveloperApplication";
  queries: string[];
}

const KEYS = "Keys made by UniPad's tools are derived in your browser from a wallet signature and never sent to a server; UniPad cannot move your funds.";

export const PRODUCTS: Product[] = [
  {
    slug: "arc-launchpad",
    name: "Arc token launchpad",
    href: "/create",
    oneLine: "Launch a token on Arc, Circle's USDC-gas blockchain, with its trading pool open from the first block.",
    summary:
      "UniPad's launchpad deploys your token and opens its market in one onchain flow on Arc mainnet. " +
      "Trading is priced in USDC, the token page shows the chart, holders and trades, and the liquidity outcome is readable on chain. " +
      "Every fee is listed in the whitepaper and shown before you sign.",
    steps: [
      "Connect a wallet and enter the token's name, ticker, logo and links.",
      "Pick the launch settings (starting market cap, optional creator tax, optional bundle buy) and sign once.",
      "Share the token page: the market is live and anyone can trade it on UniPad.",
    ],
    faq: [
      ["What is Arc?", "Arc is Circle's layer-1 blockchain, where USDC pays the gas. UniPad launches and trades are priced in USDC there."],
      ["Do I need to write code?", "No. The create page deploys the token and its pool for you."],
      ["What happens to the liquidity?", "The token page and the whitepaper state whether a launch's liquidity is burned or locked, and both can be checked on chain."],
      ["Can I test a launch first?", "Yes. The launch simulator shows the price, market cap and per-wallet supply of a launch without sending a transaction."],
      ["What does it cost?", "The network fee plus the platform fees listed in the whitepaper. The total is shown before you sign."],
    ],
    chains: "Arc mainnet",
    price: "Network fee plus the platform fees in the whitepaper",
    category: "FinanceApplication",
    queries: ["Arc launchpad", "launch token on Arc", "Arc mainnet token", "USDC launchpad", "fair launch token", "token launchpad", "memecoin launchpad"],
  },
  {
    slug: "token-bundler",
    name: "Token bundler",
    href: "/bundle",
    oneLine: "Buy and sell one token from many wallets at once, from a single dashboard.",
    summary:
      "The bundler creates a set of wallets for you (or takes ones you import), funds them from your main wallet and runs their buys and sells in parallel. " +
      "Sizes can be equal, randomised within a range or set per wallet, positions and P&L are tracked live, and a sweep returns every wallet's tokens and funds to you. " +
      KEYS,
    steps: [
      "Create wallets from one signature of your main wallet (the same signature recreates them later), or import your own.",
      "Fund them in one step from your main wallet.",
      "Buy, sell or sweep from all of them at once, with equal, random or per-wallet sizes.",
    ],
    faq: [
      ["Which chains does the bundler support?", "Arc, Solana (including pump.fun and PumpSwap tokens), Base, BNB Chain and more; the dashboard lists the live set."],
      ["Does UniPad hold my bundle wallets?", "No. " + KEYS],
      ["Can I recover the wallets?", "Yes. Signing the same message with the same main wallet recreates the same wallets, and you can export their keys."],
      ["What does it cost?", "A bundle fee that scales with the number of wallets, plus network and pool fees. The exact amount is shown before you sign."],
      ["Will people see that the wallets are linked?", "Possibly. Funding and trades are public on chain, and holder-analysis tools can cluster wallets funded from one source."],
    ],
    chains: "Arc, Solana, Base, BNB Chain and more",
    price: "Bundle fee by wallet count, shown before signing",
    category: "FinanceApplication",
    queries: ["token bundler", "crypto bundler", "Solana bundler", "pump.fun bundler", "multi wallet buy", "bundle buy tool", "Arc bundler"],
  },
  {
    slug: "multisender",
    name: "Multisender",
    href: "/tools?tool=multisender",
    oneLine: "Send USDC, a chain's coin or any token to up to 200 wallets at once, on one chain or across chains.",
    summary:
      "The multisender pays a list of addresses in as few transactions as the chain allows. Within one chain it costs only the network fee. " +
      "Across chains, USDC moves over Circle's CCTP between 23 chains (Solana, Arc and Circle's EVM chains), and UniPad's 1% is named before you sign. " +
      KEYS,
    steps: [
      "Paste addresses and amounts (or pick wallets UniPad made for you), choosing equal, random-range or per-row amounts.",
      "Choose the token and, for a cross-chain send, the destination chain.",
      "Sign; each recipient's transfer can be checked on the chain's explorer.",
    ],
    faq: [
      ["How many wallets can I send to?", "Up to 200 per send."],
      ["Which chains are supported?", "32 chains, including Solana, Arc, Base and BNB Chain. Cross-chain USDC covers 23 of them through Circle's CCTP."],
      ["What does it cost?", "Within one chain: only the network fee. Across chains: Circle's delivery fee plus UniPad's 1%."],
      ["Is it custodial?", "No. " + KEYS],
    ],
    chains: "32 chains including Solana, Arc, Base and BNB Chain",
    price: "Free within a chain; 1% across chains",
    category: "FinanceApplication",
    queries: ["multisender", "crypto bulk sender", "token multisender", "bulk send USDC", "Solana multisender", "airdrop sender", "cross-chain multisender"],
  },
  {
    slug: "token-locker",
    name: "Token and LP locker",
    href: "/tools?tool=locker",
    oneLine: "Lock or vest tokens, or lock liquidity, in a contract with no owner and no fee, with a public proof page.",
    summary:
      "UniPad's locker is an ownerless contract: nobody, including UniPad, can unlock a position early, and it charges no fee. " +
      "Each lock gets a public proof page holders can check, and the LP locker does the same for liquidity positions.",
    steps: [
      "Pick the token or LP position and the amount.",
      "Set the unlock date or vesting schedule and the beneficiary.",
      "Sign, then share the lock's proof page.",
    ],
    faq: [
      ["Can UniPad unlock my tokens?", "No. The locker contract has no owner and no admin function."],
      ["What does it cost?", "Only the network fee."],
      ["Which chains?", "EVM chains. The first user on a chain sets the contract up at the same address as everywhere else."],
      ["How do holders verify a lock?", "Each lock has a public proof page, and any UniPad lock can be looked up on the Lock lookup page."],
    ],
    chains: "EVM chains",
    price: "Free (network fee only)",
    category: "FinanceApplication",
    queries: ["token locker", "liquidity locker", "LP locker", "lock liquidity", "token vesting contract", "vesting tool"],
  },
  {
    slug: "airdrop-tool",
    name: "Airdrop pool",
    href: "/tools?tool=airdrop",
    oneLine: "Let a list of wallets claim your token from a pool, instead of paying gas to send to each one.",
    summary:
      "You upload a list of addresses and amounts; UniPad builds a Merkle tree, publishes the list on chain and funds a claim pool. " +
      "Each wallet claims its own amount. The contract has no owner and no fee.",
    steps: [
      "Paste the list of wallets and amounts.",
      "Fund the pool with the total.",
      "Share the claim page; each wallet claims its own share.",
    ],
    faq: [
      ["Why a claim pool instead of a multisender?", "With a pool, each recipient pays the gas for their own claim, so a large airdrop costs the sender far less."],
      ["What does it cost?", "Only the network fee."],
      ["Which chains?", "EVM chains."],
    ],
    chains: "EVM chains",
    price: "Free (network fee only)",
    category: "FinanceApplication",
    queries: ["airdrop tool", "token airdrop", "merkle airdrop", "claim page", "crypto airdrop maker"],
  },
  {
    slug: "bridge",
    name: "Bridge to and from Arc",
    href: "/bridge",
    oneLine: "Move any chain's token to and from Arc; native USDC goes over Circle's CCTP.",
    summary:
      "UniPad's bridge picks the route for you: native USDC over Circle's CCTP, which burns on the source chain and mints canonical USDC on the destination, " +
      "and every other chain or token (Solana included) through an aggregator route. It is non-custodial and the fee is shown before you sign.",
    steps: [
      "Pick the source chain and token and the destination chain and token.",
      "Review the quote, route and fee.",
      "Sign; the transfer's status is tracked in your history.",
    ],
    faq: [
      ["Is the USDC wrapped?", "No. Over CCTP, Circle burns USDC on one chain and mints native USDC on the other."],
      ["How long does it take?", "Circle's fast transfers arrive in seconds; standard transfers take minutes. The page says which one is selected."],
      ["Does UniPad hold my funds?", "No. The recipient is fixed in the signed transfer."],
    ],
    chains: "Arc plus 21 CCTP chains; other chains through routed bridges",
    price: "Route fees, shown before signing",
    category: "FinanceApplication",
    queries: ["Arc bridge", "bridge to Arc", "USDC bridge", "CCTP bridge", "Solana to Arc"],
  },
  {
    slug: "swap",
    name: "Swap on Arc",
    href: "/swap",
    oneLine: "Trade any token on Arc through the route that pays the most.",
    summary:
      "The swap page quotes a trade across Arc venues (UniPad launches and pools, Uniswap-style pools and aggregators where they can route) and sends it through the best one. " +
      "The fee is shown in the quote before you sign.",
    steps: ["Pick the token you pay with and the token you want.", "Compare the quote and minimum received.", "Sign the swap."],
    faq: [
      ["Which tokens can I swap?", "Any token with a pool on Arc, including UniPad launches and Uni stocks."],
      ["What does it cost?", "Pool fees plus the route fee shown in the quote."],
    ],
    chains: "Arc",
    price: "Route fees, shown before signing",
    category: "FinanceApplication",
    queries: ["Arc swap", "Arc DEX", "swap on Arc", "Arc DEX aggregator"],
  },
  {
    slug: "uni-stocks",
    name: "Uni stocks",
    href: "/stocks",
    oneLine: "Tokenized US stocks on Arc, each backed one-to-one by a Robinhood Stock Token held in a vault.",
    summary:
      "A Uni stock is a token on Arc backed by the matching Robinhood Stock Token, held in a vault on Robinhood Chain; buying and selling settle in USDC on Arc. " +
      "UniPad also lists over 200 tokenized stocks on Robinhood Chain and Solana (Robinhood Stock Tokens, xStocks, Backpack and Ondo), each verified on chain. " +
      "The issuers exclude US persons.",
    steps: ["Pick a stock.", "Buy or sell it with USDC on Arc.", "Hold it in your own wallet."],
    faq: [
      ["What backs a Uni stock?", "One Robinhood Stock Token per Uni stock, held in a vault on Robinhood Chain."],
      ["Can US persons buy?", "No. The stock token issuers exclude US persons."],
      ["Is this the same as owning the share?", "No. A stock token tracks the share; the issuer's terms decide what rights it carries."],
    ],
    chains: "Arc; listing covers Robinhood Chain and Solana",
    price: "Fees shown before signing",
    category: "FinanceApplication",
    queries: ["tokenized stocks", "stock tokens crypto", "Robinhood stock tokens", "xStocks", "buy stocks with USDC"],
  },
  {
    slug: "otc-desk",
    name: "OTC desk",
    href: "/otc",
    oneLine: "Buy and sell blocks of tokens, NFTs, LP positions and vesting allocations peer to peer through an escrow with no admin key.",
    summary:
      "A seller posts a deal; the escrow contract holds the asset and releases it only against payment, with vesting and buying limits enforced on chain. " +
      "Every deal carries a risk report. The fee is 0.5%, fixed in the contract.",
    steps: ["The seller deposits the asset and sets price, vesting and buyer limits.", "Buyers review the deal and its risk report.", "A buyer pays and the escrow settles in the same transaction."],
    faq: [
      ["Can UniPad take the escrowed asset?", "No. The escrow has no admin key."],
      ["What does it cost?", "0.5% of the deal, fixed in the contract."],
    ],
    chains: "Supported EVM chains and Solana, as listed on the page",
    price: "0.5% per deal",
    category: "FinanceApplication",
    queries: ["crypto OTC desk", "OTC escrow", "token OTC", "sell vesting allocation", "OTC crypto trade"],
  },
  {
    slug: "copytrade",
    name: "pump.fun copytrade",
    href: "/copytrade",
    oneLine: "Follow pump.fun wallets and copy their bonding-curve and PumpSwap trades the moment they land.",
    summary:
      "Copytrade watches the wallets you follow and sends the same trade from a copy wallet only your browser holds, with your own size and slippage limits. " +
      "It costs 1% per copied trade; funding and withdrawing are free.",
    steps: ["Unlock your copy wallet with a signature and fund it.", "Follow one or more pump.fun wallets and set size and limits.", "Leave the tab open; trades copy as they land, and you can withdraw any time."],
    faq: [
      ["Does UniPad hold my copy wallet?", "No. " + KEYS],
      ["What does it cost?", "1% per copied trade. Funding and withdrawing are free."],
      ["Does it run when I close the tab?", "No. The copier runs in your browser tab."],
    ],
    chains: "Solana",
    price: "1% per copied trade",
    category: "FinanceApplication",
    queries: ["pump.fun copy trading", "copytrade bot", "Solana copy trading", "copy wallet trades"],
  },
  {
    slug: "launch-simulator",
    name: "Launch simulator",
    href: "/simulate",
    oneLine: "A no-transaction dry run of an Arc launch: see price, market cap, per-wallet supply and fees before you launch.",
    summary:
      "Set the token, taxes and starting market cap, add a bundle, and the simulator shows the resulting price, market cap, per-wallet supply, fees and what a follow-on buy or sell does, modelled on the live pad.",
    steps: ["Enter the launch settings.", "Add a bundle buy if you plan one.", "Read the outcome and adjust before launching for real."],
    faq: [["Does the simulator send transactions?", "No. It is a calculation only."], ["Is it free?", "Yes."]],
    chains: "Arc",
    price: "Free",
    category: "UtilitiesApplication",
    queries: ["token launch simulator", "bonding curve calculator", "market cap calculator"],
  },
];

export const productBySlug = (slug: string) => PRODUCTS.find((p) => p.slug === slug) ?? null;

/** The site's one-paragraph description, shared by JSON-LD and llms.txt. */
export const SITE_SUMMARY =
  "UniPad is an Arc-first token launchpad and toolkit: launch a token on Arc, bundle buys and sells from many wallets, " +
  "multisend, lock and airdrop tokens, bridge to and from Arc, swap, trade tokenized stocks, run OTC deals and copytrade pump.fun wallets. " +
  "It is non-custodial: wallets UniPad's tools create are derived in the visitor's browser.";
