import assert from "node:assert/strict";
import test from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { isLocalDevChain } from "../lib/devWallet.ts";

const chain = (http, id = 31337) => ({ id, rpcUrls: { default: { http } } });
for (const rpc of ["http://localhost:8545", "http://127.0.0.1:8545", "http://[::1]:8545", "https://localhost/rpc"]) {
  test(`isolated development policy permits ${rpc}`, () => assert.equal(isLocalDevChain(chain([rpc])), true));
}
for (const rpc of ["https://rpc.mainnet.arc.io", "http://localhost.example.com", "http://0.0.0.0:8545", "http://user:password@localhost:8545", "ws://localhost:8545", "", "/api/rpc"]) {
  test(`isolated development policy refuses ${rpc || "blank RPC"}`, () => assert.equal(isLocalDevChain(chain([rpc])), false));
}
test("development policy rejects absent RPCs, public fallbacks and invalid chain ids", () => {
  assert.equal(isLocalDevChain(chain([])), false);
  assert.equal(isLocalDevChain(chain(["http://localhost:8545", "https://rpc.mainnet.arc.io"])), false);
  for (const id of [0, -1, NaN, Infinity, 1.5]) assert.equal(isLocalDevChain(chain(["http://localhost:8545"], id)), false);
});

const compiled = ts.transpileModule(fs.readFileSync(new URL("../lib/wagmi.ts", import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

for (const nodeEnv of ["development", "production"]) {
  for (const browser of [true, false]) {
    test(`real wallet configuration never offers a public test account (${nodeEnv}, browser=${browser})`, () => {
      const stubs = {
        // createConnector is applied here to an empty config so the lazily started WalletConnect
        // connector (lib/wagmi.ts lazyWalletConnect) shows up as the object it wraps.
        wagmi: { createConfig: c => c, createConnector: fn => fn({}), fallback: values => values, http: url => url },
        viem: { defineChain: c => c },
        "wagmi/connectors/injected": { injected: options => ({ id: "injected", options }) },
        "wagmi/connectors/walletConnect": { walletConnect: options => () => ({ id: "walletConnect", options }) },
        "./chains": { CHAINS: [], BRIDGE_CHAINS: {} },
        "./assets": { SOURCE_CHAINS: [] },
        "./cctp": { ARC_CHAIN_ID: 5042, ARC_EXPLORER: "https://arcscan.app", ARC_PUBLIC_RPC: "https://rpc.mainnet.arc.io", RPC_ALTERNATES: {} },
        "./generated/cctpChains": { CCTP_SOURCE_CHAINS: [] },
        "./basePath": { withBase: path => path },
      };
      const mod = { exports: {} };
      const context = {
        process: { env: { NODE_ENV: nodeEnv, NEXT_PUBLIC_DEV_BURNER: "1", NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID: "a".repeat(32) } },
        ...(browser ? { window: { location: { origin: "https://pad.example" } } } : {}),
      };
      vm.runInNewContext(`(function(require,module,exports){${compiled}\n})`, context)((id) => {
        assert.ok(Object.hasOwn(stubs, id), `Unexpected dependency, including any mock wallet: ${id}`);
        return stubs[id];
      }, mod, mod.exports);
      const config = mod.exports.wagmiConfig;
      assert.deepEqual(Array.from(config.connectors, c => c.id), browser ? ["injected", "walletConnect"] : ["injected"]);
      assert.equal(config.ssr, true);
      if (browser) assert.equal(config.connectors[1].options.metadata.name, "UniPad");
      assert.doesNotMatch(JSON.stringify(config), /f39Fd6e51aad88F6F4ce6aB8827279cffFb92266/i);
    });
  }
}

// ── The shared wallet store (lib/client/wallets) ──────────────────────────────────────────────
// Connect UX only: it remembers wallet ids and PUBLIC addresses, never a key, and never signs.
import {
  NETWORKS, isAddressFor, parseRemembered, serializeRemembered, groupWallets, connectChoices, groupNetworks, walletBrand, normalizeAddress, STORE_KEY,
  CATALOG, walletNetworks, evmChainsFor, evmCovers, brandFromEthFlags, INJECTED_HINTS, PHANTOM_EVM,
} from "../lib/client/wallets/core.ts";

const ADDR = {
  evm: "0x8ba1f109551bD432803012645Ac136ddd64DBA72",
  starknet: "0x0" + "4".repeat(63),
  solana: "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU",
  sui: "0x" + "a".repeat(64),
  aptos: "0x1",
  near: "alice.near",
  stellar: "GAHK7EEG2WWHVKDNT4CEQFZGKF2LGDSW2IVM4S5DP42RBW3K6BTODB4A",
  tron: "TLa2f6VPqDgRE67v1736s7bJ8Ray5wYjU7",
};

test("every network accepts its own address shape", () => {
  for (const n of NETWORKS) assert.equal(isAddressFor(n, ADDR[n]), true, n);
});

test("secrets and wrong-family values are never accepted as an address", () => {
  const evmKey = "0x" + "ab".repeat(32); // a private key is 32 bytes, an EVM address 20
  const seed = "test test test test test test test test test test test junk";
  const solSecret = "4".repeat(88); // a base58 64-byte secret key is ~88 chars
  for (const n of NETWORKS) {
    assert.equal(isAddressFor(n, seed), false, `${n} seed phrase`);
    assert.equal(isAddressFor(n, "suiprivkey1qz" + "q".repeat(50)), false, `${n} bech32 key`);
    assert.equal(isAddressFor(n, ""), false);
    assert.equal(isAddressFor(n, { address: ADDR[n] }), false);
  }
  assert.equal(isAddressFor("evm", evmKey), false);
  assert.equal(isAddressFor("solana", solSecret), false);
  assert.equal(isAddressFor("evm", ADDR.solana), false);
  assert.equal(isAddressFor("tron", ADDR.evm), false);
  assert.equal(isAddressFor("starknet", "0x" + "f".repeat(64)), false, "felt must be < 2^251");
});

test("the persisted record holds brand, name and public address only", () => {
  const raw = serializeRemembered({
    evm: { brand: "metamask", name: "MetaMask", address: ADDR.evm, privateKey: "0x" + "1".repeat(64) },
    solana: { brand: "phantom", name: "Phantom", address: ADDR.solana, mnemonic: "x y z" },
    sui: { brand: "x", name: "Bad", address: "not-an-address" },
  });
  const j = JSON.parse(raw);
  assert.equal(j.v, 1);
  assert.deepEqual(Object.keys(j.nets).sort(), ["evm", "solana"]);
  for (const v of Object.values(j.nets)) assert.deepEqual(Object.keys(v).sort(), ["address", "brand", "name"]);
  assert.doesNotMatch(raw, /privateKey|mnemonic|1111111111/);
  assert.equal(STORE_KEY, "unipad:wallets:v1");
});

test("parsing a stored record drops anything malformed", () => {
  assert.deepEqual(parseRemembered(null), {});
  assert.deepEqual(parseRemembered("{not json"), {});
  assert.deepEqual(parseRemembered(JSON.stringify({ v: 2, nets: { evm: { name: "M", address: ADDR.evm } } })), {});
  const got = parseRemembered(JSON.stringify({ v: 1, nets: {
    evm: { brand: "metamask", name: "MetaMask", address: ADDR.evm, secret: "zzz" },
    bitcoin: { name: "X", address: "bc1q" },
    near: { name: "Meteor", address: "UPPER.near" },
    tron: { name: "TronLink", address: ADDR.tron },
  } }));
  assert.deepEqual(Object.keys(got).sort(), ["evm", "tron"]);
  assert.deepEqual(got.evm, { brand: "metamask", name: "MetaMask", address: ADDR.evm });
  assert.equal(got.tron.brand, "tronlink");
});

test("one wallet brand is recognised across ecosystems, and multichain wallets lead the list", () => {
  const groups = groupWallets([
    { net: "evm", key: "uid-mm", name: "MetaMask", icon: "mm", rdns: "io.metamask" },
    { net: "starknet", key: "snap:metamask", name: "MetaMask (Starknet Snap)", icon: "mm", optIn: true },
    { net: "evm", key: "uid-ph", name: "Phantom", icon: "ph", rdns: "app.phantom" },
    { net: "solana", key: "Phantom", name: "Phantom", icon: "ph" },
    { net: "sui", key: "Phantom", name: "Phantom", icon: "ph" },
    { net: "evm", key: "uid-okx", name: "OKX Wallet", icon: "o", rdns: "com.okex.wallet" },
    { net: "solana", key: "OKX Wallet", name: "OKX Wallet", icon: "o" },
    { net: "sui", key: "OKX Wallet", name: "OKX Wallet", icon: "o" },
    { net: "aptos", key: "OKX Wallet", name: "OKX Wallet", icon: "o" },
    { net: "starknet", key: "inj:starknet_okxwallet", name: "OKX Wallet", icon: "o" },
    { net: "tron", key: "tronlink", name: "TronLink", icon: "t" },
    { net: "starknet", key: "std:Argent X", name: "Argent X", icon: "a" },
    { net: "near", key: "meteor-wallet", name: "Meteor Wallet", icon: "m", web: true },
  ]);
  const by = Object.fromEntries(groups.map((g) => [g.id, g]));
  assert.deepEqual(by.okx.networks, ["evm", "solana", "sui", "aptos", "starknet"]);
  assert.deepEqual(by.phantom.networks, ["evm", "solana", "sui"]);
  assert.deepEqual(by.metamask.networks, ["evm", "starknet"]);
  assert.equal(by.argent.name, "Ready (Argent)");
  assert.equal(groups[0].id, "okx", "most networks first");
  assert.equal(groups.at(-1).id, "meteor", "web wallets last");
  assert.equal(walletBrand("Bitget Wallet"), "bitget");
  assert.equal(walletBrand("Some New Wallet"), "x:somenew");
});

test("one network at a time: a wallet offers its networks as separate choices, never the opt-in Snap unasked", () => {
  const [mm] = groupWallets([
    { net: "evm", key: "uid-mm", name: "MetaMask", icon: "", rdns: "io.metamask" },
    { net: "solana", key: "MetaMask", name: "MetaMask", icon: "" },
    { net: "starknet", key: "snap:metamask", name: "MetaMask (Starknet Snap)", icon: "", optIn: true },
  ]);
  assert.deepEqual(connectChoices(mm, null), ["evm", "solana"], "MetaMask is EVM + Solana; the Starknet Snap is not offered on a plain pick");
  assert.deepEqual(connectChoices(mm, "starknet"), ["starknet"], "…unless Starknet was asked for");
  assert.deepEqual(connectChoices(mm, "evm"), ["evm"], "opened for EVM: exactly one choice, connected straight away");
  assert.deepEqual(groupNetworks(mm, null), ["evm", "solana"]);
  const okx = groupWallets(["evm", "solana", "sui", "aptos", "starknet", "tron"].map((net) => ({ net, key: "OKX Wallet", name: "OKX Wallet", icon: "" })))[0];
  assert.deepEqual(connectChoices(okx, null), ["evm", "solana", "sui", "aptos", "starknet", "tron"]);
  assert.deepEqual(connectChoices(okx, "solana"), ["solana"], "a filtered pick can switch that network's wallet");
  assert.deepEqual(connectChoices(okx, "near"), []);
});

test("the connect flow has no connect-all: connectOne connects exactly one network per pick", () => {
  const adapters = fs.readFileSync(new URL("../lib/client/wallets/adapters.ts", import.meta.url), "utf8");
  const sheet = fs.readFileSync(new URL("../components/wallet/WalletSheet.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(adapters, /planConnectAll|connectGroup|for \(const n of nets\)/);
  assert.match(adapters, /export async function connectOne\(g: WalletGroup, net: Network\)/);
  // One connectNet call in the whole connect function body, no loop around it.
  const body = adapters.slice(adapters.indexOf("export async function connectOne"), adapters.indexOf("// ── Reconnect on load"));
  assert.equal((body.match(/\bconnectNet\(/g) ?? []).length, 1);
  assert.doesNotMatch(body, /\bfor \(/);
  assert.doesNotMatch(sheet, /Connect \$\{todo\.length\}|connectGroup/);
  assert.match(sheet, /Connect another network/);
});

// ── The support table (core.ts CATALOG): every claim cites docs, and nothing is overclaimed ──
test("every wallet in the support table cites its docs and declares EVM coverage when it claims EVM", () => {
  const ids = new Set();
  for (const c of CATALOG) {
    assert.ok(!ids.has(c.id), `duplicate ${c.id}`); ids.add(c.id);
    assert.match(c.docs, /^https:\/\//, `${c.id} docs`);
    assert.ok(c.networks.length > 0, c.id);
    for (const n of c.networks) assert.ok(NETWORKS.includes(n), `${c.id}: ${n}`);
    if (c.networks.includes("evm")) assert.ok(c.evm === "any" || (Array.isArray(c.evm) && c.evm.length > 0), `${c.id} must say which EVM chains`);
    else assert.equal(c.evm, undefined, `${c.id} claims EVM chains without EVM`);
    for (const n of c.optIn ?? []) assert.ok(c.networks.includes(n), `${c.id} opt-in ${n}`);
  }
});

test("MetaMask covers every EVM chain the app serves plus Solana (not 'ETH + SOL'), Starknet only via the Snap on request", () => {
  const app = [5042, 4663, 56, 8453, 143, 324, 1, 42161, 10, 137, 43114];
  assert.deepEqual(evmChainsFor("metamask", app), app);
  assert.deepEqual(walletNetworks("metamask"), ["evm", "solana"]);
  assert.deepEqual(walletNetworks("metamask", [], "starknet"), ["starknet"]);
  for (const id of app) assert.equal(evmCovers("metamask", id), true, `MetaMask on ${id}`);
});

test("wallets that only do EVM say so, and limited-EVM wallets are not offered chains they refuse", () => {
  for (const id of ["rabby", "rainbow", "zerion", "walletconnect"]) assert.deepEqual(walletNetworks(id), ["evm"], id);
  for (const id of ["solflare"]) assert.deepEqual(walletNetworks(id), ["solana"], id);
  assert.deepEqual([...PHANTOM_EVM].sort((a, b) => a - b), [1, 137, 143, 8453]);
  for (const id of [5042, 4663, 56, 324]) assert.equal(evmCovers("phantom", id), false, `Phantom cannot sign on ${id}`);
  assert.equal(evmCovers("phantom", 8453), true);
  assert.deepEqual(walletNetworks("phantom"), ["evm", "solana", "sui"]);
  assert.deepEqual(walletNetworks("okx"), ["evm", "solana", "sui", "aptos", "starknet", "tron"]);
  // detection adds what the table lags on, never removes
  assert.deepEqual(walletNetworks("rabby", ["solana"]), ["evm", "solana"]);
  assert.equal(evmCovers("x:unknown", 5042), true, "an unknown EIP-3085 wallet is assumed to add networks");
});

test("detection hints map injected globals and legacy window.ethereum flags to the right brand", () => {
  const byGlobal = Object.fromEntries(INJECTED_HINTS.map((h) => [h.global, h.brand]));
  assert.equal(byGlobal.phantom, "phantom");
  assert.equal(byGlobal.okxwallet, "okx");
  assert.equal(byGlobal.bitkeep, "bitget");
  assert.equal(byGlobal.tronLink, "tronlink");
  assert.equal(byGlobal.freighterApi, "freighter");
  for (const h of INJECTED_HINTS) assert.ok(CATALOG.some((c) => c.id === h.brand), h.brand);
  assert.equal(brandFromEthFlags({ isMetaMask: true }), "metamask");
  assert.equal(brandFromEthFlags({ isMetaMask: true, isRabby: true }), "rabby", "Rabby also claims isMetaMask");
  assert.equal(brandFromEthFlags({ isMetaMask: true, isPhantom: true }), "phantom");
  assert.equal(brandFromEthFlags({ isOkxWallet: true, isMetaMask: true }), "okx");
  assert.equal(brandFromEthFlags({}), null);
  assert.equal(brandFromEthFlags(null), null);
});

test("Sui/Aptos/Starknet addresses are compared in one canonical form", () => {
  assert.equal(normalizeAddress("aptos", "0x1"), "0x" + "0".repeat(63) + "1");
  assert.equal(normalizeAddress("sui", "0x" + "A".repeat(64)), "0x" + "a".repeat(64));
  assert.equal(normalizeAddress("evm", ADDR.evm), ADDR.evm, "EVM checksum case is kept");
});

// Source-level guards: the wallet layer connects, it never signs, and it writes nothing but the
// record and the per-ecosystem "last wallet" names to storage.
const WALLET_LAYER = [
  "../lib/client/wallets/core.ts", "../lib/client/wallets/hub.ts", "../lib/client/wallets/adapters.ts", "../lib/client/wallets/useWallets.ts", "../lib/client/wallets/coverage.ts",
  "../components/wallet/WalletHost.tsx", "../components/wallet/WalletSheet.tsx", "../components/wallet/WalletButton.tsx",
  "../components/wallet/SuiHubBridge.tsx", "../components/wallet/AptosHubBridge.tsx",
].map((p) => [p, fs.readFileSync(new URL(p, import.meta.url), "utf8")]);

test("the wallet layer never signs or sends anything", () => {
  const SIGNING = /signTransaction\(|signAndSendTransaction\(|signMessage\(|signPersonalMessage\(|signAndSubmitTransaction\(|wallet_addInvokeTransaction|eth_sendTransaction|eth_sign|personal_sign|signTypedData|sendTransaction\(/;
  for (const [p, src] of WALLET_LAYER) {
    const code = src.replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(code, SIGNING, p);
    assert.doesNotMatch(code, /privateKey|secretKey|mnemonic|seedPhrase|fromSecretKey/i, p);
  }
});

test("the wallet layer stores only the record and the legacy last-wallet keys", () => {
  for (const [p, src] of WALLET_LAYER) {
    for (const m of src.matchAll(/(?:localStorage|ls)\.setItem\(([^,]+),/g)) {
      assert.match(m[1].trim(), /^(STORE_KEY|LEGACY_KEYS\.(solana|stellar|aptos|sui))$/, `${p}: ${m[1]}`);
    }
    // every storage touch sits behind try/catch (private mode, blocked storage)
    if (/localStorage/.test(src) && !p.endsWith("useWallets.ts")) assert.match(src, /try\s*\{[\s\S]*localStorage/, p);
  }
});

test("EVM connects once for every chain: no chainId at connect time", () => {
  const host = WALLET_LAYER.find(([p]) => p.endsWith("WalletHost.tsx"))[1];
  const calls = [...host.matchAll(/connectAsync\(\{([^}]*)\}\)/g)].map((m) => m[1]);
  assert.ok(calls.length >= 1);
  for (const c of calls) assert.doesNotMatch(c, /chainId/);
});
