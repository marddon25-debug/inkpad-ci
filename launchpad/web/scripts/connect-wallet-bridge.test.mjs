// Exercise the real EVM connect path (components/wallet/WalletHost.tsx, the shared wallet sheet's
// EVM adapter) and the in-page ConnectWallet with inert wallet hooks. No provider or network is
// loaded.
//
// What used to be pinned here per route ("the bridge connects without a chainId, StarkPad too,
// other routes connect onto the selected chain") is now ONE rule for every route: an EVM wallet
// is connected once, for every EVM chain, with no chainId and no switch prompt. Each write path
// switches (or adds) the chain it signs on, at signing time (lib/client/exec.ts and friends).
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import vm from "node:vm";
import { createRequire } from "node:module";
import React from "react";
import ts from "typescript";
import { brandFromEthFlags, catalogEntry } from "../lib/client/wallets/core.ts";

const require = createRequire(import.meta.url);
const compile = (rel) => ts.transpileModule(fs.readFileSync(new URL(rel, import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
}).outputText;

function hostHarness({ connected = false, connectors, ethereum = {} } = {}) {
  const state = { connected };
  const connections = []; const reports = []; let bridge = null; let detected = [];
  const slots = []; let cursor = 0; let effects = [];
  const changed = (old, next) => !old || !next || next.some((value, i) => !Object.is(value, old[i]));
  const react = { ...React,
    useState(initial) {
      const index = cursor++;
      if (!(index in slots)) slots[index] = typeof initial === "function" ? initial() : initial;
      return [slots[index], (value) => { slots[index] = typeof value === "function" ? value(slots[index]) : value; }];
    },
    useRef(initial) { const index = cursor++; return slots[index] ??= { current: initial }; },
    useMemo(calculate) { cursor++; return calculate(); },
    useEffect(effect, dependencies) {
      const index = cursor++;
      if (changed(slots[index], dependencies)) { slots[index] = dependencies; effects.push(effect); }
    },
  };
  const list = connectors ?? [
    { id: "io.metamask", uid: "u-mm", type: "injected", name: "MetaMask", icon: "data:mm" },
    { id: "injected", uid: "u-inj", type: "injected", name: "Injected" },
  ];
  const hub = { conns: {}, remembered: {}, restoring: [], sheet: { open: false, view: "connect", filter: null }, progress: null, values: null };
  const stubs = {
    react,
    "react/jsx-runtime": require("react/jsx-runtime"),
    "react-dom": { createPortal: (node) => node },
    // Only the three hooks the host may use: a switchChain / useSwitchChain here would be undefined.
    wagmi: {
      useAccount: () => ({ address: state.connected ? "0x1111111111111111111111111111111111111111" : undefined, connector: state.connected ? list[0] : undefined, status: state.connected ? "connected" : "disconnected" }),
      useConnect: () => ({ connectors: list, connectAsync: async (req) => { connections.push(req); return { accounts: ["0x1111111111111111111111111111111111111111"], chainId: 1 }; } }),
      useDisconnect: () => ({ disconnectAsync: async () => {} }),
    },
    "@/lib/client/starknetWallet": { useStarknetWallet: () => ({ conn: null, wallets: [], address: "" }) },
    "@/lib/client/wallets/adapters": { registerEvm: (b, l) => { bridge = b; detected = l; }, restoreAll: () => {} },
    "@/lib/client/wallets/hub": { doneRestoring: () => {}, report: (net, c) => reports.push([net, c]), setValues: () => {} },
    "@/lib/client/wallets/core": { walletBrand: (n) => n.toLowerCase(), brandFromEthFlags, catalogEntry, NETWORKS: ["evm", "solana", "sui", "aptos", "starknet", "near", "stellar", "tron"] },
    "@/lib/client/wallets/useWallets": { useHub: () => hub },
    "@/lib/basePath": { withBase: (p) => p },
    "@/lib/client/visibleInterval": { visiblePoll: () => () => {}, visibleInterval: () => 0 },
    "./WalletSheet": { WalletSheet: () => null },
    // The sheet is a lazy chunk (next/dynamic); the host's own logic is what these tests drive.
    "next/dynamic": () => () => null,
  };
  const mod = { exports: {} };
  const load = (id) => { assert.ok(Object.hasOwn(stubs, id), `Unexpected dependency: ${id}`); return stubs[id]; };
  vm.runInNewContext(`(function(require, module, exports) { ${compile("../components/wallet/WalletHost.tsx")}\n })`, {
    window: { ethereum, location: { href: "https://example.test/" } }, setTimeout: () => 0, clearTimeout: () => {}, setInterval: () => 0, clearInterval: () => {},
    fetch: () => Promise.reject(new Error("no network in tests")),
  })(load, mod, mod.exports);
  const h = {
    state, connections, reports,
    get bridge() { return bridge; }, get detected() { return detected; },
    render() { for (let i = 0; i < 4; i++) { cursor = 0; effects = []; mod.exports.WalletHost(); effects.forEach((e) => e()); } },
  };
  h.render();
  return h;
}

test("connecting an EVM wallet never names a chain, on any route (bridge, STARKPad, trading pages)", async () => {
  const h = hostHarness();
  assert.ok(h.bridge, "the host registers the EVM adapter");
  await h.bridge.connect("u-mm");
  assert.equal(h.connections.length, 1);
  assert.deepEqual(Object.keys(h.connections[0]), ["connector"], "connectAsync gets the connector and nothing else");
  assert.equal(h.connections[0].chainId, undefined);
});

test("EIP-6963 wallets are listed by name; the generic shim only when nothing announced itself", () => {
  const h = hostHarness();
  assert.deepEqual(h.detected.map((d) => d.name), ["MetaMask"]);
  assert.equal(h.detected[0].rdns, "io.metamask");
  const bare = hostHarness({ connectors: [{ id: "injected", uid: "u-inj", type: "injected", name: "Injected" }] });
  assert.deepEqual(bare.detected.map((d) => d.name), ["Browser wallet"], "window.ethereum without EIP-6963");
  // A legacy provider that did not announce itself is named by its own flags, most specific first.
  const rabby = hostHarness({ connectors: [{ id: "injected", uid: "u-inj", type: "injected", name: "Injected" }], ethereum: { isMetaMask: true, isRabby: true } });
  assert.deepEqual(rabby.detected.map((d) => d.name), ["Rabby"]);
});

test("a connected wagmi account is reported to the shared hub once for all EVM chains", () => {
  const h = hostHarness({ connected: true });
  const evm = h.reports.filter(([net]) => net === "evm");
  assert.ok(evm.length >= 1);
  assert.equal(evm.at(-1)[1].address, "0x1111111111111111111111111111111111111111");
  h.state.connected = false; h.render();
  assert.equal(h.reports.at(-1)[0], "evm");
  assert.equal(h.reports.at(-1)[1], null, "disconnect clears it");
});

test("the in-page ConnectWallet opens the shared sheet for EVM, and asks wagmi for nothing but the account", () => {
  const src = fs.readFileSync(new URL("../components/ConnectWallet.tsx", import.meta.url), "utf8");
  assert.doesNotMatch(src, /useSwitchChain|switchChain|useConnect\b|chainId/);
  const calls = [];
  const stubs = {
    "react/jsx-runtime": require("react/jsx-runtime"),
    wagmi: { useAccount: () => ({ isConnected: calls.connected ?? false }) },
    "./wallet/WalletButton": {
      ConnectNetworkButton: (p) => { calls.push(["connect", p.network]); return null; },
      WalletButton: () => { calls.push(["account"]); return null; },
    },
    "./wallet/WalletChainNote": { WalletChainNote: () => { calls.push(["note"]); return null; } },
    "./ChainProvider": { useChain: () => ({ chain: calls.chain ?? "arc-mainnet" }) },
    "@/lib/walletChains": { isWalletChain: (k) => ["arc-mainnet", "robinhood"].includes(k) },
  };
  const mod = { exports: {} };
  vm.runInNewContext(`(function(require, module, exports) { ${compile("../components/ConnectWallet.tsx")}\n })`, {})(
    (id) => { assert.ok(Object.hasOwn(stubs, id), `Unexpected dependency: ${id}`); return stubs[id]; }, mod, mod.exports);
  const el = mod.exports.ConnectWallet({});
  assert.equal(el.props.network, "evm");
  calls.connected = true;
  assert.equal(mod.exports.ConnectWallet({}).props.network, undefined, "connected: the shared account button");
  // a chain outside the wallet allowlist (lib/walletChains.ts) gets the note, never a connect button
  calls.chain = "base-mainnet";
  const note = mod.exports.ConnectWallet({});
  assert.equal(note.props.network, undefined);
  assert.equal(note.type.name ?? "", "WalletChainNote");
});
