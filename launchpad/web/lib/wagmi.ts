import { createConfig, createConnector, createStorage, fallback, http } from "wagmi";
import { defineChain, type Chain } from "viem";
import { injected } from "wagmi/connectors/injected";
import { walletConnect } from "wagmi/connectors/walletConnect";
import { CHAINS, BRIDGE_CHAINS } from "./chains";
import { SOURCE_CHAINS } from "./assets";
import { ARC_CHAIN_ID, ARC_EXPLORER, ARC_PUBLIC_RPC, RPC_ALTERNATES } from "./cctp";
import { CCTP_SOURCE_CHAINS } from "./generated/cctpChains";
import { withBase } from "./basePath";
import { INK_CHAIN_ID, inkNodes, nodesOf, ownNode } from "./inkpad/nodes";

// The wallet must know every chain it may switch to: the launchpad chains PLUS the
// bridge-only chains (Mode/Zora + the EVM mainnets), or switchChain/readContract fail
// on the bridge. De-dupe by chainId (a key can't appear in both sets).
// EVM only: Move chains (Sui/Aptos) carry chainId 0 and a non-EVM RPC - registering them as
// viem chains would collide on id 0 and hand WalletConnect an unusable transport. They are
// never signed against through wagmi (their trade path is a Move wallet), so they are excluded.
const launchpadChains = CHAINS.filter((c) => c.kind !== "move").map((c) => ({
  id: c.chainId, name: c.label, symbol: c.nativeSymbol, rpc: c.rpcUrl, explorer: c.explorer,
}));
const bridgeOnlyChains = Object.values(BRIDGE_CHAINS)
  .filter((b) => !CHAINS.some((c) => c.chainId === b.chainId))
  .map((b) => ({ id: b.chainId, name: b.label, symbol: b.native, rpc: b.rpc, explorer: undefined as string | undefined }));
// Every EVM mainnet the real-asset bridge can SEND FROM - the wallet must know a chain
// before switchChain/readContract can target it.
//
// SOURCE_CHAINS, not the raw LIFI_CHAINS list, and the difference is not cosmetic. That
// list also carries LI.FI's DELIVERY-ONLY entries: Bitcoin, Solana and Sui ship with
// `rpc: ""` (nothing here can sign on them - lib/assets.ts says so in its own header),
// and Hyperliquid/Arc ship an RPC that does not answer. Registering those as viem chains
// produced `rpcUrls.default.http: [""]`, and any code that walks EVERY configured chain
// then dies on the first blank one. WalletConnect is exactly that code: its getProvider
// builds an rpcMap over all of `config.chains`, so with those entries present the
// connector threw viem's "No URL was provided to the Transport" before a QR could be
// drawn - i.e. WalletConnect could never have worked, project id or not.
//
// SOURCE_CHAINS is already the app's answer to "can the wallet act here", used by both
// bridge pickers, so this reuses that judgement instead of inventing a second one. The
// bridge's DESTINATION list is untouched: delivery is LI.FI's job and needs no local RPC.
const assetChains = SOURCE_CHAINS.map((c) => ({ id: c.id, name: c.name, symbol: c.coin, rpc: c.rpc, explorer: c.explorer || undefined }));
// Arc mainnet (5042): the DESTINATION of the CCTP bridge. LI.FI treats it as delivery-only
// (lib/assets.ts), so it is not in SOURCE_CHAINS - but the wallet must know it to switch
// there for `receiveMessage` and to read the arrived balance. The URL here reaches the
// client bundle AND the wallet's network entry, so it is the public official endpoint (or
// a public override) - never a keyed provider URL; those belong in ARC_READ_RPC_URL, server-only.
// Native currency is USDC at 18 decimals (the gas coin's own scale on Arc).
const ARC_RPC_RAW = (process.env.NEXT_PUBLIC_RPC_ARC_MAINNET ?? "").trim();
const arcMainnet = { id: ARC_CHAIN_ID, name: "Arc", symbol: "USDC", rpc: /^https:\/\/\S+$/.test(ARC_RPC_RAW) ? ARC_RPC_RAW : ARC_PUBLIC_RPC, explorer: ARC_EXPLORER as string | undefined };
const seenIds = new Set<number>();
// ARC FIRST: config.chains[0] is wagmi's default chain (what a fresh connect lands on and what
// actions use when no chainId is named). The dapp centres on Arc, so a connect on any dapp page
// should land on Arc, not whatever CHAINS[0] happened to be. The bridge still has every chain
// here and switches to the one it needs at send time (on-demand, not on connect) - so "connect"
// only needs Arc, and other chains are added only when actually used.
// Arc testnet only in builds that list the testnet stock mirrors (lib/mirrors.ts); never in prod.
const arcTestnetMirrors = process.env.NEXT_PUBLIC_MIRRORS_TESTNET === "1"
  ? [{ id: 5042002, name: "Arc Testnet", symbol: "USDC", rpc: "https://rpc.drpc.testnet.arc.io", explorer: "https://testnet.arcscan.app" as string | undefined }]
  : [];
// Elysium (99901) is always known, listed or not: the owner deploys its pad from /owner/elyspad, and the bridge signs
// there, before the launchpad lists it. The WALLET's network entry is ElysPad's relayer (it posts each signed tx to
// HyperEVM's inbox: Elysium has no public sequencer; it falls back to boxa's node itself). Page reads use
// /api/elysium/rpc (transports below). First in the list so it wins the de-dupe over the launchpad entry.
// The explorer matches lib/elysium/network.ts ELYSIUM_ADD_PARAMS: without it, any raw wagmi switchChain(99901) that hits
// a wallet's 4902 added Elysium with no explorer (inlined: this module's imports are allowlisted).
const elysiumWallet = { id: 99901, name: "Elysium", symbol: "HYPE", rpc: "https://elyspad-api.fly.dev/rpc", explorer: "https://elyspad-api.fly.dev" as string | undefined };
const allChains = [arcMainnet, elysiumWallet, ...launchpadChains, ...bridgeOnlyChains, ...assetChains, ...arcTestnetMirrors].filter((c) => {
  if (seenIds.has(c.id)) return false; // de-dupe across the three sources
  seenIds.add(c.id);
  // Belt and braces for the above: a chain with no RPC cannot be talked to, and one blank
  // entry poisons every consumer that iterates the whole list. Drop it here rather than
  // trust three upstream sources (two of them generated) to stay non-blank for ever.
  return typeof c.rpc === "string" && c.rpc.trim() !== "";
});

// Multicall3 is declared ONLY where its bytecode was found at the canonical address (the CCTP
// discovery script checks each source chain; the four served chains were checked by hand).
// With it declared, wagmi/viem fold parallel `readContract`s into one eth_call, which is what
// keeps a burst of reads from tripping a public endpoint's rate limit.
//
// ROBINHOOD AND BNB CHAIN HAVE IT. An earlier read of Robinhood came back empty and was taken
// as "no Multicall3"; it was a failed read. Measured 2026-09-21: 3,808 bytes at the canonical
// address on Arc, Robinhood, BNB Chain and Monad, identical keccak, and aggregate3 batching of
// the Robinhood quoter works. Neither Robinhood nor BNB Chain is a CCTP source, so the
// discovery list alone left both undeclared - and viem's `multicall` THROWS on a chain with no
// declared multicall3, which is how the swap picker lost every balance on those two chains.
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11" as const;
// + X Layer, Mantle, Berachain and Flare (pad v3.1 eight; code at the canonical address read on
// chain 2026-10-15). Ink, Unichain, World Chain and Sei already come in as CCTP sources.
// Elysium (Kinetiq's Hyperliquid L2): code at the canonical Multicall3 read on chain 2026-11-03.
const ELYSIUM_CHAIN_ID = 99901;
const VERIFIED_MULTICALL3 = [ARC_CHAIN_ID, 4663, 56, 143, 196, 5000, 80094, 14, ELYSIUM_CHAIN_ID];
const MULTICALL_IDS = new Set<number>([...VERIFIED_MULTICALL3, ...CCTP_SOURCE_CHAINS.filter((c) => c.multicall3).map((c) => c.id)]);
// zkSync Era (pad v3.1 zkSync, 2026-10-15): the canonical 0xcA11… holds EVM bytecode there and runs
// through Era's EVM interpreter; aggregate3 over WETH.decimals() + the v3 factory read back correctly
// on mainnet (measured). (Era's native Multicall3 is 0xF9cd…d963, lib/zksync/profile.ts.)
MULTICALL_IDS.add(324);
const viemChains = allChains.map((c) =>
  defineChain({
    id: c.id,
    name: c.name,
    nativeCurrency: { name: c.symbol, symbol: c.symbol, decimals: 18 },
    rpcUrls: { default: { http: [c.rpc] } },
    ...(c.explorer ? { blockExplorers: { default: { name: c.name, url: c.explorer } } } : {}),
    ...(MULTICALL_IDS.has(c.id) ? { contracts: { multicall3: { address: MULTICALL3 } } } : {}),
  }),
) as unknown as [Chain, ...Chain[]];

// Fallback endpoints (lib/cctp.ts RPC_ALTERNATES): the DEFAULT Base endpoint (mainnet.base.org)
// answers 429 to three of eight parallel calls (measured 2026-09-16) and one throttled read
// surfaces in the UI as "HTTP request failed." - so every read gets a second and third door,
// all CORS-enabled and chain-id-checked. `rpcUrls.default` above stays the single official URL:
// that is what a wallet receives when it adds the network.
const EXTRA_RPCS = RPC_ALTERNATES;
// INK Launcher's bridge reads sixteen other networks from the visitor's browser, and nine of them had one node each. More
// public ones for its build: each answered a page of the site, on the right chain, on 2026-12-23.
const INK_BUILD = (process.env.NEXT_PUBLIC_CHAINS ?? "").trim() === "ink-mainnet";
const INK_RPCS: Record<number, string[]> = {
  1: ["https://rpc.mevblocker.io", "https://mainnet.gateway.tenderly.co"], 8453: ["https://base.gateway.tenderly.co", "https://mainnet.base.org"], 42161: ["https://arb1.arbitrum.io/rpc"], 10: ["https://mainnet.optimism.io"],
  130: ["https://unichain-rpc.publicnode.com"], 56: ["https://bsc-dataseed.bnbchain.org"], 4663: ["https://robinhood.drpc.org"], 43114: ["https://api.avax.network/ext/bc/C/rpc"], 480: ["https://worldchain.drpc.org"], 59144: ["https://linea-rpc.publicnode.com"],
  4326: ["https://megaeth.drpc.org"], 143: ["https://monad.gateway.tenderly.co", "https://rpc3.monad.xyz"], 999: ["https://rpc.hypurrscan.io"], 9745: ["https://plasma.gateway.tenderly.co"],
};
// Arc reads go through this app's own keyed proxy FIRST (same origin, no provider key in the
// browser, no third-party rate limit), then the public endpoints. Browser only: the proxy URL
// is relative to the page, and no wagmi read happens during SSR.
const ARC_PROXY = typeof window !== "undefined" ? `${window.location.origin}${withBase("/api/arc/rpc")}` : "";
// Elysium: its one public node answers no CORS, so the browser reads ONLY through this site's door (app/api/elysium/rpc).
// The wallet's network entry keeps the node's own URL (rpcUrls.default): a wallet is not a page and is not refused there.
const ELYSIUM_PROXY = typeof window !== "undefined" ? `${window.location.origin}${withBase("/api/elysium/rpc")}` : "";

// Same `no-store` as lib/server/client.ts, and for the same reason at one remove. This
// config is built at module scope, and `ssr: true` means the module is evaluated in the
// SERVER runtime too when a client component that imports it is rendered - where
// `globalThis.fetch` is Next's patched one, which files an un-marked JSON-RPC POST under
// "auto cache" with `revalidate: 31536000`. In the browser it is a no-op with no cost (a
// POST is never held in the HTTP cache), so there is no reason to make the two halves
// differ and one very concrete reason not to.
const transports = Object.fromEntries(allChains.map((c) => {
  // Arc: this app's keyed proxy first (no browser rate limit; its upstream fails over), then Tenderly's public
  // gateway (fastest, but it answers 429 to a page's burst of reads from one browser - measured 2026-10-26),
  // then the rest.
  const urls = c.id === ARC_CHAIN_ID
    ? [...new Set([...(ARC_PROXY ? [ARC_PROXY] : []), "https://arc.gateway.tenderly.co", c.rpc, ...(EXTRA_RPCS[c.id] ?? [])])]
    : c.id === ELYSIUM_CHAIN_ID && ELYSIUM_PROXY ? [ELYSIUM_PROXY]
    : [...new Set([c.rpc, ...(EXTRA_RPCS[c.id] ?? []), ...(INK_BUILD ? INK_RPCS[c.id] ?? [] : [])])];
  const mk = (u: string) => http(u, { fetchOptions: { cache: "no-store" } });
  // Ink: its public nodes as one line, where a silent one is waited for once and not by every read on the page. (A test's
  // own node stands alone there: the public ones know nothing of what happened on it.)
  if (c.id === INK_CHAIN_ID) return [c.id, inkNodes(c.rpc)];
  // (and in its build the bridge's other networks too)
  if (INK_BUILD && !ownNode(c.rpc)) return [c.id, nodesOf(urls)];
  return [c.id, urls.length > 1 ? fallback(urls.map(mk), { rank: false }) : mk(urls[0])];
}));

// Never register wagmi's mock connector in this multi-chain app, even in a dev build.
// It exposes a publicly known Anvil account and forwards writes to the selected RPC
// without signing them. Since this registry includes real mainnets, a dev-server flag
// cannot make that safe. Offline tests supply their own isolated mock providers.

// ── WALLETCONNECT, OFF UNTIL AN ID IS SET ────────────────────────────────────────────
// Without this the ONLY connector is `injected`, which means an EIP-6963 browser
// extension and nothing else: no mobile wallet, no QR from a phone, nothing on iOS
// Safari where `window.ethereum` does not exist. That is the whole connect story for
// every visitor who does not run an extension.
//
// The id is a public value (it identifies the dapp to WalletConnect's relay, it does not
// authorise anything), but it has to be MINTED at cloud.reown.com by the operator, so it
// is read from the environment and never hardcoded. Set it and the connector appears on
// the next build with no code change; leave it unset and the app degrades to
// injected-only exactly as it behaves today.
//
// Referenced as a literal `process.env.NEXT_PUBLIC_…` member expression because that is
// the only form Next.js inlines into the client bundle.
const WC_PROJECT_ID_RAW = (process.env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID ?? "").trim();
// A project id is a bare alphanumeric token (32 hex chars today). The shape check is not
// pedantry: on Vercel an env var marked "sensitive" is inlined as the literal string
// "[SENSITIVE]", and a placeholder like "your-project-id-here" is just as dead. Either
// one would register a connector that opens a modal and then fails the relay handshake -
// strictly worse than not offering it. Anything that is not id-shaped counts as unset.
// ConnectWallet does NOT read this flag - it asks `useConnect().connectors` whether a
// walletConnect connector is actually in the list, which cannot drift from what wagmi
// really built. Kept local for the same reason.
const WC_PROJECT_ID = /^[0-9a-zA-Z]{16,64}$/.test(WC_PROJECT_ID_RAW) ? WC_PROJECT_ID_RAW : "";
// Browser only, and measured rather than assumed: wagmi calls `connector.setup()` when the
// config is created, WalletConnect's setup() reaches for its provider, and this module is
// evaluated in the SERVER runtime too (`ssr: true`). With the connector present on that
// side, `next build` opened a live connection to WalletConnect during static generation -
// nine "Failed to fetch usage" lines in the build log, one per prerendered page. A QR
// scanner has nothing to do on a server, so it is not built there. Nothing is lost: the
// connector list is never rendered during SSR (ConnectWallet shows a placeholder until it
// has mounted) and reconnect happens in the browser, against the browser's own config.
const WC_ENABLED = WC_PROJECT_ID !== "" && typeof window !== "undefined";

/**
 * WalletConnect, started only when needed. Its setup() loads the provider (~290 KB of
 * WalletConnect/AppKit code) and calls WalletConnect's servers on EVERY page load, for every
 * visitor, though almost none use it. Here it starts when someone picks it, or on load only for
 * a browser that already holds a WalletConnect session (so a returning user still reconnects).
 */
const hasWcSession = () => {
  try {
    return Object.keys(localStorage).some((k) => k.startsWith("wc@2:") && k.endsWith("//session") && (localStorage.getItem(k) ?? "[]") !== "[]");
  } catch {
    return false;
  }
};
const lazyWalletConnect = (params: Parameters<typeof walletConnect>[0]) =>
  createConnector((config) => {
    const c = walletConnect(params)(config);
    let started: Promise<void> | null = null;
    const start = () => (started ??= c.setup ? c.setup() : Promise.resolve());
    return {
      ...c,
      async setup() {
        if (hasWcSession()) await start();
      },
      async connect(args) {
        await start();
        return c.connect(args);
      },
      async isAuthorized() {
        if (!hasWcSession()) return false;
        await start();
        return c.isAuthorized();
      },
      // wagmi's reconnect asks EVERY connector for its provider on load: not yet started and no
      // session = nothing to reconnect (wagmi skips a connector whose provider fails).
      async getProvider(args) {
        if (!started && !hasWcSession()) throw new Error("WalletConnect not started");
        await start();
        return c.getProvider(args);
      },
    } as typeof c;
  });

/** What a phone wallet shows for this site in its connect sheet: the site it actually is. */
function siteMeta() {
  const host = window.location.hostname ?? "";
  const path = window.location.pathname ?? "";
  const o = window.location.origin;
  // (same hosts as lib/site.ts STARKPAD_HOST_RE / ELYSPAD_HOST_RE; inlined: this module's imports are allowlisted)
  if (/^(?:(?:elysium|elyspad)\.unipad\.club|(?:www\.)?elyspad\.(?:fun|club))$/i.test(host))
    return { name: "ElysPad", description: "Launch and trade on Elysium", url: o, icons: [`${o}${withBase("/elyspad-180.png")}`] };
  if (/^(?:starkpad\.unipad\.club|(?:www\.)?starkpad\.fun)$/i.test(host) || path.startsWith(withBase("/starknet")))
    return { name: "STARKPad", description: "Launch, trade and bridge on Starknet", url: o, icons: [`${o}${withBase("/starkpad-180.png")}`] };
  // INK Launcher: its /ink pages on any host, and its own hosts (NEXT_PUBLIC_INKPAD_HOSTS; same test as lib/site.ts
  // isInkpadHostHere / isInkpadPathHere, inlined for the same reason)
  const inkHosts = ["inkpad.localhost", ...(process.env.NEXT_PUBLIC_INKPAD_HOSTS ?? "").split(",").map((h) => h.trim().toLowerCase()).filter(Boolean)];
  if (inkHosts.includes(host.toLowerCase()) || /(?:^|\/)ink(?:\/|$)/.test(path))
    return { name: "INK Launcher", description: "Launch and trade on Ink", url: o, icons: [`${o}${withBase("/inkpad-180.png")}`] };
  // (same hosts as lib/site.ts UNIPAD_HOST_RE; inlined: this module's imports are allowlisted)
  if (/^(?:www\.)?unipad\.(?:family|app|club)$/i.test(host)) return { name: "UniPad", description: "Every chain, one launchpad", url: o, icons: [`${o}${withBase("/unipad-180.png")}`] };
  return { name: "UniPad", description: "Multi-chain token launchpad and trading", url: o, icons: [`${o}/icon.svg`] };
}

/** wagmi's own store is window.localStorage, which it touches while this file loads: in a browser that refuses storage to the
 *  site ("block all cookies") that threw, and no page worked. There the connection is remembered for the visit alone. */
function visitStore() {
  if (typeof window === "undefined") return undefined; // wagmi's own
  try { if (window.localStorage !== undefined) return undefined; } catch { /* refused */ }
  const held = new Map<string, string>();
  return createStorage({ storage: { getItem: (k) => held.get(k) ?? null, setItem: (k, v) => void held.set(k, v), removeItem: (k) => void held.delete(k) } });
}

export const wagmiConfig = createConfig({
  chains: viemChains,
  storage: visitStore(),
  // How often a "wait until mined" (and block watching) asks the chain. wagmi's default is 4 s: on Arc (a block
  // every ~0.5 s) every buy sat idle up to 4 s per transaction it waited on - approve + trade = up to 8 s of
  // nothing (owner, 2026-10-26: "the delay is very long to buy"). 250 ms tracks the chain.
  pollingInterval: 250,
  connectors: [
    // covers MetaMask, Rabby, Brave, Coinbase extension, Frame - any EIP-1193 wallet
    injected({ shimDisconnect: true }),
    // Everything the extension case cannot reach: phone wallets over QR from a desktop,
    // and the in-app browsers/native apps on mobile. `showQrModal` is WalletConnect's own
    // modal, so there is no second UI to build and no third-party account beyond the id.
    ...(WC_ENABLED
      ? [
          lazyWalletConnect({
            projectId: WC_PROJECT_ID,
            showQrModal: true,
            // Wallets show this in the approval sheet. Built from the live origin rather
            // than a constant so it matches whatever host the app is served from
            // (a bare Vercel URL, the custom domain, or localhost) instead of claiming
            // an origin the user is not on.
            // Named after the site the wallet is connecting to (each domain is its own product).
            metadata: siteMeta(),
          }),
        ]
      : []),
  ],
  transports,
  // Reads fired in the same tick (balances, allowances, quotes across panels) go out as ONE multicall on
  // chains that declare Multicall3, instead of one request each.
  batch: { multicall: { batchSize: 65_536, wait: 16 } }, // default 1 KB split 400 reads into many requests (6 s vs 0.3 s measured)
  // EIP-6963: every installed wallet announces itself, so `connectors` lists MetaMask,
  // Rabby, Phantom… separately with their own names and icons instead of one ambiguous
  // "Injected" that resolves to whichever extension won the race for window.ethereum.
  // ConnectWallet drops the generic shim when discovery finds anything, so the list has
  // no duplicates. Explicit because that dedupe depends on it.
  multiInjectedProviderDiscovery: true,
  ssr: true,
});

declare module "wagmi" {
  interface Register {
    config: typeof wagmiConfig;
  }
}
