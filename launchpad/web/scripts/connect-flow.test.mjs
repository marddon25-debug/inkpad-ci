// The simple connect path (lib/client/wallets/connectFlow.ts; owner 2026-11-11 "needs to be simple"): which network a
// page wants, one tap per wallet, the one-wallet auto connect, errors in words, phone hand-offs, the one auto switch.
import assert from "node:assert/strict";
import test from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const F = await import("../lib/client/wallets/connectFlow.ts");

const W = (id, nets, web = false) => ({ id, name: id, icon: "", web, networks: nets, entries: Object.fromEntries(nets.map((n) => [n, { net: n, key: `${id}:${n}`, name: id, icon: "" }])) });

test("the page's network: STARKPad Starknet, Solana / Sui / Aptos pages their own, everything else EVM", () => {
  assert.equal(F.preferredNetwork({ starkpad: true, chainKey: "arc-mainnet" }), "starknet");
  assert.equal(F.preferredNetwork({ chainKey: "arc-mainnet", kind: "evm" }), "evm");
  assert.equal(F.preferredNetwork({ chainKey: "elysium-mainnet" }), "evm");
  assert.equal(F.preferredNetwork({ chainKey: "solana-mainnet" }), "solana");
  assert.equal(F.preferredNetwork({ chainKey: "sui-mainnet", kind: "move" }), "sui");
  assert.equal(F.preferredNetwork({ chainKey: "aptos-mainnet", kind: "move" }), "aptos");
  assert.equal(F.preferredNetwork({}), "evm");
});

test("one tap: a multi-network wallet connects the page's network straight away; others keep a choice", () => {
  const phantom = W("phantom", ["evm", "solana"]);
  assert.equal(F.oneTapNetwork(phantom, null, "evm"), "evm");
  assert.equal(F.oneTapNetwork(phantom, null, "solana"), "solana");
  assert.equal(F.oneTapNetwork(phantom, null, null), null, "no page network and two choices: it asks");
  assert.equal(F.oneTapNetwork(W("mm", ["evm"]), null, "starknet"), "evm", "its only network");
  assert.equal(F.oneTapNetwork(phantom, "starknet", null), null, "filtered to a network it lacks");
  assert.deepEqual(F.choicesFor(phantom, null, "solana"), ["solana", "evm"], "the page's network first");
});

test("auto connect only with exactly ONE installed wallet that can connect it (WalletConnect never counts)", () => {
  const wc = W("walletconnect", ["evm"], true);
  const mm = W("metamask", ["evm"]);
  assert.equal(F.autoPick([mm, wc], null, "evm")?.g.id, "metamask");
  assert.equal(F.autoPick([mm, wc], null, "evm")?.net, "evm");
  assert.equal(F.autoPick([mm, W("rabby", ["evm"]), wc], null, "evm"), null, "two wallets: the visitor picks");
  assert.equal(F.autoPick([wc], null, "evm"), null, "only WalletConnect: a QR is the visitor's choice");
  assert.equal(F.autoPick([W("braavos", ["starknet"]), mm], "starknet", null)?.g.id, "braavos", "filtered: only wallets with that network count");
  assert.equal(F.autoPick([], null, "evm"), null);
});

test("errors in words with the next step", () => {
  assert.equal(F.classifyConnectError({ code: 4001, message: "User rejected the request." }), "declined");
  assert.equal(F.classifyConnectError({ code: -32002, message: "Request of type 'wallet_requestPermissions' already pending for origin." }), "pending");
  assert.equal(F.classifyConnectError(new Error("Wallet is locked")), "locked");
  assert.equal(F.classifyConnectError({ code: 4902, message: "Unrecognized chain ID" }), "unsupported");
  assert.equal(F.classifyConnectError({ cause: { code: 4001 } }), "declined", "wagmi wraps the wallet's code in cause");
  assert.equal(F.classifyConnectError(new Error("boom")), "other");
  assert.match(F.connectProblemText("declined", "MetaMask"), /You declined in MetaMask\. Tap Connect to try again\./);
  assert.match(F.connectProblemText("pending", "Rabby"), /Open Rabby and approve it there/);
  assert.match(F.connectProblemText("other", "X", "nope"), /X: nope/);
  for (const k of ["declined", "pending", "locked", "unsupported", "other"]) assert.ok(!/[—–]/.test(F.connectProblemText(k, "W")), "no long dashes in UI copy");
  assert.ok(F.NO_ANSWER_HINT_MS <= 10_000, "a silent wallet gets a hint within 10 s");
});

test("phone hand-offs reopen THIS page in the wallet app, per network", () => {
  const url = "https://unipad.club/launchpad/token/0xabc?chain=arc-mainnet";
  const evm = F.handoffsFor("evm").map((h) => h.name);
  assert.deepEqual(evm.slice(0, 3), ["MetaMask", "Phantom", "OKX Wallet"]);
  assert.ok(F.handoffsFor("solana").every((h) => h.nets.includes("solana")));
  for (const h of F.MOBILE_HANDOFF) {
    const l = h.link(url);
    assert.ok(l.startsWith("https://"), h.name);
    assert.ok(l.includes(encodeURIComponent(url)) || l.includes(url.replace(/^https:\/\//, "")) || l.includes(encodeURIComponent(encodeURIComponent(url))), `${h.name} carries the page`);
  }
});

test("one automatic chain switch per fresh EVM connect, and only for a while", () => {
  const now = 1_000_000;
  assert.equal(F.shouldAutoSwitch({ net: "evm", at: now - 1000 }, true, 0, now), true);
  assert.equal(F.shouldAutoSwitch({ net: "evm", at: now - 1000 }, true, now - 1000, now), false, "already done for this connect");
  assert.equal(F.shouldAutoSwitch({ net: "evm", at: now - 20_000 }, true, 0, now), false, "an old connect");
  assert.equal(F.shouldAutoSwitch({ net: "solana", at: now }, true, 0, now), false);
  assert.equal(F.shouldAutoSwitch({ net: "evm", at: now }, false, 0, now), false, "already on the right chain");
  assert.equal(F.shouldAutoSwitch(null, true, 0, now), false);
});

test("wiring: Connect buttons ask for the one-tap path; the sheet hides the long lists; nothing new gets signed", () => {
  const btn = readFileSync(new URL("../components/wallet/WalletButton.tsx", import.meta.url), "utf8");
  assert.ok(btn.includes('openWalletSheet({ view: "connect", prefer: pageNet, auto: true })'));
  assert.ok(btn.includes('openWalletSheet({ network, view: "connect", auto: true })'));
  const sheet = readFileSync(new URL("../components/wallet/WalletSheet.tsx", import.meta.url), "utf8");
  assert.ok(sheet.includes("autoPick(groups, filter, prefer)") && sheet.includes("data-more-wallets") && sheet.includes("data-which-chains"));
  assert.ok(sheet.includes("{!isMobile && toGet.map("), "no extension install list on phones");
  const ns = readFileSync(new URL("../components/NetworkSwitch.tsx", import.meta.url), "utf8");
  assert.ok(ns.includes("shouldAutoSwitch(jc, wrong, autoDoneAt, Date.now())"));
  const ad = readFileSync(new URL("../lib/client/wallets/adapters.ts", import.meta.url), "utf8");
  assert.ok(ad.includes("markJustConnected(net);") && ad.includes("connectProblemText(kind, g.name, errText(e))"));
  for (const src of [sheet, btn, ns]) assert.ok(!/signMessage|signTypedData|personal_sign|sendTransaction/.test(src), "connect never asks for a signature");
});
