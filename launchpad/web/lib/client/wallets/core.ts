// The wallet layer's pure half: which networks exist, which wallet brands cover which of them,
// how a detected wallet is recognised as "the same wallet" across ecosystems, and the ONE
// persisted record (wallet ids + public addresses, never a key). No imports and no browser
// globals, so the node test runner loads it as-is (scripts/wallet-config-safety.test.mjs).

export type Network = "evm" | "starknet" | "solana" | "sui" | "aptos" | "near" | "stellar" | "tron";

/** Every network, in display order (EVM first: it is the one most pages need). */
export const NETWORKS: readonly Network[] = ["evm", "solana", "sui", "aptos", "starknet", "near", "stellar", "tron"];

export const NETWORK_META: Record<Network, { label: string; logoKey: string; color: string }> = {
  evm: { label: "EVM", logoKey: "ethereum-mainnet", color: "#627EEA" },
  solana: { label: "Solana", logoKey: "solana-mainnet", color: "#9945FF" },
  sui: { label: "Sui", logoKey: "sui-mainnet", color: "#4DA2FF" },
  aptos: { label: "Aptos", logoKey: "aptos-mainnet", color: "#06B6A4" },
  starknet: { label: "Starknet", logoKey: "starknet-mainnet", color: "#EC796B" },
  near: { label: "NEAR", logoKey: "near-mainnet", color: "#00EC97" },
  stellar: { label: "Stellar", logoKey: "stellar-mainnet", color: "#E9ECF3" },
  tron: { label: "Tron", logoKey: "tron-mainnet", color: "#FF060A" },
};

export const isNetwork = (v: unknown): v is Network => typeof v === "string" && (NETWORKS as readonly string[]).includes(v);

/** A public address shaped right for its network. The persisted record and every report pass
 *  through this, so a key, a seed phrase or an address of the wrong family is never stored. */
export function isAddressFor(net: Network, a: unknown): a is string {
  if (typeof a !== "string" || a.length > 100) return false;
  switch (net) {
    case "evm": return /^0x[0-9a-fA-F]{40}$/.test(a);
    // Starknet: a felt below 2^251 (memberId's rule), any hex length up to 64 digits.
    case "starknet": return /^0x[0-9a-fA-F]{1,64}$/.test(a) && BigInt(a) > 0n && BigInt(a) < 2n ** 251n;
    case "solana": return /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(a);
    case "sui": return /^0x[0-9a-fA-F]{64}$/.test(a);
    case "aptos": return /^0x[0-9a-fA-F]{1,64}$/.test(a);
    // Implicit (64 hex, or 0x + 40 hex for ETH-implicit) or NAMED accounts (alice.near,
    // sub.alice.tg). A dot-less lower-case string is refused on purpose: a bech32 key such as
    // "suiprivkey1…" is valid account-id syntax, and a wallet never reports a bare top-level name.
    case "near":
      return /^[0-9a-f]{64}$/.test(a) || /^0x[0-9a-f]{40}$/.test(a) ||
        (a.length <= 64 && a.includes(".") && /^(([a-z\d]+[-_])*[a-z\d]+\.)+([a-z\d]+[-_])*[a-z\d]+$/.test(a));
    case "stellar": return /^G[A-Z2-7]{55}$/.test(a);
    case "tron": return /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(a);
  }
}

/** The canonical form compared and stored: Sui/Aptos as lower-case full-width hex, Starknet as
 *  64-digit hex, everything else as the wallet gave it. */
export function normalizeAddress(net: Network, a: string): string {
  if ((net === "sui" || net === "aptos" || net === "starknet") && /^0x[0-9a-fA-F]{1,64}$/.test(a)) return "0x" + a.slice(2).toLowerCase().padStart(64, "0");
  return a;
}

// ── Wallet brands: THE support table ─────────────────────────────────────────────────────
// One row per wallet brand, and the ONE place that says which networks a wallet really
// covers. The sheet draws a wallet's chain logos from here (plus anything detection found that
// the table does not list, so a wallet is never shown as doing LESS than it announced), the
// "Get a wallet" list draws from here, and nothing else claims coverage.
//
// `evm`: "any" = the wallet adds any EVM chain a dapp asks for (EIP-3085
// wallet_addEthereumChain), so it covers every EVM chain this app serves; a list = the wallet
// only signs on those chain ids and refuses the rest (the dapp must not offer it Arc, BNB…).
// `optIn`: networks reached through an add-on the user installs on request (MetaMask's
// Starknet Snap) - offered only when that network is asked for, never on a plain "MetaMask" pick.
// `docs`: where the claim comes from. Don't overclaim: a wallet that only does EVM says so.
export type EvmCoverage = "any" | readonly number[];

export interface CatalogWallet {
  id: string;
  name: string;
  /** Networks this wallet can connect here, when installed (the support table). */
  networks: Network[];
  /** EVM chain coverage, when `networks` includes "evm". */
  evm?: EvmCoverage;
  /** Networks only reachable through an opt-in add-on (connect them only when asked for). */
  optIn?: Network[];
  /** The wallet's own documentation for the networks claimed. */
  docs: string;
  /** EIP-6963 reverse-DNS ids. */
  rdns?: string[];
  /** Lower-cased name prefixes the wallet registers under (Wallet Standard, window.starknet_*, NEAR/Stellar modules). */
  names: string[];
  url: string;
  /** Works in the browser without an extension (a web or QR wallet). */
  web?: boolean;
  /** Popular enough to suggest under "Get a wallet" when it is not installed. */
  popular?: boolean;
}

/** Phantom signs on these EVM chains only and cannot add a custom network (docs: "Phantom
 *  supports Ethereum, Base, Polygon and Monad"); Arc, BNB, Robinhood or zkSync are refused. */
export const PHANTOM_EVM: readonly number[] = [1, 8453, 137, 143];
/** Backpack's EVM networks (no custom networks): Ethereum, Base, Arbitrum, Optimism, Polygon. */
export const BACKPACK_EVM: readonly number[] = [1, 8453, 42161, 10, 137];

export const CATALOG: readonly CatalogWallet[] = [
  // MetaMask: any EVM chain (wallet_addEthereumChain), Solana natively since the 2025 multichain
  // release (registers a Wallet Standard "MetaMask" wallet with solana: chains), Starknet only
  // through Consensys' Starknet Snap.
  { id: "metamask", name: "MetaMask", networks: ["evm", "solana", "starknet"], evm: "any", optIn: ["starknet"], popular: true,
    docs: "https://docs.metamask.io/wallet/how-to/manage-networks/add-network/ · https://support.metamask.io/configure/accounts/how-to-use-solana-in-metamask/ · https://docs.metamask.io/snaps/ (Starknet Snap)",
    rdns: ["io.metamask", "io.metamask.flask"], names: ["metamask"], url: "https://metamask.io/download/" },
  { id: "phantom", name: "Phantom", networks: ["evm", "solana", "sui"], evm: PHANTOM_EVM, popular: true,
    docs: "https://docs.phantom.com/introduction/supported-networks",
    rdns: ["app.phantom"], names: ["phantom"], url: "https://phantom.com/download" },
  { id: "okx", name: "OKX Wallet", networks: ["evm", "solana", "sui", "aptos", "starknet", "tron"], evm: "any", popular: true,
    docs: "https://web3.okx.com/build/dev-docs/sdks/chains/evm/provider (EVM, Solana, Sui, Aptos, Starknet, Tron providers)",
    rdns: ["com.okex.wallet"], names: ["okx"], url: "https://web3.okx.com/download" },
  { id: "bitget", name: "Bitget Wallet", networks: ["evm", "solana", "sui", "aptos", "starknet", "tron"], evm: "any", popular: true,
    docs: "https://web3.bitget.com/en/docs/provider-api/ (EVM, Solana, Sui, Aptos, Starknet, Tron providers)",
    rdns: ["com.bitget.web3"], names: ["bitget", "bitkeep"], url: "https://web3.bitget.com/en/wallet-download" },
  { id: "coinbase", name: "Coinbase Wallet", networks: ["evm", "solana"], evm: "any", popular: true,
    docs: "https://docs.cdp.coinbase.com/coinbase-wallet/ (EVM networks incl. custom, Solana)",
    rdns: ["com.coinbase.wallet"], names: ["coinbase"], url: "https://www.coinbase.com/wallet/downloads" },
  { id: "rabby", name: "Rabby", networks: ["evm"], evm: "any", popular: true,
    docs: "https://rabby.io/ (EVM only; custom networks)",
    rdns: ["io.rabby"], names: ["rabby"], url: "https://rabby.io/" },
  { id: "trust", name: "Trust Wallet", networks: ["evm", "solana"], evm: "any", popular: true,
    docs: "https://developer.trustwallet.com/developer/develop-for-trust/browser-extension (Ethereum + Solana providers)",
    rdns: ["com.trustwallet.app"], names: ["trust"], url: "https://trustwallet.com/download" },
  { id: "backpack", name: "Backpack", networks: ["solana", "evm"], evm: BACKPACK_EVM, popular: true,
    docs: "https://docs.backpack.app/ (Solana + listed EVM networks)",
    rdns: ["app.backpack"], names: ["backpack"], url: "https://backpack.app/download" },
  { id: "rainbow", name: "Rainbow", networks: ["evm"], evm: "any", docs: "https://rainbow.me/ (EVM only; custom networks)", rdns: ["me.rainbow"], names: ["rainbow"], url: "https://rainbow.me/download" },
  { id: "zerion", name: "Zerion", networks: ["evm"], evm: "any", docs: "https://zerion.io/ (EVM; custom networks)", rdns: ["io.zerion.wallet"], names: ["zerion"], url: "https://zerion.io/download" },
  { id: "solflare", name: "Solflare", networks: ["solana"], popular: true, docs: "https://docs.solflare.com/ (Solana only)", names: ["solflare"], url: "https://solflare.com/download" },
  { id: "nightly", name: "Nightly", networks: ["solana", "sui", "aptos", "near"], docs: "https://docs.nightly.app/ (Solana, Sui, Aptos, NEAR)", rdns: ["app.nightly"], names: ["nightly"], url: "https://nightly.app/download" },
  { id: "slush", name: "Slush", networks: ["sui"], popular: true, docs: "https://slush.app/ (Sui only)", names: ["slush", "sui wallet"], url: "https://slush.app/" },
  { id: "suiet", name: "Suiet", networks: ["sui"], docs: "https://suiet.app/ (Sui only)", names: ["suiet"], url: "https://suiet.app/" },
  { id: "petra", name: "Petra", networks: ["aptos"], popular: true, docs: "https://petra.app/docs (Aptos only)", names: ["petra"], url: "https://petra.app/" },
  { id: "pontem", name: "Pontem", networks: ["aptos"], docs: "https://pontem.network/pontem-wallet (Aptos)", names: ["pontem"], url: "https://pontem.network/pontem-wallet" },
  { id: "argent", name: "Ready (Argent)", networks: ["starknet"], popular: true, docs: "https://docs.argent.xyz/ (Starknet only)", names: ["ready", "argent"], url: "https://www.argent.xyz/argent-x" },
  { id: "braavos", name: "Braavos", networks: ["starknet"], popular: true, docs: "https://docs.braavos.app/ (Starknet only)", names: ["braavos"], url: "https://braavos.app/" },
  { id: "keplr", name: "Keplr", networks: ["starknet"], popular: true, docs: "https://docs.keplr.app/ (Starknet here; Cosmos chains are not served)", rdns: ["app.keplr"], names: ["keplr"], url: "https://www.keplr.app/get" },
  { id: "meteor", name: "Meteor", networks: ["near"], docs: "https://meteorwallet.app/ (NEAR)", names: ["meteor"], url: "https://meteorwallet.app/", web: true },
  { id: "here", name: "HERE Wallet", networks: ["near"], docs: "https://www.herewallet.app/ (NEAR)", names: ["here"], url: "https://www.herewallet.app/", web: true },
  { id: "intear", name: "Intear", networks: ["near"], docs: "https://wallet.intear.tech/ (NEAR)", names: ["intear"], url: "https://wallet.intear.tech/", web: true },
  { id: "mynearwallet", name: "MyNearWallet", networks: ["near"], docs: "https://app.mynearwallet.com/ (NEAR)", names: ["mynearwallet", "my near wallet"], url: "https://app.mynearwallet.com/", web: true },
  { id: "sender", name: "Sender", networks: ["near"], docs: "https://sender.org/ (NEAR)", names: ["sender"], url: "https://sender.org/" },
  { id: "freighter", name: "Freighter", networks: ["stellar"], popular: true, docs: "https://docs.freighter.app/ (Stellar only)", names: ["freighter"], url: "https://www.freighter.app/" },
  { id: "xbull", name: "xBull", networks: ["stellar"], docs: "https://xbull.app/ (Stellar)", names: ["xbull"], url: "https://xbull.app/", web: true },
  { id: "lobstr", name: "LOBSTR", networks: ["stellar"], docs: "https://lobstr.co/ (Stellar)", names: ["lobstr"], url: "https://lobstr.co/" },
  { id: "albedo", name: "Albedo", networks: ["stellar"], docs: "https://albedo.link/ (Stellar)", names: ["albedo"], url: "https://albedo.link/", web: true },
  { id: "hana", name: "Hana", networks: ["stellar"], docs: "https://www.hanawallet.io/ (Stellar here)", names: ["hana"], url: "https://www.hanawallet.io/" },
  { id: "rabet", name: "Rabet", networks: ["stellar"], docs: "https://rabet.io/ (Stellar)", names: ["rabet"], url: "https://rabet.io/" },
  { id: "tronlink", name: "TronLink", networks: ["tron"], popular: true, docs: "https://docs.tronlink.org/ (Tron here)", names: ["tronlink"], url: "https://www.tronlink.org/" },
  // A QR bridge to a phone wallet: EVM here (lib/wagmi.ts registers only its EVM connector).
  { id: "walletconnect", name: "WalletConnect", networks: ["evm"], evm: "any", docs: "https://docs.reown.com/ (EVM connector)", names: ["walletconnect"], url: "https://walletconnect.network/", web: true },
];

/** Networks a wallet brand covers: the support table plus whatever detection found it on (a
 *  wallet that announced Sui is shown with Sui even if the table lags). Opt-in networks only
 *  when `only` asks for them. NETWORKS order. */
export function walletNetworks(brand: string, detected: readonly Network[] = [], only?: Network | null): Network[] {
  const cat = catalogEntry(brand);
  const set = new Set<Network>([...(cat?.networks ?? []), ...detected]);
  return NETWORKS.filter((n) => set.has(n) && (only ? n === only : !cat?.optIn?.includes(n)));
}

/** The EVM chains a wallet can sign on, out of the ones the app serves (`appChainIds`). */
export function evmChainsFor(brand: string, appChainIds: readonly number[]): number[] {
  const cov = catalogEntry(brand)?.evm ?? "any";
  return cov === "any" ? [...appChainIds] : appChainIds.filter((id) => cov.includes(id));
}

/** Can this wallet brand sign on that EVM chain? Unknown brands (a generic injected wallet)
 *  are assumed to add networks, as EIP-3085 wallets do. */
export const evmCovers = (brand: string, chainId: number): boolean => {
  const cov = catalogEntry(brand)?.evm ?? "any";
  return cov === "any" || cov.includes(chainId);
};

// ── Detection hints: the injected globals a wallet leaves on `window` ──────────────────────
// EIP-6963 and Wallet Standard are the primary sources (they hand over the provider). These
// hints catch the rest: a wallet that injected late, one that only sets a legacy global, or a
// legacy `window.ethereum` with no announcement (named by its flags instead of "Browser wallet").
export const INJECTED_HINTS: readonly { global: string; brand: string }[] = [
  { global: "phantom", brand: "phantom" },
  { global: "okxwallet", brand: "okx" },
  { global: "bitkeep", brand: "bitget" },
  { global: "solflare", brand: "solflare" },
  { global: "backpack", brand: "backpack" },
  { global: "trustwallet", brand: "trust" },
  { global: "coinbaseWalletExtension", brand: "coinbase" },
  { global: "rabby", brand: "rabby" },
  { global: "tronLink", brand: "tronlink" },
  { global: "starknet_argentX", brand: "argent" },
  { global: "starknet_braavos", brand: "braavos" },
  { global: "starknet_okxwallet", brand: "okx" },
  { global: "starknet_bitkeep", brand: "bitget" },
  { global: "starknet_keplr", brand: "keplr" },
  { global: "nightly", brand: "nightly" },
  { global: "petra", brand: "petra" },
  { global: "aptos", brand: "petra" },
  { global: "suiet", brand: "suiet" },
  { global: "freighterApi", brand: "freighter" },
  { global: "xBullSDK", brand: "xbull" },
];

/** The brand behind a legacy `window.ethereum`, from its self-reported flags. Most specific
 *  first: Rabby, OKX, Phantom… all ALSO set isMetaMask for compatibility. */
export function brandFromEthFlags(p: Record<string, unknown> | null | undefined): string | null {
  if (!p || typeof p !== "object") return null;
  const f = (k: string) => p[k] === true;
  if (f("isRabby")) return "rabby";
  if (f("isOkxWallet") || f("isOKExWallet")) return "okx";
  if (f("isBitKeep") || f("isBitgetWallet")) return "bitget";
  if (f("isPhantom")) return "phantom";
  if (f("isCoinbaseWallet")) return "coinbase";
  if (f("isTrust") || f("isTrustWallet")) return "trust";
  if (f("isBackpack")) return "backpack";
  if (f("isZerion")) return "zerion";
  if (f("isRainbow")) return "rainbow";
  if (f("isMetaMask")) return "metamask";
  return null;
}

/** The brand a detected wallet belongs to: EIP-6963 rdns first (exact), then its registered
 *  name (prefix). Anything unknown is its own brand, keyed by its normalised name, so two
 *  registrations under the same name ("Phantom" over EIP-6963 and Wallet Standard) still merge. */
export function walletBrand(name: string, rdns?: string): string {
  const r = (rdns ?? "").toLowerCase();
  if (r) for (const c of CATALOG) if (c.rdns?.includes(r)) return c.id;
  const n = (name ?? "").toLowerCase().trim();
  for (const c of CATALOG) if (c.names.some((p) => n.startsWith(p))) return c.id;
  const norm = n.replace(/\(.*?\)/g, "").replace(/\bwallet\b/g, "").replace(/[^a-z0-9]+/g, "");
  return `x:${norm || "wallet"}`;
}

export const catalogEntry = (id: string): CatalogWallet | undefined => CATALOG.find((c) => c.id === id);

/** One wallet as one network's adapter found it. */
export interface DetectedWallet {
  net: Network;
  /** The adapter's own handle for it (wagmi connector uid, Wallet Standard name, module id…). */
  key: string;
  name: string;
  icon: string;
  rdns?: string;
  web?: boolean;
  /** Only on an explicit request for this network, never on a plain wallet pick (MetaMask's
   *  Starknet Snap: connecting it installs a Snap, which nobody asked for by picking "MetaMask"). */
  optIn?: boolean;
}

/** A wallet brand with every network it was detected on. */
export interface WalletGroup {
  id: string;
  name: string;
  icon: string;
  networks: Network[];
  entries: Partial<Record<Network, DetectedWallet>>;
  web: boolean;
}

/** Folds per-network detections into brands, networks in NETWORKS order. The first detection
 *  per network wins (adapters list the better match first). */
export function groupWallets(found: readonly DetectedWallet[]): WalletGroup[] {
  const by = new Map<string, WalletGroup>();
  for (const d of found) {
    const id = walletBrand(d.name, d.rdns);
    const cat = catalogEntry(id);
    let g = by.get(id);
    if (!g) {
      g = { id, name: cat?.name ?? d.name, icon: d.icon, networks: [], entries: {}, web: !!(cat?.web ?? d.web) };
      by.set(id, g);
    }
    if (!g.icon && d.icon) g.icon = d.icon;
    if (!g.entries[d.net]) g.entries[d.net] = d;
  }
  const out = [...by.values()];
  for (const g of out) g.networks = NETWORKS.filter((n) => g.entries[n]);
  // Most networks first (the multichain wallets are the point of the sheet), then by name.
  return out.sort((a, b) => Number(a.web) - Number(b.web) || b.networks.length - a.networks.length || a.name.localeCompare(b.name));
}

/** The networks a group offers in a view: opt-in entries only when the view is for that network. */
export function groupNetworks(g: Pick<WalletGroup, "networks" | "entries">, only?: Network | null): Network[] {
  return g.networks.filter((n) => (only ? n === only : !g.entries[n]?.optIn));
}

/**
 * ONE NETWORK AT A TIME. What picking this wallet offers: the networks it can connect right
 * now (detected, not opt-in unless asked for). One choice connects straight away; more than one
 * asks "which network?" first, and only that one is connected - never a chain of prompts.
 * Opened for one network: that network, through this wallet, even if another wallet holds it
 * now (picking a wallet for Solana is how someone switches their Solana wallet).
 */
export function connectChoices(g: Pick<WalletGroup, "networks" | "entries">, only?: Network | null): Network[] {
  return groupNetworks(g, only);
}

// ── The persisted record ─────────────────────────────────────────────────────────────────
export const STORE_KEY = "unipad:wallets:v1";

/** What is remembered per network: the wallet (brand id + the adapter's own name for it) and
 *  the public address. Nothing else is ever written. */
export interface Remembered { brand: string; name: string; address: string }
export type RememberedMap = Partial<Record<Network, Remembered>>;

const clean = (s: unknown, max: number) => (typeof s === "string" ? s.slice(0, max) : "");

/** Parses a stored record, dropping anything malformed (unknown network, bad address, extra fields). */
export function parseRemembered(raw: string | null | undefined): RememberedMap {
  if (!raw) return {};
  let j: unknown;
  try { j = JSON.parse(raw); } catch { return {}; }
  const nets = (j as { v?: number; nets?: Record<string, unknown> } | null)?.nets;
  if (!nets || typeof nets !== "object" || (j as { v?: number }).v !== 1) return {};
  const out: RememberedMap = {};
  for (const [k, v] of Object.entries(nets)) {
    if (!isNetwork(k) || !v || typeof v !== "object") continue;
    const r = v as Record<string, unknown>;
    const address = clean(r.address, 100);
    const name = clean(r.name, 80);
    const brand = clean(r.brand, 80);
    if (!name || !isAddressFor(k, address)) continue;
    out[k] = { brand: brand || walletBrand(name), name, address };
  }
  return out;
}

/** The record as stored: the same three fields per network, nothing more. */
export function serializeRemembered(m: RememberedMap): string {
  const nets: Record<string, Remembered> = {};
  for (const n of NETWORKS) {
    const r = m[n];
    if (r && r.name && isAddressFor(n, r.address)) nets[n] = { brand: clean(r.brand, 80), name: clean(r.name, 80), address: r.address };
  }
  return JSON.stringify({ v: 1, nets });
}

/** Short display form of an address or account id. */
export function shortAddress(a: string): string {
  if (!a) return "";
  if (a.length <= 14) return a;
  return a.startsWith("0x") ? `${a.slice(0, 6)}…${a.slice(-4)}` : `${a.slice(0, 5)}…${a.slice(-4)}`;
}
