// Solana, Sui, Aptos and Starknet wallets for joining communities, through Wallet Standard
// (Phantom, Solflare, Backpack, Slush, Suiet, Nightly, Petra, Pontem, OKX, Aptos Connect,
// Argent X, Braavos register there; Aptos ones per AIP-62), plus the
// injected `window.starknet_*` objects older Starknet wallets still expose. EVM joins keep using
// wagmi. Only MESSAGE signing is used here: nothing can move funds.
import { getWallets } from "@wallet-standard/app";
import type { Wallet, WalletAccount } from "@wallet-standard/base";

/** Some injected wallets (older OKX, a few snaps) return a non-Promise or throw synchronously from request(): always
 *  hand back a real Promise so `.catch` exists and sync throws become rejections. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function req(target: { request?: (a: any) => unknown }, args: unknown): Promise<unknown> {
  return Promise.resolve().then(() => {
    if (typeof target.request !== "function") throw new Error("this wallet has no request()");
    return target.request(args as never);
  });
}
import type { WalletKind } from "@/lib/community";

export type NonEvmKind = Exclude<WalletKind, "evm">;

const FEATURE: Record<NonEvmKind, string> = {
  solana: "solana:signMessage",
  sui: "sui:signPersonalMessage",
  aptos: "aptos:signMessage",
  starknet: "starknet:walletApi",
};
const CHAIN_PREFIX: Record<NonEvmKind, string> = { solana: "solana:", sui: "sui:", aptos: "aptos:", starknet: "starknet:" };

export interface FoundWallet {
  id: string;
  name: string;
  icon: string;
  kind: NonEvmKind;
  /** A Wallet Standard wallet, or an injected Starknet object. */
  standard?: Wallet;
  injected?: InjectedStarknet;
  /** MetaMask running Consensys' Starknet Snap (Starknet only). */
  snap?: Eip1193;
  /** STARKPad's own Starknet account for an EVM / Solana wallet (lib/client/virtualStarknet.ts): signs in this tab,
   *  no popup. Its key never leaves the signer. */
  local?: LocalStarknetSigner;
}

/** An in-tab Starknet signer (the STARKPad account an EVM / Solana wallet opens). */
export interface LocalStarknetSigner {
  address: string;
  /** dry-runs, deploys the account first when it isn't on chain, signs and sends; resolves with the tx hash */
  execute(calls: StarknetCall[], chainId?: string): Promise<string>;
  /** SNIP-12 typed-data signature (felt[]) */
  signTypedData(typed: unknown): Promise<string[]>;
}

// ── MetaMask through the Starknet Snap ─────────────────────────────────────────────────────
// MetaMask has no native Starknet; Consensys' official Snap adds it (installed from MetaMask's
// own prompt on first connect). Found through EIP-6963 so wallets that merely claim
// `isMetaMask` (and cannot run Snaps) are not offered.
type Eip1193 = { request: (a: { method: string; params?: unknown }) => Promise<unknown> };
export const STARKNET_SNAP_ID = "npm:@consensys/starknet-snap";
export const SNAP_NEW_ACCOUNT_MSG =
  "MetaMask's Starknet Snap no longer creates Starknet accounts (Consensys stopped in August 2026), and this MetaMask has no Starknet account yet. Use Ready (Argent) or Braavos instead; MetaMask works here only for Starknet accounts already used in it.";
const SN_MAIN_ID = "0x534e5f4d41494e";
let metamask: { provider: Eip1193; icon: string } | null = null;
const mmListeners = new Set<() => void>();
if (typeof window !== "undefined") {
  window.addEventListener("eip6963:announceProvider", (e: Event) => {
    const d = (e as CustomEvent<{ info?: { rdns?: string; icon?: string }; provider?: Eip1193 }>).detail;
    if (!metamask && d?.provider && /^io\.metamask(\.flask)?$/.test(d.info?.rdns ?? "")) {
      metamask = { provider: d.provider, icon: d.info?.icon ?? "" };
      mmListeners.forEach((f) => f());
    }
  });
  window.dispatchEvent(new Event("eip6963:requestProvider"));
}
const snapCall = (p: Eip1193, method: string, params: Record<string, unknown>) =>
  p.request({ method: "wallet_invokeSnap", params: { snapId: STARKNET_SNAP_ID, request: { method, params: { chainId: SN_MAIN_ID, ...params } } } });

interface InjectedStarknet {
  id?: string;
  name?: string;
  icon?: string;
  request?: (call: { type: string; params?: unknown }) => Promise<unknown>;
  enable?: () => Promise<string[]>;
  on?: (event: string, cb: (v: unknown) => void) => void;
  off?: (event: string, cb: (v: unknown) => void) => void;
  selectedAddress?: string;
  account?: { address?: string; signMessage?: (td: unknown) => Promise<unknown> };
}

const STARKNET_NAMES: Record<string, string> = {
  starknet_argentX: "Ready (Argent)",
  starknet_braavos: "Braavos",
  starknet_okxwallet: "OKX Wallet",
  starknet_bitkeep: "Bitget Wallet",
  starknet_keplr: "Keplr",
  starknet_fordefi: "Fordefi",
  starknet_xverse: "Xverse",
  starknet_metamask: "MetaMask",
};

export interface Connected {
  wallet: FoundWallet;
  address: string;
  account?: WalletAccount;
  /** Aptos: the account's public key (hex, BCS for SingleKey/keyless), which the server checks
   *  against the account's on-chain authentication key. */
  publicKey?: string;
}

/** Wallets that can sign for `kind`, as they are registered right now. */
export function walletsFor(kind: NonEvmKind): FoundWallet[] {
  const out: FoundWallet[] = [];
  const seen = new Set<string>();
  for (const w of getWallets().get()) {
    if (!(FEATURE[kind] in w.features)) continue;
    if (kind !== "starknet" && w.chains.length && !w.chains.some((c) => c.startsWith(CHAIN_PREFIX[kind]))) continue;
    seen.add(w.name.toLowerCase());
    out.push({ id: `std:${w.name}`, name: w.name, icon: String(w.icon ?? ""), kind, standard: w });
  }
  if (kind === "starknet" && typeof window !== "undefined") {
    const win = window as unknown as Record<string, InjectedStarknet | undefined>;
    // get-starknet convention: every Starknet extension injects window.starknet_<id> (OKX,
    // Bitget, Keplr, Fordefi, Xverse… as well as Ready and Braavos); window.starknet last.
    const keys = Object.keys(window).filter((k) => /^starknet_[a-z0-9]+$/i.test(k)).sort();
    for (const key of [...keys, "starknet"]) {
      const o = win[key];
      const name = String(o?.name ?? STARKNET_NAMES[key] ?? "Starknet wallet");
      if (!o || seen.has(name.toLowerCase()) || !(o.request || o.enable)) continue;
      seen.add(name.toLowerCase());
      out.push({ id: `inj:${key}`, name, icon: typeof o.icon === "string" ? o.icon : "", kind, injected: o });
    }
    // OKX: some versions expose Starknet only as window.okxwallet.starknet (no window.starknet_okxwallet), owner
    // report 2026-12-06 "can't connect OKX on Starknet"
    const okx = (window as unknown as { okxwallet?: { starknet?: InjectedStarknet } }).okxwallet?.starknet;
    if (okx && (okx.request || okx.enable) && !seen.has("okx wallet") && !out.some((w) => w.injected === okx)) {
      seen.add("okx wallet");
      out.push({ id: "inj:okxwallet.starknet", name: "OKX Wallet", icon: typeof okx.icon === "string" ? okx.icon : "", kind, injected: okx });
    }
    if (metamask) out.push({ id: "snap:metamask", name: "MetaMask (Starknet Snap)", icon: metamask.icon, kind, snap: metamask.provider });
  }
  return out;
}

/** Re-render when wallets register late (extensions inject after page load). */
export function onWalletsChange(cb: () => void): () => void {
  const api = getWallets();
  const off1 = api.on("register", cb);
  const off2 = api.on("unregister", cb);
  mmListeners.add(cb);
  return () => { off1(); off2(); mmListeners.delete(cb); };
}

type StdConnect = { connect: (input?: { silent?: boolean }) => Promise<{ accounts: readonly WalletAccount[] }> };
type StarknetApi = { request: (call: { type: string; params?: unknown }) => Promise<unknown> };

/** `silent`: a reconnect on page load - ask the wallet not to pop a window (wallets that
 *  can't do that silently simply refuse, and the user connects by hand). */
export async function connect(w: FoundWallet, opts: { silent?: boolean } = {}): Promise<Connected> {
  if (w.kind === "starknet" && w.local) return { wallet: w, address: w.local.address };
  if (w.kind === "starknet") {
    const addr = await starknetRequestAccounts(w, !!opts.silent);
    if (!addr) throw new Error(`${w.name} returned no account`);
    return { wallet: w, address: addr };
  }
  if (w.kind === "aptos") return aptosConnect(w);
  const std = w.standard!;
  const res = await (std.features["standard:connect"] as StdConnect).connect();
  const accounts = res.accounts.length ? res.accounts : std.accounts;
  const account = accounts.find((a) => a.chains.some((c) => c.startsWith(CHAIN_PREFIX[w.kind]))) ?? accounts[0];
  if (!account) throw new Error(`${w.name} returned no account`);
  return { wallet: w, address: account.address, account };
}

async function starknetRequestAccounts(w: FoundWallet, silent = false): Promise<string> {
  const params = silent ? { silent_mode: true } : undefined;
  if (w.snap) {
    // A silent reconnect never installs the Snap: only an explicit click does.
    if (silent) {
      const snaps = (await req(w.snap, { method: "wallet_getSnaps" }).catch(() => ({}))) as Record<string, unknown>;
      if (!snaps?.[STARKNET_SNAP_ID]) throw new Error("not installed");
    }
    // Installs the Snap on first use (MetaMask asks), then reads its Starknet account.
    await w.snap.request({ method: "wallet_requestSnaps", params: { [STARKNET_SNAP_ID]: {} } });
    const acc = (await snapCall(w.snap, "starkNet_getCurrentAccount", {})) as { address?: string; isDeployed?: boolean; upgradeRequired?: boolean } | null;
    // Since Snap 4.3.0 (Aug 2026) Consensys refuses every transaction that would first deploy
    // the account ("New accounts are no longer supported"): only already-deployed Snap accounts
    // can transact or prove a signature. Say so now rather than fail at the first click.
    if (acc && acc.isDeployed === false) throw new Error(SNAP_NEW_ACCOUNT_MSG);
    if (acc?.upgradeRequired) throw new Error("Your MetaMask Starknet account needs an upgrade first: open snaps.consensys.io/starknet, upgrade it, then connect again.");
    return acc?.address ?? "";
  }
  if (w.standard) {
    const api = w.standard.features["starknet:walletApi"] as StarknetApi;
    const accounts = (await api.request({ type: "wallet_requestAccounts", params })) as string[];
    return accounts?.[0] ?? "";
  }
  const o = w.injected!;
  if (o.request) {
    // A wallet on the older get-starknet API (OKX, Bitget versions) refuses wallet_requestAccounts: fall back to
    // enable() below instead of failing the connect.
    const accounts = (await req(o, { type: "wallet_requestAccounts", params }).catch((e) => { if (silent || !o.enable) throw e; return null; })) as string[] | null;
    if (accounts?.[0]) return accounts[0];
  }
  if (silent) throw new Error("silent reconnect not supported");
  const accounts = (await o.enable?.()) ?? [];
  return accounts[0] ?? o.selectedAddress ?? o.account?.address ?? "";
}

/**
 * Follows the account the Starknet wallet has selected: `cb(address)` when the user switches
 * account, `cb("")` when they disconnect it in the wallet. Returns the unsubscribe.
 */
export function watchStarknetAccount(w: FoundWallet, cb: (address: string) => void): () => void {
  const offs: (() => void)[] = [];
  const onAccounts = (v: unknown) => cb(Array.isArray(v) ? String(v[0] ?? "") : typeof v === "string" ? v : "");
  if (w.standard) {
    const ev = w.standard.features["standard:events"] as { on?: (e: "change", f: (p: { accounts?: readonly WalletAccount[] }) => void) => () => void } | undefined;
    const off = ev?.on?.("change", (p) => { if (p.accounts) cb(p.accounts[0]?.address ?? ""); });
    if (off) offs.push(off);
    const api = w.standard.features["starknet:walletApi"] as { on?: (e: string, f: (v: unknown) => void) => void; off?: (e: string, f: (v: unknown) => void) => void } | undefined;
    if (api?.on) { api.on("accountsChanged", onAccounts); offs.push(() => api.off?.("accountsChanged", onAccounts)); }
  } else if (w.injected?.on) {
    const o = w.injected;
    o.on!("accountsChanged", onAccounts);
    offs.push(() => o.off?.("accountsChanged", onAccounts));
  }
  return () => offs.forEach((f) => { try { f(); } catch { /* gone */ } });
}

// ── Aptos (AIP-62): features answer UserResponse { status: "Approved" | "Rejected", args } ──
type AptosResponse<T> = { status: "Approved"; args: T } | { status: "Rejected" };
type Bytesish = { toUint8Array?: () => Uint8Array; bcsToBytes?: () => Uint8Array; toString(): string } | string | Uint8Array;
type AptosAccount = { address: { toString(): string } | string; publicKey: Bytesish };
const hex = (b: Uint8Array) => "0x" + Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
const approved = <T,>(r: AptosResponse<T>): T => {
  if (r?.status !== "Approved") throw new Error("Request rejected in the wallet");
  return r.args;
};

/** A wallet's key or signature object as hex. Wallets bundle their own SDK copy, so classes are
 *  not ours: ask for BCS when the object is a wrapper (AnyPublicKey/AnySignature, whose
 *  toUint8Array is deprecated in favour of bcsToBytes), else the raw bytes. */
function bytesHex(v: Bytesish, wrapped: boolean): string {
  if (typeof v === "string") return v.startsWith("0x") ? v : "0x" + v;
  if (v instanceof Uint8Array) return hex(v);
  const ctor = (v as object).constructor?.name ?? "";
  const isWrapper = wrapped || /^Any(PublicKey|Signature)$/.test(ctor) || "variant" in (v as object);
  if (isWrapper && v.bcsToBytes) return hex(v.bcsToBytes());
  if (v.toUint8Array) return hex(v.toUint8Array());
  return String(v);
}

async function aptosConnect(w: FoundWallet): Promise<Connected> {
  const f = w.standard!.features as Record<string, unknown>;
  const conn = f["aptos:connect"] as { connect: (silent?: boolean) => Promise<AptosResponse<AptosAccount>> } | undefined;
  const acc = conn ? approved(await conn.connect()) : approved(await (f["aptos:account"] as { account: () => Promise<AptosResponse<AptosAccount>> }).account?.()) ;
  if (!acc) throw new Error(`${w.name} returned no account`);
  return { wallet: w, address: String(acc.address), publicKey: bytesHex(acc.publicKey, false) };
}

const b64 = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes));

/** Sign the community message: text for Solana, Sui and Aptos (nonce = the signed time), SNIP-12
 *  typed data for Starknet. Returns what the server verifies: base64 (Solana), Sui's serialized
 *  signature, { publicKey, signature, fullMessage } (Aptos), felt[] (Starknet). */
export async function signCommunity(c: Connected, text: string, o: { typed: unknown; nonce: string }): Promise<string | string[] | Record<string, string>> {
  const bytes = new TextEncoder().encode(text);
  if (c.wallet.kind === "solana") {
    const f = c.wallet.standard!.features["solana:signMessage"] as { signMessage: (...i: { account: WalletAccount; message: Uint8Array }[]) => Promise<readonly { signature: Uint8Array }[]> };
    const [out] = await f.signMessage({ account: c.account!, message: bytes });
    return b64(out.signature);
  }
  if (c.wallet.kind === "sui") {
    const f = c.wallet.standard!.features["sui:signPersonalMessage"] as { signPersonalMessage: (i: { account: WalletAccount; message: Uint8Array }) => Promise<{ signature: string }> };
    return (await f.signPersonalMessage({ account: c.account!, message: bytes })).signature;
  }
  if (c.wallet.kind === "aptos") {
    const f = c.wallet.standard!.features["aptos:signMessage"] as {
      signMessage: (i: { message: string; nonce: string }) => Promise<AptosResponse<{ fullMessage: string; signature: Bytesish }>>;
    };
    const out = approved(await f.signMessage({ message: text, nonce: o.nonce }));
    // The signature as the wallet typed it (bare or wrapped): the server accepts every encoding.
    return { publicKey: c.publicKey ?? "", signature: bytesHex(out.signature, false), fullMessage: out.fullMessage };
  }
  const typed = o.typed;
  if (c.wallet.local) return c.wallet.local.signTypedData(typed);
  if (c.wallet.snap) {
    const sig = (await snapCall(c.wallet.snap, "starkNet_signMessage", { address: c.address, typedDataMessage: typed, enableAuthorize: true })) as unknown;
    if (!Array.isArray(sig) || !sig.length) throw new Error("MetaMask returned no signature");
    return sig.map(String);
  }
  const api: StarknetApi | undefined = c.wallet.standard
    ? (c.wallet.standard.features["starknet:walletApi"] as StarknetApi)
    : c.wallet.injected?.request ? (c.wallet.injected as StarknetApi) : undefined;
  const raw = api
    ? await api.request({ type: "wallet_signTypedData", params: typed })
    : await c.wallet.injected?.account?.signMessage?.(typed);
  // Wallets answer string[] (the spec) or { r, s } (some older ones).
  const rs = raw as { r?: unknown; s?: unknown } | null;
  const sig = Array.isArray(raw) ? raw.map(String) : rs && typeof rs === "object" && rs.r !== undefined && rs.s !== undefined ? [String(rs.r), String(rs.s)] : [];
  if (!sig.length) throw new Error(`${c.wallet.name} returned no signature`);
  return sig;
}

// ── Starknet transactions (the UniPad Starknet section) ──────────────────────────────────────
// Wallet API: wallet_addInvokeTransaction { calls: [{ contract_address, entry_point, calldata }] }
// -> { transaction_hash }. Older injected wallets expose a starknet.js-style account.execute.

export interface StarknetCall { contract_address: string; entry_point: string; calldata: string[] }
type LegacyAccount = { execute?: (calls: { contractAddress: string; entrypoint: string; calldata: string[] }[]) => Promise<{ transaction_hash: string }> };
const SN_MAIN = "0x534e5f4d41494e";

function starknetApi(c: Connected): StarknetApi | undefined {
  if (c.wallet.standard) return c.wallet.standard.features["starknet:walletApi"] as StarknetApi;
  return c.wallet.injected?.request ? (c.wallet.injected as StarknetApi) : undefined;
}

/** Makes sure the wallet is on Starknet mainnet (or `chainId`, e.g. Sepolia for a testnet market), asking it to switch
 *  when it is not. */
export async function ensureStarknetMainnet(c: Connected, chainId: string = SN_MAIN): Promise<void> {
  if (c.wallet.local) return; // the local signer names its chain itself
  if (c.wallet.snap) return; // every Snap request names mainnet's chain id itself
  const api = starknetApi(c);
  if (!api) return; // legacy objects cannot tell; the transaction itself would fail on another chain
  const id = await req(api, { type: "wallet_requestChainId" }).catch(() => null);
  if (id === null || BigInt(String(id)) === BigInt(chainId)) return;
  await api.request({ type: "wallet_switchStarknetChain", params: { chainId } });
  const again = await req(api, { type: "wallet_requestChainId" }).catch(() => null);
  const name = BigInt(chainId) === BigInt(SN_MAIN) ? "Starknet Mainnet" : "Starknet Sepolia";
  if (again !== null && BigInt(String(again)) !== BigInt(chainId)) throw new Error(`Switch your wallet to ${name}`);
}

const padFelt = (h: string) => { try { return "0x" + BigInt(h).toString(16).padStart(64, "0"); } catch { return h; } };
/** A wallet's catch-all failure (Argent's UNKNOWN_ERROR), never a rejection by the person. */
export const isWalletUnknownError = (e: unknown) => /UNKNOWN_ERROR/.test(String((e as { code?: unknown })?.code ?? "") + " " + String((e as Error)?.message ?? e ?? ""));
/** Sends one multicall through the user's wallet; resolves with the transaction hash. `chainId`: the network it must go
 *  to (mainnet unless a testnet market asks for Sepolia). */
export async function executeStarknet(c: Connected, calls: StarknetCall[], chainId: string = SN_MAIN): Promise<string> {
  if (c.wallet.local) return c.wallet.local.execute(calls, chainId);
  if (c.wallet.snap) {
    if (BigInt(chainId) !== BigInt(SN_MAIN)) throw new Error("MetaMask's Starknet Snap only trades on Starknet Mainnet");
    // The Snap deploys a new account in the same request when it has to.
    const r = (await snapCall(c.wallet.snap, "starkNet_executeTxn", {
      address: c.address,
      calls: calls.map((x) => ({ contractAddress: x.contract_address, entrypoint: x.entry_point, calldata: x.calldata })),
    })) as { transaction_hash?: string } | null;
    if (!r?.transaction_hash) throw new Error("MetaMask returned no transaction");
    return r.transaction_hash;
  }
  await ensureStarknetMainnet(c, chainId);
  const api = starknetApi(c);
  let res: unknown;
  // contract addresses as full 64-digit felts (what every wallet's own address check accepts; same value)
  const padded = calls.map((x) => ({ ...x, contract_address: padFelt(x.contract_address) }));
  const acct = (c.wallet.injected?.account ?? null) as LegacyAccount | null;
  const legacy = () => acct!.execute!(padded.map((x) => ({ contractAddress: x.contract_address, entrypoint: x.entry_point, calldata: x.calldata })));
  if (api) {
    try {
      res = await req(api, { type: "wallet_addInvokeTransaction", params: { calls: padded } } as never);
    } catch (e) {
      // 2026-12-06 the creator-fee claim: the wallet API answered UNKNOWN_ERROR (its own pre-check failed; the same
      // call dry-runs fine and is byte-identical to the creator's earlier landed claims). Nothing was signed, so the
      // wallet's own account object, when it has one, gets the same calls once.
      if (!isWalletUnknownError(e) || !acct?.execute) throw e;
      res = await legacy();
    }
  } else {
    if (!acct?.execute) throw new Error(`${c.wallet.name} can't send transactions from this page`);
    res = await legacy();
  }
  const hash = (res as { transaction_hash?: string } | null)?.transaction_hash;
  if (!hash) throw new Error(`${c.wallet.name} returned no transaction`);
  return hash;
}

/** Declares a Cairo class from the user's Starknet wallet (owner tools, e.g. /owner/fastlane): the Sierra class as
 *  built, and its compiled class hash. Returns { transaction_hash, class_hash }. */
export async function declareStarknet(c: Connected, contractClass: { sierra_program: string[]; contract_class_version: string; entry_points_by_type: unknown; abi: unknown }, compiledClassHash: string): Promise<{ transaction_hash: string; class_hash: string }> {
  if (c.wallet.snap) throw new Error("MetaMask's Starknet Snap can't declare classes: use Argent or Braavos");
  if (c.wallet.local) throw new Error("Your STARKPad account can't declare classes: use Ready or Braavos");
  await ensureStarknetMainnet(c, SN_MAIN);
  const api = starknetApi(c);
  let res: unknown;
  const abi = typeof contractClass.abi === "string" ? contractClass.abi : JSON.stringify(contractClass.abi);
  if (api) res = await api.request({ type: "wallet_addDeclareTransaction", params: { compiled_class_hash: compiledClassHash, contract_class: { ...contractClass, abi } } } as never);
  else {
    const acct = (c.wallet.injected?.account ?? null) as { declare?: (p: unknown) => Promise<unknown> } | null;
    if (!acct?.declare) throw new Error(`${c.wallet.name} can't declare classes from this page`);
    res = await acct.declare({ contract: { ...contractClass, abi }, compiledClassHash });
  }
  const r = res as { transaction_hash?: string; class_hash?: string } | null;
  if (!r?.transaction_hash) throw new Error(`${c.wallet.name} returned no transaction`);
  return { transaction_hash: r.transaction_hash, class_hash: r.class_hash ?? "" };
}

// ── Solana transactions (STARKPad bridge) ─────────────────────────────────────────────────
/** Signs and sends a serialized Solana transaction (base64) with the user's wallet; returns the
 *  signature (base58). */
export async function solanaSendTx(c: Connected, base64: string): Promise<string> {
  const f = c.wallet.standard?.features["solana:signAndSendTransaction"] as
    | { signAndSendTransaction: (...i: { account: WalletAccount; transaction: Uint8Array; chain: string }[]) => Promise<readonly { signature: Uint8Array }[]> }
    | undefined;
  if (!f || !c.account) throw new Error(`${c.wallet.name} can't send Solana transactions from this page`);
  const bytes = Uint8Array.from(atob(base64), (ch) => ch.charCodeAt(0));
  const [out] = await f.signAndSendTransaction({ account: c.account, transaction: bytes, chain: "solana:mainnet" });
  const { getBase58Decoder } = await import("@solana/kit");
  return getBase58Decoder().decode(out.signature);
}

/** Asks a Starknet wallet to track a token (wallet_watchAsset), so it shows the token's name and logo instead of
 *  "Unknown token" (2026-12-14: S- stocks delivered by the bridge showed as unknown). Resolves false when the wallet
 *  can't (a local signer, a legacy object) or the person declines; never throws. */
export async function watchStarknetAsset(c: Connected, a: { address: string; symbol: string; decimals: number; name?: string; image?: string }): Promise<boolean> {
  if (c.wallet.local) return false;
  const api = starknetApi(c);
  if (!api) return false;
  try {
    const ok = await api.request({ type: "wallet_watchAsset", params: { type: "ERC20", options: { address: a.address, symbol: a.symbol.slice(0, 31), decimals: a.decimals, ...(a.name ? { name: a.name } : {}), ...(a.image ? { image: a.image } : {}) } } } as never);
    return ok !== false;
  } catch { return false; }
}
