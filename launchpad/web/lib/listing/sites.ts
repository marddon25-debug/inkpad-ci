// "GET LISTED" SITE CATALOG - the pure half (no I/O, no path aliases).
//
// Every listing / token-info site the agent prepares for, with what it ACTUALLY takes, as
// measured on the sites' own pages on 2026-10-30 (the research is in the side-session notes,
// listing-sites-2026-10-30.md). Prices here are the SITE'S price; our margin on a paid add-on is
// added by order.ts and shown separately. When a site changes its terms, change it here: the
// panel, the packages and the tests all read this one table.
//
// method:
//   "auto"     the site lists from on-chain DEX activity by itself; we only check and track it
//   "creator"  the site takes the team's own submission only (official account post, deployer
//              wallet log-in, CAPTCHA, or a ToS ban on bots): we hand over the package + steps
//   "operator" the platform operator may submit for the creator (an add-on the creator paid for)

export type SiteId =
  | "dexscreener" | "dextools" | "geckoterminal" | "coingecko" | "coinmarketcap" | "blockscout"
  | "gmgn" | "birdeye" | "ave" | "defined" | "dexview" | "binancealpha" | "exchangewallets" | "trustwallet" | "uniswaplist"
  | "coinranking" | "livecoinwatch" | "coincarp" | "coinsniper" | "moontok" | "coinvote" | "phantom" | "metamask" | "coinbasewallet" | "okxwallet" | "bitgetwallet" | "binancewallet"
  | "pumpfun" | "fomofamily" | "gatelisting" | "mexclisting" | "debank" | "jupiter" | "solscan" | "panora" | "tonassets" | "avnu";

export type FieldId =
  | "name" | "symbol" | "chain" | "address" | "decimals" | "totalSupply" | "logoUrl" | "bannerUrl" | "description"
  | "website" | "twitter" | "telegram" | "discord" | "contactEmail" | "contactTelegram" | "explorerUrl" | "poolAddress"
  | "contractVerified" | "launchedAt" | "creator" | "pageUrl" | "appText";

export interface SiteDef {
  id: SiteId;
  name: string;
  /** Chain keys as order.ts chainFamilyKey() spells them ("arc", "robinhood", "base", "starknet",
   *  "solana", ...), or "all" for every mainnet. */
  chains: "all" | string[];
  method: "auto" | "creator" | "operator";
  /** The free path's price: 0 = free. */
  priceUsd: number;
  submitUrl: string;
  needs: FieldId[];
  optional?: FieldId[];
  minLiquidityUsd?: number;
  minVolumeUsd?: number;
  minHolders?: number;
  review: string;
  referral: string;
  steps: string[];
}

const BASE: FieldId[] = ["name", "symbol", "chain", "address"];
const EVM_MAJOR = ["ethereum", "bsc", "base", "arbitrum", "op", "polygon", "avalanche"];

export const SITES: SiteDef[] = [
  {
    id: "dexscreener",
    name: "DEX Screener",
    chains: [...EVM_MAJOR, "robinhood", "arc", "monad", "hyperevm", "plasma", "unichain", "mantle", "berachain", "sei", "ink", "worldchain", "xlayer", "flare", "starknet", "solana", "sui", "aptos", "ton"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://marketplace.dexscreener.com/product/token-info",
    needs: [...BASE, "poolAddress"],
    optional: ["logoUrl", "bannerUrl", "description", "website", "twitter", "telegram", "discord"],
    review: "Free listing once a pool has a trade. Enhanced Token Info: $299 (shown down from $499), card or crypto, marketplace form only (no API); most orders in minutes, up to 12 h. Refunded by DEX Screener only for technical faults.",
    referral: "None.",
    steps: [
      "Nothing to submit for the free listing: it appears once the pool trades.",
      "For a logo, banner, description and links on DEX Screener: buy Enhanced Token Info (add-on) with the package below.",
    ],
  },
  {
    id: "dextools",
    name: "DEXTools",
    chains: [...EVM_MAJOR, "robinhood", "arc", "monad", "starknet", "solana", "sui", "aptos", "ton"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://www.dextools.io/marketplace/create-socials",
    needs: [...BASE, "poolAddress"],
    optional: ["logoUrl", "bannerUrl", "description", "website", "twitter", "telegram", "contactTelegram", "contactEmail", "totalSupply"],
    review: "Free listing from on-chain activity. Token-info update: $195 the first time ($95 if upgraded during the bonding curve), later minor changes free. Wallet-gated: the paying wallet becomes the token's editor.",
    referral: "None found.",
    steps: [
      "Nothing to submit for the free listing: it appears once the pool trades.",
      "For logo, banner and links: open dextools.io/marketplace/create-socials with YOUR creator wallet connected (that wallet becomes the token's editor, so we do not buy this for you).",
      "Logo 1:1 200x200 px max 200 KB; banner 3:1 600x200 px max 2 MB; website https; Telegram as telegram.me/...; X as x.com/...",
    ],
  },
  {
    id: "geckoterminal",
    name: "GeckoTerminal",
    chains: [...EVM_MAJOR, "robinhood", "arc", "monad", "hyperevm", "plasma", "unichain", "mantle", "berachain", "sei", "ink", "worldchain", "xlayer", "flare", "starknet", "solana", "sui", "aptos", "ton"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://support.coingecko.com/hc/en-us/articles/45530595319449-What-is-GeckoTerminal-Fast-Pass",
    needs: [...BASE, "poolAddress"],
    optional: ["logoUrl", "description", "website", "twitter", "telegram"],
    review: "Free listing from on-chain activity. Token-info updates: the live page offers only Fast Pass ($199 + tax, crypto, within 24 h, not refundable, includes a free CoinGecko listing evaluation). Needs a verified contract, info visible on the official site, and an email code.",
    referral: "None.",
    steps: [
      "Nothing to submit for the free listing: pools are indexed automatically.",
      "For logo, description and links: GeckoTerminal Fast Pass (add-on). Once the token is on CoinGecko, GeckoTerminal takes its info from there.",
    ],
  },
  {
    id: "coingecko",
    name: "CoinGecko",
    chains: [...EVM_MAJOR, "robinhood", "arc", "monad", "starknet", "solana", "sui", "aptos", "ton"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://partner.coingecko.com/request-form/new",
    needs: [...BASE, "decimals", "logoUrl", "description", "website", "twitter", "explorerUrl", "contactEmail"],
    optional: ["telegram", "discord", "totalSupply"],
    review: "Regular Pass: free, up to 5 days. Fast Pass: $1,000 per listing, 24 h, not refundable. Must trade on an exchange CoinGecko tracks; a working block explorer; a real website (no Wix-type builders) showing purpose, team and socials; circulating supply stated.",
    referral: "None. CoinGecko warns projects not to accept offers to expedite or guarantee a listing.",
    steps: [
      "Submit the form at partner.coingecko.com yourself (the submitter warrants they are authorised by the project).",
      "Post the Public Verification Post from the project's official X account linked from the website, then reply to it with the Request ID.",
      "Paste the fields from this package. Do not resubmit while a request is open.",
    ],
  },
  {
    id: "coinmarketcap",
    name: "CoinMarketCap",
    chains: [...EVM_MAJOR, "robinhood", "arc", "monad", "starknet", "solana", "sui", "aptos", "ton"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://support.coinmarketcap.com/hc/en-us/requests/new?ticket_form_id=360000493112",
    needs: [...BASE, "decimals", "logoUrl", "description", "website", "twitter", "explorerUrl", "contactEmail", "launchedAt"],
    optional: ["telegram", "discord", "totalSupply"],
    review: "Free, variable: days to months, not guaranteed. CMC Priority: $5,000, invoiced after a feasibility check. DexScan already shows the token as an unverified page.",
    referral: "None.",
    steps: [
      "Open the 'Add cryptoasset' request yourself: CMC wants a project representative it can talk to.",
      "Make sure the contract address is visible on the website and the official socials before you submit.",
      "Submit once. Spamming the form (or having others do it) gets a project blacklisted.",
    ],
  },
  {
    id: "blockscout",
    name: "Explorer token info (Blockscout)",
    chains: ["arc", "robinhood", "ethereum", "base", "op"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://explorer.arc.io",
    needs: [...BASE, "logoUrl", "description", "contactEmail", "contractVerified"],
    optional: ["website", "twitter", "telegram", "discord"],
    review: "Free: queued, no timeline. Expedited: 99 USDC/USDT, a decision in 1-7 business days (not approval), not refundable. Needs verified source code and a 48x48 SVG or PNG icon.",
    referral: "None.",
    steps: [
      "Log in on the network's explorer with the deployer wallet (the creator wallet) and open 'Add Token Info' on the token page.",
      "Paste the fields from this package. One submission per contract: they are final.",
      "No deployer log-in? Email submissions@blockscout.com with a message signed by the deployer wallet.",
    ],
  },
  {
    id: "gmgn",
    name: "GMGN",
    chains: ["solana", "bsc", "base", "ethereum", "robinhood", "arc", "monad", "sui", "ton"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://gmgn.ai",
    needs: [...BASE],
    optional: ["logoUrl", "website", "twitter", "telegram"],
    review: "Indexes on-chain; social links can be updated from the token page in GMGN's app, and it also reads DEX Screener's token info.",
    referral: "Trading-fee rebates only (not listings).",
    steps: ["Nothing to submit. On the token page in GMGN, use 'update social media information' with the links below if they do not show."],
  },
  {
    id: "birdeye",
    name: "Birdeye",
    chains: ["solana", "ethereum", "bsc", "base", "arbitrum", "op", "polygon", "avalanche", "sui", "aptos", "monad"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://birdeye.so",
    needs: [...BASE],
    optional: ["logoUrl", "website", "twitter", "telegram"],
    review: "Indexes on-chain and takes token info from CoinGecko / CoinMarketCap. Its own paid info update page did not load (unverified).",
    referral: "Unverified.",
    steps: ["Nothing to submit: Birdeye follows CoinGecko / CoinMarketCap once those list the token."],
  },
  {
    id: "ave",
    name: "Ave.ai",
    chains: "all",
    method: "creator",
    priceUsd: 0,
    submitUrl: "mailto:business@ave.ai",
    needs: [...BASE, "logoUrl", "website", "twitter"],
    optional: ["telegram", "description"],
    review: "Lists on-chain; logo / verified info through Ave's business team (Telegram or business@ave.ai). Price not published (third parties quote 300-350 USDT, unverified).",
    referral: "Ave's business-agent program pays 20 USDT per successful listing (minimum 4 to qualify, 10 a month to stay active). UniPad does not use it yet; if it does, it will say so on the order.",
    steps: ["Email business@ave.ai with the package below if you want Ave's verified info. Ave quotes its own price."],
  },
  {
    id: "defined",
    name: "Defined.fi",
    chains: [...EVM_MAJOR, "robinhood", "arc", "monad", "starknet", "solana", "sui", "aptos"],
    method: "operator",
    priceUsd: 0,
    submitUrl: "https://www.defined.fi",
    needs: [...BASE, "logoUrl", "description"],
    optional: ["website", "twitter", "telegram", "discord"],
    review: "Free: anyone may propose token info with 'Edit token info'; an admin reviews it, usually within 24 h.",
    referral: "Trading-fee referrals only (30% of fees); nothing on listings.",
    steps: ["UniPad proposes the info below with Defined.fi's 'Edit token info' after you confirm. No action needed from you."],
  },
  {
    id: "dexview",
    name: "DexView",
    chains: [...EVM_MAJOR, "robinhood", "arc", "solana", "sui", "ton"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://www.dexview.com/update-token-info",
    needs: [...BASE, "logoUrl", "description", "website"],
    optional: ["twitter", "telegram", "discord"],
    review: "Manual listing free, at least 3 days; an 'Instant' paid option exists (price not published).",
    referral: "None found.",
    steps: ["Connect the creator wallet at dexview.com/update-token-info, sign the message, give the launch transaction hash, and paste the fields below."],
  },
  {
    id: "binancealpha",
    name: "Binance Alpha",
    chains: ["bsc", "solana", "base", "ethereum"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://www.binance.com/en/support/announcement/d378c2176ac841bb8eae68f63d4c4845",
    needs: [...BASE, "logoUrl", "description", "website", "twitter", "explorerUrl", "contactEmail", "contactTelegram"],
    optional: ["telegram", "totalSupply"],
    review: "Official application form, no fee. Binance reviews fundamentals, tokenomics, risk and team; for a trading token also volume, depth and market cap. No timeline. Selection is Binance's alone.",
    referral: "None. Binance warns that third parties promising a listing are a common scam.",
    steps: [
      "Binance requires the founder or a key team member to fill the form: we prepare the answers, you submit.",
      "Open the 'Binance Alpha Application Form' linked from Binance's announcement and paste the fields below.",
    ],
  },
  {
    id: "exchangewallets",
    name: "Bybit Alpha",
    chains: "all",
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://www.okx.com/web3",
    needs: [...BASE],
    review: "Curated by Bybit; no public application. Token info follows CoinGecko / CoinMarketCap.",
    referral: "Trading-fee referrals only (not listings).",
    steps: ["Nothing to submit. Getting the CoinGecko listing right is what feeds their logos and info. We never pay anyone who claims to sell a slot on these."],
  },
  {
    id: "trustwallet",
    name: "Trust Wallet",
    chains: ["bsc", "ethereum", "base", "arbitrum", "op", "polygon", "avalanche", "solana", "ton"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://developer.trustwallet.com/developer/listing-new-assets/requirements",
    needs: [...BASE, "logoUrl", "website", "description", "explorerUrl"],
    minHolders: 10_000,
    review: "GitHub PR through Trust Wallet's assets app; every PR costs 500 TWT or 2.5 BNB, not refundable, no guarantee. Needs 10,000 holders and 15,000 transactions (airdrops excluded); logo 256x256 logo.png. New tokens are not accepted.",
    referral: "None.",
    steps: ["Only once the token meets the holder and transaction minimums: submit through Trust Wallet's assets app with the logo and fields below, and pay its PR fee from your wallet."],
  },
  {
    id: "uniswaplist",
    name: "Uniswap default token list",
    chains: ["ethereum", "base", "arbitrum", "op", "polygon", "avalanche", "bsc", "unichain"],
    method: "operator",
    priceUsd: 0,
    submitUrl: "https://github.com/Uniswap/default-token-list/issues",
    needs: [...BASE, "decimals", "logoUrl", "website"],
    review: "Free GitHub issue; no guarantee of addition. Uniswap's logos come from CoinGecko.",
    referral: "None.",
    steps: ["UniPad opens the GitHub issue with the fields below after you confirm."],
  },
  {
    id: "coinranking",
    name: "Coinranking",
    chains: "all",
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://coinranking.com/coin-listing",
    needs: [...BASE, "logoUrl", "website", "description", "explorerUrl", "contactEmail"],
    optional: ["twitter", "telegram", "totalSupply"],
    review: "Free; needs trading on an exchange Coinranking tracks and a working block explorer; 1-3 working days.",
    referral: "None (it sells ads separately).",
    steps: ["Submit the free form at coinranking.com/coin-listing with the fields below."],
  },
  {
    id: "livecoinwatch",
    name: "LiveCoinWatch",
    chains: "all",
    method: "operator",
    priceUsd: 0,
    submitUrl: "https://www.livecoinwatch.com/requests/coin",
    needs: [...BASE, "logoUrl", "website", "explorerUrl"],
    optional: ["twitter", "telegram", "description"],
    review: "Free request form (team or holders may request); ranked once it trades on 2 exchanges and 3 markets.",
    referral: "None.",
    steps: ["UniPad files the free request with the fields below after you confirm."],
  },
  {
    id: "coincarp",
    name: "CoinCarp",
    chains: "all",
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://www.coincarp.com/submit/",
    needs: [...BASE, "logoUrl", "website", "description", "explorerUrl", "totalSupply", "contactEmail"],
    review: "Free form behind a CAPTCHA (so you click submit); may decline without a reply. Logo 200x200, at most 2 MB.",
    referral: "None.",
    steps: ["Open coincarp.com/submit, paste the fields below, solve the CAPTCHA and submit."],
  },
  {
    id: "coinsniper",
    name: "CoinSniper",
    chains: ["robinhood", "solana", "sui", "bsc", "base", "ethereum"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://coinsniper.net",
    needs: [...BASE, "logoUrl", "website", "twitter", "telegram", "description"],
    review: "New-coin listing site; paid promoted spots and banners are labelled ads (coinsniper.net/ads, crypto).",
    referral: "None found.",
    steps: ["Submit the coin on CoinSniper with the fields below. Paid promoted spots are optional add-ons."],
  },
  {
    id: "moontok",
    name: "Moontok",
    chains: "all",
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://moontok.io/en/advertise",
    needs: [...BASE, "logoUrl", "website", "twitter", "description"],
    review: "New-coin listing site; Moon Profile and MoonPower placements are paid (wallet checkout). Chain support is not published.",
    referral: "None found.",
    steps: ["List the coin on Moontok with the fields below. Paid placements are optional add-ons."],
  },
  {
    id: "coinvote",
    name: "Coinvote",
    chains: "all",
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://coinvote.cc",
    needs: [...BASE, "logoUrl", "website", "twitter", "description"],
    review: "Free listing on all chains. Its paid promoted listings are labelled ads.",
    referral: "None found.",
    steps: ["Add the coin on Coinvote with the fields below (free)."],
  },
  {
    id: "phantom",
    name: "Phantom",
    chains: ["solana", "ethereum", "base", "polygon", "sui"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://docs.phantom.com/best-practices/tokens/token-verification",
    needs: [...BASE],
    review: "No form: shows CoinGecko / Jupiter-verified info.",
    referral: "None.",
    steps: ["Follows CoinGecko and Jupiter."],
  },
  {
    id: "metamask",
    name: "MetaMask",
    chains: [...EVM_MAJOR, "unichain", "monad"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://github.com/MetaMask/contract-metadata",
    needs: [...BASE],
    review: "Its list is frozen: auto-detects tokens found on 2+ public token lists (CoinGecko, Uniswap, …).",
    referral: "None.",
    steps: ["Follows the public token lists."],
  },
  {
    id: "coinbasewallet",
    name: "Coinbase Wallet / Base app",
    chains: ["base", "ethereum", "arbitrum", "op", "polygon", "avalanche", "bsc", "solana"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://wallet.coinbase.com",
    needs: [...BASE, "logoUrl", "website", "description"],
    review: "Self-serve 'update' link on the token page (free, ~24-48 h, unverified); otherwise follows CoinGecko / CoinMarketCap.",
    referral: "None.",
    steps: ["Open the token on wallet.coinbase.com, use its update link, paste the fields."],
  },
  {
    id: "okxwallet",
    name: "OKX Wallet",
    chains: "all",
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://web3.okx.com",
    needs: [...BASE],
    optional: ["logoUrl", "website", "twitter", "telegram"],
    review: "Indexes on-chain automatically. An in-app 'Update info' on the token page (connect the creator wallet) is reported, not documented.",
    referral: "Trading only.",
    steps: ["Nothing to submit. If OKX shows no logo, open the token in OKX Wallet, connect the creator wallet and use 'Update info' with the fields below."],
  },
  {
    id: "bitgetwallet",
    name: "Bitget Wallet",
    chains: [...EVM_MAJOR, "solana", "ton", "sui", "aptos"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://web3.bitget.com/en/business/service/token-manage",
    needs: [...BASE, "logoUrl", "totalSupply", "launchedAt", "website", "twitter", "contactEmail", "description"],
    optional: ["telegram", "discord"],
    review: "Self-serve 'Submit Token' with the creator wallet connected; fee and review time not published.",
    referral: "Trading only.",
    steps: ["Open Bitget Wallet's token management page, connect your creator wallet, choose 'Submit Token' and paste the fields below."],
  },
  {
    id: "binancewallet",
    name: "Binance Wallet",
    chains: ["bsc", "solana", "base", "ethereum"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://www.binance.com/en/web3wallet",
    needs: [...BASE],
    review: "Indexes on-chain; project info reportedly comes from RootData (claim the project there). Alpha is a separate application.",
    referral: "Trading only.",
    steps: ["Nothing to submit."],
  },
  {
    id: "pumpfun",
    name: "pump.fun",
    chains: ["solana"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://pump.fun",
    needs: [...BASE],
    review: "Only lists coins created on pump.fun; their info is locked at creation (pump.fun's help center). No verification or paid listing.",
    referral: "None for listings.",
    steps: ["Nothing to submit: pump.fun lists its own launches only. It points creators to DEX Screener and CoinGecko for socials."],
  },
  {
    id: "fomofamily",
    name: "fomo.family",
    chains: ["solana", "base", "bsc", "monad"],
    method: "auto",
    priceUsd: 0,
    submitUrl: "https://fomo.family",
    needs: [...BASE],
    review: "Shows traded tokens automatically; its verified badge and featured lists are curated (no public application).",
    referral: "None for listings.",
    steps: ["Nothing to submit. Featured lists follow 24-hour volume."],
  },
  {
    id: "gatelisting",
    name: "Gate (exchange + Alpha)",
    chains: "all",
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://www.gate.com/listing",
    needs: [...BASE, "logoUrl", "website", "twitter", "description", "contactEmail", "contactTelegram"],
    optional: ["telegram", "totalSupply"],
    review: "Official listing application; Gate's BD team contacts the project. No fee stated; Gate warns about fake BD emails asking for payment.",
    referral: "None.",
    steps: ["Submit Gate's listing application with the answers below (the team must submit). Ignore anyone asking for a listing fee by email."],
  },
  {
    id: "mexclisting",
    name: "MEXC (exchange + DEX+)",
    chains: "all",
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://www.mexc.co/token-listing-apply",
    needs: [...BASE, "logoUrl", "website", "twitter", "description", "contactEmail", "contactTelegram"],
    review: "Official listing application, then MEXC's BD team. Verify any contact at mexc.com/official-verify.",
    referral: "None.",
    steps: ["Submit MEXC's listing application with the answers below (the team must submit)."],
  },
  {
    id: "debank",
    name: "DeBank / Rabby",
    chains: [...EVM_MAJOR, "monad", "unichain"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://debank.com",
    needs: [...BASE, "logoUrl", "website"],
    review: "Token info (logo, symbol) is updated through DeBank's public proposals, voted by the community; details not documented.",
    referral: "None.",
    steps: ["Open the token on DeBank and propose a token info update with the logo and link below."],
  },
  {
    id: "jupiter",
    name: "Jupiter (VRFD)",
    chains: ["solana"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://verified.jup.ag/tokens/submit",
    needs: [...BASE, "logoUrl", "twitter", "website"],
    optional: ["description", "telegram"],
    review: "Standard: free, no timeline (community review). Express: 1,000 JUP burned, first review in 24-48 h. Holistic: organic score, holders, unique ticker, a dedicated project X account.",
    referral: "None.",
    steps: ["Submit at verified.jup.ag with the project's own X account."],
  },
  {
    id: "solscan",
    name: "Solscan",
    chains: ["solana"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://solscan.io/token-update",
    needs: [...BASE, "logoUrl", "website", "twitter", "description", "contactEmail"],
    review: "Free, capacity-based. Email must be on the project's domain (or listed on its site). One request per contract; submissions are final.",
    referral: "None.",
    steps: ["Submit the form at solscan.io/token-update from the project's email."],
  },
  {
    id: "panora",
    name: "Panora token list (Aptos Explorer)",
    chains: ["aptos"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://github.com/PanoraExchange/Aptos-Tokens",
    needs: [...BASE, "decimals", "logoUrl"],
    optional: ["website"],
    review: "GitHub pull request + an attestation post from the official X account tagging @PanoraExchange. No published timeline.",
    referral: "None.",
    steps: ["Fork PanoraExchange/Aptos-Tokens, add the logo and the token entry, open the PR, then post the attestation from the official X account."],
  },
  {
    id: "tonassets",
    name: "Tonkeeper ton-assets (Tonviewer)",
    chains: ["ton"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://github.com/tonkeeper/ton-assets",
    needs: [...BASE, "logoUrl", "website"],
    optional: ["description", "twitter", "telegram"],
    review: "Free GitHub pull request (a YAML file in jettons/), reviewed in order; may be refused without a reason.",
    referral: "None.",
    steps: ["Open a PR adding jettons/<symbol>.yaml with the fields below. The image must be a direct .png/.jpg link."],
  },
  {
    id: "avnu",
    name: "AVNU token list",
    chains: ["starknet"],
    method: "creator",
    priceUsd: 0,
    submitUrl: "https://community.avnu.fi",
    needs: [...BASE, "decimals", "logoUrl", "website", "twitter"],
    minLiquidityUsd: 20_000,
    minVolumeUsd: 2_000,
    review: "Community path: at least $20K TVL and $2K daily volume, 3 of 7 working-group approvals, typically 24-48 h.",
    referral: "None.",
    steps: ["Post the request on community.avnu.fi with the package below once the pool meets the minimums."],
  },
];

export function siteById(id: SiteId): SiteDef {
  const s = SITES.find((x) => x.id === id);
  if (!s) throw new Error(`unknown site ${id}`);
  return s;
}

/** Paid add-ons: the site's own price; order.ts adds our margin and shows it separately. The
 *  operator buys each one by hand, only for an order that paid for it. */
export interface AddonDef {
  id: string;
  site: SiteId;
  label: string;
  costUsd: number;
  note: string;
  /** "info" = token info on a site; "promo" = paid placement (always labelled as an ad there). */
  kind: "info" | "promo";
  /** Tiers of one product share a group: an order takes at most one per group. */
  group?: string;
}
export const ADDONS: AddonDef[] = [
  { id: "dexscreener-eti", site: "dexscreener", label: "DEX Screener Enhanced Token Info", kind: "info", costUsd: 299, note: "Logo, banner, description and links on DEX Screener. Not refunded by DEX Screener if rejected." },
  { id: "geckoterminal-fastpass", site: "geckoterminal", label: "GeckoTerminal Fast Pass", kind: "info", costUsd: 199, note: "Token info on GeckoTerminal within 24 h, with a free CoinGecko listing evaluation. Uses your project email (you forward its one-time code). Not refundable by CoinGecko." },
  // Promotion: clearly labelled paid placement only. NOT sold, on purpose: vote "boosts"
  // (CoinSniper, Coinvote, FreshCoins) and guaranteed Telegram "trending" slots, which buy a
  // ranking presented as organic. Prices measured 2026-10-30.
  { id: "ds-boost-10", site: "dexscreener", kind: "promo", group: "ds-boost", label: "DEX Screener Boost 10x", costUsd: 99, note: "12 h. Raises the trending score; the boost count shows next to the token. Not refundable by DEX Screener." },
  { id: "ds-boost-30", site: "dexscreener", kind: "promo", group: "ds-boost", label: "DEX Screener Boost 30x", costUsd: 249, note: "12 h. Shown as boosted; no trending guarantee." },
  { id: "ds-boost-50", site: "dexscreener", kind: "promo", group: "ds-boost", label: "DEX Screener Boost 50x", costUsd: 399, note: "12 h. Shown as boosted; no trending guarantee." },
  { id: "ds-boost-100", site: "dexscreener", kind: "promo", group: "ds-boost", label: "DEX Screener Boost 100x", costUsd: 899, note: "24 h. Shown as boosted; no trending guarantee." },
  { id: "ds-boost-500", site: "dexscreener", kind: "promo", group: "ds-boost", label: "DEX Screener Boost 500x", costUsd: 3999, note: "24 h. 500+ active boosts unlock the Golden Ticker." },
  { id: "coinsniper-highlight-1d", site: "coinsniper", kind: "promo", label: "CoinSniper Highlighted, 1 day", costUsd: 20, note: "Highlighted row, labelled as promoted." },
  { id: "coinsniper-promoted-1d", site: "coinsniper", kind: "promo", label: "CoinSniper Promoted Coin, 1 day", costUsd: 100, note: "Promoted section, labelled as an ad." },
  { id: "moontok-profile", site: "moontok", kind: "promo", label: "Moontok Moon Profile", costUsd: 188, note: "Your profile on Moontok (per update)." },
  { id: "moontok-power-12h", site: "moontok", kind: "promo", group: "moontok-power", label: "Moontok MoonPower 12 h", costUsd: 64, note: "Paid boost into Moontok's trending; shown as boosted. Price at Moontok's current 50% sale." },
  { id: "moontok-power-24h", site: "moontok", kind: "promo", group: "moontok-power", label: "Moontok MoonPower 24 h", costUsd: 444, note: "Paid boost into Moontok's trending; shown as boosted. Price at Moontok's current 50% sale." },
  { id: "blockscout-expedited", site: "blockscout", label: "Explorer expedited review", kind: "info", costUsd: 99, note: "A decision in 1-7 business days (not approval). Not refundable by Blockscout." },
];

/** Each tracked site's own id for a chain (order.ts chainFamilyKey spelling in, site id out). */
const IDS: Partial<Record<SiteId, Record<string, string>>> = {
  dexscreener: { ethereum: "ethereum", bsc: "bsc", base: "base", arbitrum: "arbitrum", op: "optimism", polygon: "polygon", avalanche: "avalanche", robinhood: "robinhood", arc: "arc", monad: "monad", hyperevm: "hyperevm", plasma: "plasma", unichain: "unichain", mantle: "mantle", berachain: "berachain", sei: "seiv2", ink: "ink", worldchain: "worldchain", xlayer: "xlayer", flare: "flare", starknet: "starknet", solana: "solana", sui: "sui", aptos: "aptos", ton: "ton" },
  geckoterminal: { ethereum: "eth", bsc: "bsc", base: "base", arbitrum: "arbitrum", op: "optimism", polygon: "polygon_pos", avalanche: "avax", robinhood: "robinhood", monad: "monad", hyperevm: "hyperevm", plasma: "plasma", unichain: "unichain", mantle: "mantle", berachain: "berachain", sei: "sei-evm", ink: "ink", worldchain: "world-chain", xlayer: "x-layer", flare: "flare", starknet: "starknet-alpha", solana: "solana", sui: "sui-network", aptos: "aptos", ton: "ton", arc: "arc" },
  coingecko: { ethereum: "ethereum", bsc: "binance-smart-chain", base: "base", arbitrum: "arbitrum-one", op: "optimistic-ethereum", polygon: "polygon-pos", avalanche: "avalanche", robinhood: "robinhood", arc: "arc", starknet: "starknet", solana: "solana", sui: "sui", aptos: "aptos", ton: "the-open-network" },
};
export function chainIdOn(site: SiteId, chain: string): string | null {
  return IDS[site]?.[chain] ?? null;
}
