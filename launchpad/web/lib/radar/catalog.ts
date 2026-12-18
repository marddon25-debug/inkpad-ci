// Chain Radar catalog: chains that are still BEFORE mainnet, where UniPad wants to be live on day one.
// Facts are dated and come from the 2026-11-10 verification report and the 2026-11-11 launch timeline (both in
// pushapp/reports) and our own probes; live
// numbers (heads, balances, feeds) are read by lib/server/radar.ts. Chains already on mainnet do not belong here.
// Contact details (X account, docs, feed) live in ./social.json and were each seen on an official property.
import social from "./social.json";

/** The testnet deployer (public address; pad admin on every testnet). */
export const RADAR_DEPLOYER = "0xC80f546912cB17f3C3bCDB4DA0dc6358e498FC72";
/** Same deployer nonces on every chain of the testnet waves, so the pad has one address everywhere. */
const PAD = "0x395f2bCc0eCE2fe81c496E5305cf75daf218e402";

/** live = pad deployed and traded on the testnet · ready = fork-rehearsed, waits on gas · queued = deployable,
 *  not rehearsed yet · blocked = needs engineering first · apply = access is by request · watch = nothing to deploy on yet */
export type RadarStage = "live" | "ready" | "queued" | "blocked" | "apply" | "watch";
export const STAGE_ORDER: RadarStage[] = ["live", "ready", "queued", "blocked", "apply", "watch"];
export const STAGE_TEXT: Record<RadarStage, { label: string; hint: string }> = {
  live: { label: "Live", hint: "UniPad is deployed and has traded on this testnet" },
  ready: { label: "Ready", hint: "Passed the full fork rehearsal. Waits on test gas" },
  queued: { label: "Queued", hint: "Open testnet. Not rehearsed yet" },
  blocked: { label: "Blocked", hint: "Needs engineering before it can deploy" },
  apply: { label: "Apply", hint: "Access is by request" },
  watch: { label: "Watch", hint: "Nothing to deploy on yet" },
};

export interface RadarSocial {
  x?: string | null; verified?: boolean; website?: string | null; docs?: string | null; discord?: string | null; telegram?: string | null;
  github?: string | null; githubReleases?: string | null; blog?: string | null; feed?: string | null; backers?: string | null; note?: string | null;
}
export interface RadarChain {
  key: string; name: string; rank: number; stage: RadarStage;
  /** One line: what the chain is. */
  what: string;
  /** Mainnet timing, with how firm it is. */
  when: string;
  /** Where test gas comes from. */
  gas: string;
  /** The next step, and who takes it. */
  next: string; owner?: boolean;
  /** UniPad chain key (lib/chains.ts) once the pad is live there. */
  appKey?: string;
  /** Pad address to check for bytecode on the testnet. */
  pad?: string;
  color: string;
  testnet?: { chainId: number; rpc: string; native: string; explorer?: string; faucet?: string; label: string };
  mainnet?: { chainId?: number; rpc?: string };
  social: RadarSocial;
}

type Entry = Omit<RadarChain, "social" | "rank">;
const S = social as unknown as Record<string, RadarSocial>;

const ENTRIES: Entry[] = [
  {
    key: "bnb-new-l1", name: "BNB New L1", stage: "live", color: "#F0B90B", appKey: "bnbl1-devnet", pad: PAD,
    what: "BNB Chain's new high-speed L1 for trading. 200 ms blocks, BNB as gas, no new token.",
    when: "Public testnet by end of 2026, mainnet early 2027 (BNB Chain's roadmap, via press). No firm dates.",
    gas: "No faucet. tBNB from BNB Chain's Telegram bot, bridged from BSC Testnet (fund-bnbl1.zsh).",
    next: "Live since 2026-11-11. The devnet resets without notice: redeploy after each reset.",
    testnet: { chainId: 1105, rpc: "https://newl1-devnet-rpc.bnbchain.org/", native: "BNB", explorer: "https://3c88a668d99f13eb2b89.com", label: "Devnet" },
  },
  {
    key: "giwa", name: "GIWA", stage: "live", color: "#0A3CFF", appKey: "giwa-testnet", pad: PAD,
    what: "Upbit's OP Stack L2. Korea's largest exchange as the funnel.",
    when: "No date. The team denied a live mainnet on 2026-09-27; chain id 9134 is reserved with no RPC. Our read: not before Q1 2027.",
    gas: "ETH bridged from Sepolia through the OptimismPortal.",
    next: "Live since 2026-11-07. Hold, and watch chain 9134 for its first RPC.",
    testnet: { chainId: 91342, rpc: "https://sepolia-rpc.giwa.io", native: "ETH", explorer: "https://sepolia-explorer.giwa.io", faucet: "https://faucet.giwa.io", label: "Sepolia" },
    mainnet: { chainId: 9134 },
  },
  {
    key: "litvm", name: "LitVM", stage: "live", color: "#345D9D", appKey: "litvm-testnet", pad: PAD,
    what: "Litecoin's EVM L2 (Arbitrum Orbit), zkLTC as gas.",
    when: "Q4 2026 per press only. The team has never committed a date and moved the testnet to Zeeve on 2026-11-11: unlikely this year. Mainnet id will differ from 4441.",
    gas: "LiteForge faucet (Zeeve).",
    next: "Live since 2026-11-08. Endpoints moved from Caldera to Zeeve on 2026-11-11; the pad and its state carried over.",
    testnet: { chainId: 4441, rpc: "https://rpc.testnet.liteforge.zeeve.net/", native: "zkLTC", explorer: "https://explorer.testnet.liteforge.zeeve.net", faucet: "https://faucet.testnet.liteforge.zeeve.net/", label: "LiteForge" },
  },
  {
    key: "nvnm", name: "NVNM Chain", stage: "live", color: "#7C5CFF", appKey: "nvnm-testnet", pad: PAD,
    what: "Inveniam's L1 that anchors proofs of AI-agent activity. Gas is a dollar stable, not a volatile coin.",
    when: "No date for the new stack. The first-generation mainnet (chain 1611, Cosmos-EVM) has run since 2026-05-08; the team now points builders at NVNM NEXT (chain 787223, reth-based, no native coin). The NVNM token is due in Q4 2026 (team).",
    gas: "Open faucets, no login: 10 mUSD a day on 787111, 100 nUSD per request on NEXT.",
    next: "Live on 787111 since 2026-11-11 (same stack as mainnet 1611). NEXT has no native coin, so it needs the stable-base variant of the pad: next engineering item.",
    testnet: { chainId: 787111, rpc: "https://evm.testnet.nvnmchain.io", native: "mUSD", explorer: "https://explorer.evm.testnet.nvnmchain.io", faucet: "https://faucet.testnet.nvnmchain.io", label: "Testnet" },
    mainnet: { chainId: 1611, rpc: "https://evm.nvnmchain.io" },
  },
  {
    key: "rome", name: "Rome Ostia", stage: "live", color: "#E0533D", appKey: "ostia-devnet", pad: PAD,
    what: "Rome Protocol's zk-EVM for Canton, the institutional network.",
    when: "Devnet only. No date. Rome's main EVM (Rubicon, chain 7531) is already live per press; Ostia is the Canton side.",
    gas: "Open faucet: 1 tROME per address per day, no login.",
    next: "Live since 2026-11-11. A devnet: redeploy after a reset. Watch for the public testnet (Martius) to open to deploys.",
    testnet: { chainId: 770101, rpc: "https://ostia.devnet.romeprotocol.xyz/rpc", native: "tROME", explorer: "https://ostia.devnet.romeprotocol.xyz", faucet: "https://ostia.devnet.romeprotocol.xyz/faucet", label: "DevNet" },
  },
  {
    key: "genlayer", name: "GenLayer", stage: "ready", color: "#3B82F6", owner: true,
    what: "AI-native chain: validators run LLMs to settle subjective contracts. EVM settlement layer on Arbitrum Nitro.",
    when: "December 2026 per press ('next month', said 2026-11-02). An October target was missed, so January is plausible. Mainnet 42424242 is already producing blocks, quietly, like Arc did.",
    gas: "Faucet: GitHub sign-in, a human check, and a wallet holding 0.01 ETH on Ethereum. 100 GEN a week.",
    next: "You claim GEN and send 1 GEN to the deployer; the deploy is one command. Then ask the team for mainnet GEN.",
    testnet: { chainId: 4221, rpc: "https://rpc.testnet-chain.genlayer.com", native: "GEN", explorer: "https://explorer.testnet-chain.genlayer.com", faucet: "https://testnet-faucet.genlayer.foundation", label: "Bradbury" },
    mainnet: { chainId: 42424242, rpc: "https://rpc.chain.genlayer.com" },
  },
  {
    key: "telcoin", name: "Telcoin Network", stage: "ready", color: "#14C8FF", owner: true,
    what: "EVM L1 secured by mobile network operators. Ships with its own Uniswap v2 and v3.",
    when: "Code freeze 2026-11-16, genesis 2026-12-02, public launch mid-December (team post, via press). Their roadmap page shows no date: tight.",
    gas: "Faucet: connected wallet and a human check.",
    next: "You claim TEL and send 100 TEL to the deployer; the deploy is one command.",
    testnet: { chainId: 2017, rpc: "https://rpc.telcoin.network", native: "TEL", explorer: "https://telscan.io", faucet: "https://telcoin.network/faucet", label: "Adiri" },
  },
  {
    key: "maroo", name: "Maroo", stage: "ready", color: "#F59E0B", owner: true,
    what: "Korean won stablecoin chain (Cosmos-EVM), tOKRW as gas.",
    when: "Within the year, per Korean press from May. Nothing newer: read it as 2027.",
    gas: "Faucet: connected wallet and a human check. 5,000 tOKRW per request (a full deploy costs about 96).",
    next: "Skipped by you on 2026-11-10. Rehearsal passed: claim tOKRW and it deploys.",
    testnet: { chainId: 450815, rpc: "https://rpc-testnet.maroo.io", native: "tOKRW", explorer: "https://explorer-testnet.maroo.io", faucet: "https://faucet.maroo.io", label: "Testnet" },
  },
  {
    key: "alpen", name: "Alpen", stage: "ready", color: "#F7931A", owner: true,
    what: "Bitcoin zk rollup with an EVM, signet BTC as gas.",
    when: "'Later this year' per September press; Testnet III is the last stage. Q1 2027 is more likely.",
    gas: "Request form, or a 2 sBTC bridge deposit from Bitcoin signet.",
    next: "Skipped by you on 2026-11-10. Rehearsal passed: gas is the only step left.",
    testnet: { chainId: 20310, rpc: "https://alpen.testnet.alpen.org", native: "sBTC", explorer: "https://explorer.testnet.alpen.org", faucet: "https://tally.so/r/aQKLZZ", label: "Testnet III" },
  },
  {
    key: "zenith", name: "Zenith", stage: "ready", color: "#22C55E", owner: true,
    what: "EVM chain on Canton, aimed at banks and tokenised assets.",
    when: "No date. Official targets of Q2 and early Q3 2026 both lapsed. Testnet restarted from genesis on 2026-11-01.",
    gas: "Faucet: GitHub sign-in (account older than 2026-10-05). 1 ZTH a day.",
    next: "Rehearsal passed 2026-11-11. You claim 1 ZTH to the deployer (a full deploy costs about 0.003); the deploy is one command.",
    testnet: { chainId: 936485, rpc: "https://rpc.testnet.zenith.network/", native: "ZTH", explorer: "https://explorer.testnet.zenith.network", faucet: "https://explorer.testnet.zenith.network/faucet", label: "Testnet" },
  },
  {
    key: "push", name: "Push Chain", stage: "ready", color: "#D53A94", owner: true,
    what: "Universal L1 from Push Protocol: one deployment reachable from any chain's wallet.",
    when: "No window. Mainnet in development; a 2025 target was missed.",
    gas: "Faucet behind a human check.",
    next: "Rehearsal passed 2026-11-11. You claim PC to the deployer (a full deploy costs about 0.03); the deploy is one command.",
    testnet: { chainId: 42101, rpc: "https://evm.donut.rpc.push.org/", native: "PC", explorer: "https://donut.push.network", faucet: "https://faucet.push.org", label: "Donut" },
  },
  {
    key: "stablenet", name: "StableNet", stage: "ready", color: "#10B981", owner: true,
    what: "Wemade's won stablecoin chain, WKRC as gas.",
    when: "Waits on Korean stablecoin law; a Q1 2026 target lapsed. Mainnet chain id 8282 is reserved.",
    gas: "Faucet behind a human check.",
    next: "Rehearsal passed 2026-11-11. You claim WKRC to the deployer (a full deploy costs about 400 at today's gas price); the deploy is one command.",
    testnet: { chainId: 8283, rpc: "https://api.test.stablenet.network", native: "WKRC", explorer: "https://explorer.stablenet.network", faucet: "https://faucet.stablenet.network", label: "Testnet" },
    mainnet: { chainId: 8282 },
  },
  {
    key: "seismic", name: "Seismic", stage: "queued", color: "#A78BFA", owner: true,
    what: "Privacy-enabled EVM (encrypted state), now pitched as stablecoin infrastructure.",
    when: "No date. An end-2025 target lapsed.",
    gas: "Faucet: GitHub sign-in with more than 10 followers.",
    next: "Block headers carry milliseconds, which breaks our deploy check: needs their sforge tool or a patched check.",
    testnet: { chainId: 5124, rpc: "https://testnet-1.seismictest.net/rpc", native: "ETH", explorer: "https://seismic-testnet.socialscan.io", faucet: "https://faucet.seismictest.net", label: "Testnet" },
  },
  {
    key: "dogeos", name: "DogeOS", stage: "ready", color: "#C2A633", owner: true,
    what: "Dogecoin's EVM app layer. The one chain here whose users already want memecoins.",
    when: "No date: the team says it will share a timeline at its next milestones. Our read: not before H1 2027. Mainnet chain id 1122005 is registered.",
    gas: "Faucet behind a human check. A full deploy costs about 0.0006 DOGE.",
    next: "Rehearsal passed 2026-11-11 with the two-transaction Launchpad (each half under 5.6M gas, inside the 10M block). You claim DOGE to the deployer; the deploy is one command. Four pads are already listed there.",
    testnet: { chainId: 6281971, rpc: "https://rpc.testnet.dogeos.com", native: "DOGE", explorer: "https://blockscout.testnet.dogeos.com", faucet: "https://faucet.testnet.dogeos.com", label: "Chikyu" },
    mainnet: { chainId: 1122005 },
  },
  {
    key: "jsc", name: "Japan Smart Chain", stage: "ready", color: "#D7263D",
    what: "MIZUHIKI: an EVM L1 validated by Japanese companies, built around an identity and compliance suite. KDDI is a partner.",
    when: "Mainnet 'planned for 2026' per press. A chain labelled mainnet (6498) already produces blocks, with no launch announcement.",
    gas: "Mining faucet, no login and no human check, capped at 0.45 MIZU a day. A full deploy plus the live check costs about 1.8 MIZU: the chain enforces a 30 gwei minimum tip.",
    next: "Rehearsed 2026-11-11, and a test contract deployed live the same day: deploys are open, no identity check. Gas is the only step left: four daily faucet claims, the first one is done.",
    testnet: { chainId: 6497, rpc: "https://rpc.awaji.mizuhiki.io", native: "MIZU", explorer: "https://awaji.blockscout.com", faucet: "https://faucet.awaji.mizuhiki.io", label: "Awaji" },
    mainnet: { chainId: 6498, rpc: "https://rpc.mizuhiki.io" },
  },
  {
    key: "zero", name: "Zero (LayerZero)", stage: "apply", color: "#E5E7EB",
    what: "LayerZero's own L1. It opens as a trading engine (ATLAS) that apps plug into as venues; the general-purpose EVM zone has no date. The strongest sponsors on this list.",
    when: "2026-11-30 (team post, via press; no slip seen), with over a dozen trading venues. LayerZero's own registry lists two EVM test zones (zeroatlas, chain id 1337, and zerointerop, chain id 43002) behind one gated RPC; the mainnet entries are still empty.",
    gas: "ZRO. The testnet RPC refuses outside callers (403) until LayerZero lets us in.",
    next: "Two routes. Day one: UniPad as an ATLAS trading venue and market creator (venues keep 20% to 65% of fees). Later: the pad on the EVM zone. Both start with the Build on Zero form: sent 2026-11-11 (contact by Telegram). Watch for LayerZero's reply and for ATLAS venue docs. The full pad deploy and every smoke test passed on a local stand-in for the test zone on 2026-11-12, so the deploy is one command once the RPC lets us in. LayerZero token routes are being built in contracts/src/crosschain/lz.",
    testnet: { chainId: 43002, rpc: "https://testnet.zero.layerzero.network", native: "ZRO", label: "Interop zone (gated)" },
  },
  {
    key: "lighter", name: "Lighter EVM", stage: "apply", color: "#F4F4F5", owner: true,
    what: "EVM side-chain of the Lighter perps exchange.",
    when: "No date. Gated devnet since 2026-10-16 (chain 19529). Our read: mid-2027 at the earliest.",
    gas: "Devnet cohort only.",
    next: "Email for a devnet cohort seat.",
  },
  {
    key: "neura", name: "Neura", stage: "watch", color: "#356DF3",
    what: "Ankr's AI-focused EVM L1.",
    when: "Testnet since April 2024. A Q4 2024 target lapsed and there is no 2026 statement.",
    gas: "Faucet on the testnet site.",
    next: "Its public RPC now refuses keyless calls. Revisit on a mainnet date.",
    mainnet: { chainId: 266 },
  },
  {
    key: "incentiv", name: "Incentiv", stage: "watch", color: "#FF6B35",
    what: "EVM L1 with account abstraction and fee sharing built in.",
    when: "Mainnet is LIVE (chain 24101, public since 2026-02-04 per press, past block 6.7M on 2026-11-11). It has left the before-mainnet scope.",
    gas: "Mainnet CENT. Its testnet is offline.",
    next: "Listed only because the day-one window is closing: decide whether to deploy on its mainnet.",
    mainnet: { chainId: 24101, rpc: "https://rpc.incentiv.io" },
  },
  {
    key: "orbinum", name: "Orbinum", stage: "watch", color: "#8B5CF6",
    what: "Privacy EVM chain in the Polkadot orbit. Anonymous team.",
    when: "Q4 2026 per one aggregator, 2027 per another; the team's roadmap gives no quarter. Token rounds not open. Mainnet chain id 270 is registered.",
    gas: "Faucet behind a human check.",
    next: "Bottom of the list. Revisit if funding lands.",
    testnet: { chainId: 2700, rpc: "https://rpc-1.testnet.orbinum.io", native: "ORB", explorer: "https://explorer.testnet.orbinum.network", faucet: "https://faucet.orbinum.network", label: "Testnet" },
    mainnet: { chainId: 270 },
  },
  {
    key: "vision", name: "Vision Chain", stage: "watch", color: "#27D17F",
    what: "Bitpanda's OP Stack chain for regulated European assets.",
    when: "'Still planned to go live this year', with no exact date (team, 2026-11-02). No testnet or endpoints yet: doubtful.",
    gas: "None public.",
    next: "Act when endpoints appear.",
  },
  {
    key: "polymarket", name: "Polymarket chain", stage: "watch", color: "#2E5CFF",
    what: "Polymarket's announced move off Polygon to its own chain.",
    when: "No chain id, no stack named.",
    gas: "None.",
    next: "Act on a named stack or a registry entry.",
  },
  {
    key: "alchemy", name: "Alchemy L2", stage: "watch", color: "#0C5CFF",
    what: "Alchemy's own rollup. Registry entries only.",
    when: "Chain ids 197197 and 197198 are registered with no RPC.",
    gas: "None.",
    next: "Act when an RPC is listed.",
    mainnet: { chainId: 197197 },
  },
  {
    key: "toss", name: "Toss chain", stage: "watch", color: "#0064FF",
    what: "Korean fintech Toss's planned chain for won stablecoins.",
    when: "No date, no technical details. Waits on Korean law.",
    gas: "None.",
    next: "Watch.",
  },
  {
    key: "strium", name: "Strium", stage: "watch", color: "#1E3A8A",
    what: "SBI Holdings and Startale's L1 for tokenised stocks, FX and real-world assets. Stack not disclosed.",
    when: "Public testnet promised for 2026, mainnet within fiscal 2026 (to March 2027), per one press report.",
    gas: "None public.",
    next: "Found 2026-11-11. Act when the testnet opens and the stack is named.",
  },
  {
    key: "arch", name: "Arch Network", stage: "watch", color: "#F59E0B",
    what: "Bitcoin-native programs. Not EVM: only a Solana-style pad would port.",
    when: "Mainnet RPC has produced blocks since 2026-10-15. Docs still say coming soon.",
    gas: "Not applicable to the EVM pad.",
    next: "Solana-pad port only.",
  },
  {
    key: "miden", name: "Miden", stage: "watch", color: "#FF5500",
    what: "Privacy rollup with its own VM. Not EVM.",
    when: "Invite-only partner mainnet since 2026-10-26. Public mainnet in January 2027, per one post quoting a co-founder.",
    gas: "Not applicable to the EVM pad.",
    next: "Watch.",
  },
  {
    key: "rialo", name: "Rialo", stage: "watch", color: "#B6F36A",
    what: "RISC-V chain, Solana-VM compatible, from Subzero Labs.",
    when: "2027, unverified.",
    gas: "Docs are behind a login.",
    next: "Watch.",
  },
];

export const RADAR: RadarChain[] = ENTRIES.map((e, i) => ({ ...e, rank: i + 1, social: S[e.key] ?? {} }));
