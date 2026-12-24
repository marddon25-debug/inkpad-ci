// INK Launcher's bridge page in a real browser, CI only (GitHub Actions): money into Ink and out again, on two forks.
//
// The site and the fork of Ink are the ones ci/inkpad-e2e.mjs uses (127.0.0.1:3112 and :8641); a second fork, of Base, runs
// on :8651. Across's own contracts stand on both, so a transfer is really deposited on one fork and really paid out on the
// other. This file plays the parts that are missing there: the bridges' servers (their answers are written here, nothing is
// asked of the real ones), the one who pays out, and the nodes of all other networks (empty chains).
//
// What it proves, read on the chains and not on the page: the wallet is asked once, for exactly what the page shows; a
// transfer is "On its way" only after its receipt and "Arrived" only after the payment is on the other chain; it outlives a
// reload; a no in the wallet changes nothing; a worse price needs one more press; a receipt that cannot be read, or a wallet
// that gives no answer, is never "failed" and never sent twice; a route that fails on the chain, or would pay somebody else,
// never reaches the wallet; busy bridges heal by themselves; a coin is approved for exactly the amount; a list pays nobody twice.
//
// The wallet belongs to nobody (an address made out of a sentence): the forks move its money without a key. anvil's own
// published test wallets cannot be used here, the page refuses to send anything to them.
//
// Everything above main() is also run on the desk, against public nodes that only pretend (bridge/rehearse), so it keeps
// to what both have: a driver for the page, two chains to ask, and switches for what the bridges answer.
import { createRequire } from "node:module";
import fs from "node:fs";
const require = createRequire(`${process.cwd()}/package.json`);
const { decodeAbiParameters, decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodeFunctionResult, keccak256, numberToHex, padHex, parseAbi, parseAbiParameters, parseEther } = require("viem");

// addresses that belong to nobody
export const WHO = "0xE1264B8009EA92244bCF861ccBdaB28D81DB9369", OTHER = "0x6622295625D8EC9C050Af365574ec73727E90CF8", RELAYER = "0x0Ae4181B4Ab21d0eCE62Da78953BDd0F533FE06b";
export const PEOPLE = ["0x8B15a66E4a797864c1029FCE9cfe2E9B26A35b03", "0x6783736314feAd880eAb2B1e7c138bDB2c7D08Bb", "0x2A64CAE9aEDC74B7033157Df8A3969916E5e1bd0"];
export const INK = 57073, BASE = 8453;
const ZERO = `0x${"0".repeat(40)}`, WETH = "0x4200000000000000000000000000000000000006", MULTICALL = "0xca11bde05977b3631167028862be2a173976ca11";
export const USDC = { [BASE]: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", [INK]: "0x2D270e6886d130D724215A266106e6832161EAEd" };
/** Across: its pool on both chains, and its front contract (the same address on both). */
export const POOL = { [BASE]: "0x09aea4b2242abC8bb4BB78D537A67a245A7bEC64", [INK]: "0xeF684C38F94F48775959ECf2012D7E864ffb9dd4" }, FRONT = "0x97CCDBea4632140639aD5eA9b944aa034eb15fD4";
const DEPOSITED = "0x32ed1a409ef04c7b0227189c3a103dc5ac10e775a15b785dcc510201f7c25ad3"; // FundsDeposited
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase(), word = (a) => padHex(a, { size: 32 }), low = (w) => `0x${String(w).slice(-40)}`;

// ---- the wallet: MetaMask's manners, two networks (the second only after it was added), no key ------------------------------
// What the test may ask of it: window.__inkRejectAt = [2] says no to the second question; __inkLose = true sends the next one
// and then gives no proper answer, as a phone's wallet does that is closed too early; __inkQuiet = { me } or { net } moves it to
// another account or network without telling the page; __inkKeep = true refuses the next change of network. __inkAsked is
// what it was asked.
export const SHIM = ({ me, rpcs, first }) => {
  const subs = {}, KEY = "__inkBridgeTestWallet";
  let st = { on: false, net: first, knows: [first] };
  try { st = JSON.parse(localStorage.getItem(KEY)) ?? st; } catch { /* a new one */ }
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(st)); } catch { /* for this page only */ } };
  const emit = (ev, v) => (subs[ev] || []).slice().forEach((f) => { try { f(v); } catch { /* theirs */ } });
  const asked = (window.__inkAsked = []), added = (window.__inkAdded = []);
  const fail = (message, code) => Object.assign(new Error(message), { code });
  const fwd = async (method, params) => {
    const r = await (await fetch(rpcs[st.net], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: params ?? [] }) })).json();
    if (r.error) throw Object.assign(new Error(r.error.message), { code: r.error.code ?? -32603, data: r.error.data });
    return r.result;
  };
  const moveTo = (id) => { if (st.net === id) return; st.net = id; save(); emit("chainChanged", id); };
  const provider = {
    isMetaMask: true, _metamask: { isUnlocked: async () => true },
    on: (ev, f) => { (subs[ev] = subs[ev] || []).push(f); return provider; },
    removeListener: (ev, f) => { subs[ev] = (subs[ev] || []).filter((x) => x !== f); return provider; },
    request: async ({ method, params }) => {
      switch (method) {
        case "eth_accounts": return st.on ? [window.__inkQuiet?.me ?? me] : [];
        case "eth_requestAccounts": st.on = true; save(); setTimeout(() => emit("accountsChanged", [me]), 0); return [me];
        case "wallet_requestPermissions": st.on = true; save(); return [{ parentCapability: "eth_accounts" }];
        case "wallet_getPermissions": return st.on ? [{ parentCapability: "eth_accounts" }] : [];
        case "wallet_revokePermissions": st.on = false; save(); return null;
        case "eth_chainId": return window.__inkQuiet?.net ?? st.net;
        case "net_version": return String(parseInt(st.net, 16));
        case "wallet_switchEthereumChain": {
          const to = String(params?.[0]?.chainId).toLowerCase();
          if (window.__inkKeep) { window.__inkKeep = false; throw fail("User rejected the request.", 4001); }
          if (!st.knows.includes(to)) throw fail("Unrecognized chain ID", 4902);
          moveTo(to); return null;
        }
        case "wallet_addEthereumChain": {
          const c = params?.[0], id = String(c?.chainId).toLowerCase();
          added.push(c);
          if (!rpcs[id]) throw fail("This test wallet has no such network", -32602);
          st.knows = [...new Set([...st.knows, id])]; save(); moveTo(id); return null;
        }
        case "wallet_watchAsset": return true;
        case "eth_sendTransaction": {
          const t = params[0], n = asked.push({ net: parseInt(st.net, 16), from: t.from, to: t.to, data: t.data ?? t.input ?? "0x", value: t.value ?? "0x0", at: Date.now() });
          if (t.chainId && parseInt(t.chainId, 16) !== parseInt(st.net, 16)) throw fail(`a transaction for ${t.chainId} was asked for on ${st.net}`, -32000);
          if ((window.__inkRejectAt || []).includes(n)) throw fail("User rejected the request.", 4001);
          // (a wallet names the network's own fees. Left to itself the test's node tips several hundred times what Ink takes, and a
          // wallet that holds enough for hundreds of trades on Ink could not pay for one there)
          const fees = t.maxFeePerGas || t.gasPrice ? {} : await fwd("eth_getBlockByNumber", ["latest", false]).then((b) => (b?.baseFeePerGas ? { maxPriorityFeePerGas: "0xf4240", maxFeePerGas: `0x${(BigInt(b.baseFeePerGas) * 2n + 1_000_000n).toString(16)}` } : {}), () => ({}));
          const hash = await fwd("eth_sendTransaction", [{ ...t, ...fees, from: me }]);
          if (window.__inkLose) { window.__inkLose = false; throw fail("Request timed out", -32603); }
          return hash;
        }
        default: return fwd(method, params);
      }
    },
  };
  const info = { uuid: "ink-bridge-test-wallet", name: "MetaMask", rdns: "io.metamask", icon: "data:image/svg+xml;base64," + btoa('<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32"><rect width="32" height="32" fill="#f6851b"/></svg>') };
  const announce = () => window.dispatchEvent(new CustomEvent("eip6963:announceProvider", { detail: Object.freeze({ info, provider }) }));
  window.addEventListener("eip6963:requestProvider", announce);
  announce();
};

// ---- the bridges' servers ----------------------------------------------------------------------------------------------------
/** How the bridges answer at the moment. Across: "good" | "busy" | "none"; Relay, which never has a route here: "busy" | "none". `rate`: what arrives of 100,000. `old`: seconds its
 *  quote is behind the chain (its contract takes an hour at the most). `spoil`: so many of its next answers would pay somebody
 *  else. `silent`: networks whose nodes know no receipt. */
export const switches = () => ({ across: "good", relay: "busy", rate: 99_940n, old: 0, spoil: 0, status: new Map(), statusDown: false, silent: new Set(), quotes: 0 });

const NATIVE_ARGS = parseAbiParameters("address spokePool, address depositor, bytes32 recipient, address inputToken, uint256 inputAmount, bytes32 outputToken, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message");
const DEPOSIT_ARGS = parseAbiParameters("bytes32 depositor, bytes32 recipient, bytes32 inputToken, bytes32 outputToken, uint256 inputAmount, uint256 outputAmount, uint256 destinationChainId, bytes32 exclusiveRelayer, uint32 quoteTimestamp, uint32 fillDeadline, uint32 exclusivityParameter, bytes message");

/** Across's quote as it really looks (recorded 2026-12-22), made for this question: ETH to ETH, or USDC to USDC. `clock` = the
 *  time of the newest block on the chain it leaves. */
export function acrossQuote(S, q, clock) {
  S.quotes++;
  if (S.across === "busy") return { status: 429, body: { message: "Too many requests" } };
  const from = Number(q.get("originChainId")), to = Number(q.get("destinationChainId")), coin = q.get("inputToken"), get = q.get("outputToken"), amount = BigInt(q.get("amount") ?? 0), owner = q.get("depositor"), who = S.spoil > 0 ? RELAYER : q.get("recipient");
  const eth = same(coin, ZERO) && same(get, ZERO), usdc = same(coin, USDC[from]) && same(get, USDC[to]);
  if (S.across === "none" || !POOL[from] || !POOL[to] || !(eth || usdc)) return { status: 400, body: { type: "AcrossApiError", code: "ROUTE_NOT_ENABLED", status: 400, message: "Route is not enabled" } };
  if (S.spoil > 0) S.spoil--;
  // (the real one gives every question of about five minutes the same two times)
  const quoted = clock - (clock % 300) - 30 - S.old, deadline = quoted + 7_200;
  const out = (amount * S.rate) / 100_000n, tail = [out, BigInt(to), word("0x0"), quoted, deadline, 0, "0x"];
  const data = eth ? `0x609ea081${encodeAbiParameters(NATIVE_ARGS, [POOL[from], owner, word(who), WETH, amount, word(WETH), ...tail]).slice(2)}`
    : `0xad5425c6${encodeAbiParameters(DEPOSIT_ARGS, [word(owner), word(who), word(coin), word(get), amount, ...tail]).slice(2)}`;
  return { status: 200, body: { expectedOutputAmount: String(out), minOutputAmount: String(out), expectedFillTime: 2, quoteExpiryTimestamp: clock + 300, swapTx: { chainId: from, to: eth ? FRONT : POOL[from], data, ...(eth ? { value: String(amount) } : {}), gas: "0" }, fees: { total: { amountUsd: "0.02" } } } };
}
/** What a bridge's server answers to this address; null = not one of theirs. */
export async function bridgeAnswer(S, url, clockOf) {
  const u = new URL(url);
  if (u.host === "app.across.to") {
    if (u.pathname.endsWith("/swap/approval")) return acrossQuote(S, u.searchParams, await clockOf(Number(u.searchParams.get("originChainId"))));
    if (u.pathname.endsWith("/deposit/status")) {
      if (S.statusDown) return { status: 503, body: { message: "Service unavailable" } };
      const s = S.status.get(String(u.searchParams.get("depositTxnRef")).toLowerCase());
      return s ? { status: 200, body: s } : { status: 404, body: { error: "DepositNotFoundException", message: "Deposit not found given the provided constraints" } };
    }
    return { status: 404, body: {} };
  }
  // (the two others never have a route here: the page must not need them, nor say a word about it)
  if (u.host === "li.quest") return { status: 404, body: { message: "No available quotes for the requested transfer", code: 1002 } };
  if (u.host === "api.relay.link") return S.relay === "none" || S.across === "none" ? { status: 400, body: { message: "no routes found", errorCode: "NO_SWAP_ROUTES_FOUND" } } : { status: 429, body: { message: "Too many requests" } };
  return null;
}

// ---- the nodes of the networks that have no fork: empty chains ---------------------------------------------------------------
export const NODES = {
  1: ["ethereum-rpc.publicnode.com", "eth.drpc.org", "cloudflare-eth.com", "eth.merkle.io", "eth.llamarpc.com", "rpc.mevblocker.io", "mainnet.gateway.tenderly.co"], 10: ["mainnet.optimism.io", "optimism-rpc.publicnode.com", "optimism.drpc.org"], 56: ["bsc-dataseed.binance.org", "bsc-dataseed.bnbchain.org"], 130: ["mainnet.unichain.org", "unichain-rpc.publicnode.com"],
  137: ["polygon-bor-rpc.publicnode.com", "polygon.drpc.org"], 143: ["rpc.monad.xyz", "monad.gateway.tenderly.co", "rpc3.monad.xyz"], 324: ["mainnet.era.zksync.io", "zksync.drpc.org", "1rpc.io"], 480: ["worldchain-mainnet.g.alchemy.com", "worldchain.drpc.org"], 999: ["rpc.hyperliquid.xyz", "rpc.hypurrscan.io"], 4326: ["mainnet.megaeth.com", "megaeth.drpc.org"],
  4663: ["rpc.mainnet.chain.robinhood.com", "robinhood.drpc.org"], 8453: ["mainnet.base.org", "base-rpc.publicnode.com", "base.drpc.org", "base.gateway.tenderly.co"], 9745: ["rpc.plasma.to", "plasma.gateway.tenderly.co"], 42161: ["arb1.arbitrum.io", "arbitrum-one-rpc.publicnode.com", "arbitrum.drpc.org"], 43114: ["api.avax.network", "avalanche-c-chain-rpc.publicnode.com", "avalanche.drpc.org"], 59144: ["rpc.linea.build", "linea-rpc.publicnode.com"],
};
export const nodeOf = (host) => { const id = Object.keys(NODES).find((k) => NODES[k].includes(host)); return id ? Number(id) : null; };
const MANY = parseAbi(["struct Call { address target; bool allowFailure; bytes callData; }", "struct Result { bool success; bytes returnData; }", "function aggregate3(Call[] calls) payable returns (Result[] returnData)", "function getEthBalance(address) view returns (uint256)"]);
/** One answer of an empty chain. `holds`: what every wallet has of its own coin there. */
export function emptyChain(id, { method, params }, holds = 0n) {
  const now = Math.floor(Date.now() / 1000), height = numberToHex(Math.floor(now / 2)), nothing = word("0x0");
  switch (method) {
    case "eth_chainId": return numberToHex(id);
    case "eth_blockNumber": return height;
    case "eth_getBlockByNumber": return { number: height, timestamp: numberToHex(now), hash: word("0x1"), parentHash: word("0x2"), baseFeePerGas: "0x5f5e100", gasLimit: "0x1c9c380", gasUsed: "0x0", transactions: [], uncles: [], extraData: "0x", logsBloom: `0x${"0".repeat(512)}`, miner: ZERO, mixHash: nothing, nonce: "0x0000000000000000", receiptsRoot: nothing, sha3Uncles: nothing, size: "0x1", stateRoot: nothing, transactionsRoot: nothing, difficulty: "0x0" };
    case "eth_gasPrice": return "0x5f5e100";
    case "eth_maxPriorityFeePerGas": return "0x0";
    case "eth_getBalance": return numberToHex(holds);
    case "eth_getTransactionCount": return "0x0";
    case "eth_getCode": return "0x";
    case "eth_getLogs": return [];
    case "eth_call": {
      const t = params[0], data = t.data ?? t.input ?? "0x";
      if (!same(t.to, MULTICALL)) return nothing;
      const { functionName, args } = decodeFunctionData({ abi: MANY, data });
      if (functionName !== "aggregate3") return numberToHex(holds, { size: 32 });
      return encodeFunctionResult({ abi: MANY, functionName, result: args[0].map((c) => ({ success: true, returnData: numberToHex(c.callData.startsWith("0x4d2301cc") ? holds : 0n, { size: 32 }) })) });
    }
    default: return null;
  }
}

// ---- the two chains ----------------------------------------------------------------------------------------------------------
/** The transfers this wallet has really deposited on a chain since the test began, oldest first. */
export async function depositsOf(rpc, chain, since, who = WHO) {
  const l = await rpc(chain, "eth_getLogs", [{ address: POOL[chain], fromBlock: since, toBlock: "latest", topics: [DEPOSITED, null, null, word(who)] }]);
  return l.map((x) => {
    const [input, output, paid, out, quoted, deadline, exclusive, recipient, relayer, message] = decodeAbiParameters(parseAbiParameters("bytes32, bytes32, uint256, uint256, uint32, uint32, uint32, bytes32, bytes32, bytes"), x.data);
    return { hash: x.transactionHash.toLowerCase(), block: Number(x.blockNumber), from: chain, to: Number(x.topics[1]), id: BigInt(x.topics[2]), depositor: x.topics[3], recipient, who: low(recipient), input, output, paid, out, quoted, deadline, exclusive, relayer, message };
  });
}
const PAY = parseAbi(["struct Relay { bytes32 depositor; bytes32 recipient; bytes32 exclusiveRelayer; bytes32 inputToken; bytes32 outputToken; uint256 inputAmount; uint256 outputAmount; uint256 originChainId; uint256 depositId; uint32 fillDeadline; uint32 exclusivityDeadline; bytes message; }", "function fillRelay(Relay relayData, uint256 repaymentChainId, bytes32 repaymentAddress)", "function deposit() payable", "function approve(address, uint256) returns (bool)", "function balanceOf(address) view returns (uint256)"]);
const usdcSlot = (who) => keccak256(encodeAbiParameters([{ type: "address" }, { type: "uint256" }], [who, 9n]));
/** So many dollars for a wallet on a fork (USDC keeps its balances in the ninth place of its storage). */
export const giveUsdc = (rpc, chain, who, units) => rpc(chain, "anvil_setStorageAt", [USDC[chain], usdcSlot(who), numberToHex(units, { size: 32 })]);
/** What a relayer of Across does: pays the transfer out on the other chain, through Across's contract there. */
export async function payOut(rpc, d) {
  const send = async (tx) => {
    const hash = await rpc(d.to, "eth_sendTransaction", [{ from: RELAYER, gas: "0x7a120", ...tx }]);
    const r = await waitFor(() => rpc(d.to, "eth_getTransactionReceipt", [hash]), 30_000, "the relayer's transaction");
    if (r.status !== "0x1") throw new Error(`the relayer's transaction ${hash} failed on ${d.to}`);
    return hash;
  };
  const coin = low(d.output);
  if (same(coin, WETH)) await send({ to: WETH, value: numberToHex(d.out), data: encodeFunctionData({ abi: PAY, functionName: "deposit" }) }); else await giveUsdc(rpc, d.to, RELAYER, d.out);
  await send({ to: coin, data: encodeFunctionData({ abi: PAY, functionName: "approve", args: [POOL[d.to], d.out] }) });
  return send({ to: POOL[d.to], data: encodeFunctionData({ abi: PAY, functionName: "fillRelay", args: [{ depositor: d.depositor, recipient: d.recipient, exclusiveRelayer: d.relayer, inputToken: d.input, outputToken: d.output, inputAmount: d.paid, outputAmount: d.out, originChainId: BigInt(d.from), depositId: d.id, fillDeadline: d.deadline, exclusivityDeadline: d.exclusive, message: d.message }, BigInt(d.to), word(RELAYER)] }) });
}
/** What Across's server says about a transfer. */
export const statusOf = (d, more) => ({ status: "pending", originChainId: d.from, destinationChainId: d.to, depositId: String(d.id), depositTxHash: d.hash, depositTxnRef: d.hash, fillTx: null, fillTxnRef: null, depositRefundTxHash: null, depositRefundTxnRef: null, actionsSucceeded: null, ...more });

export const waitFor = async (fn, ms, what, more) => {
  const end = Date.now() + ms;
  let last;
  while (Date.now() < end) { try { last = await fn(); if (last) return last; } catch (e) { last = e; } await new Promise((r) => setTimeout(r, 250)); }
  const also = more ? await Promise.resolve().then(more).catch(() => "") : "";
  throw new Error(`timed out: ${what}${last instanceof Error ? ` (${last.message.slice(0, 160)})` : ""}${also ? `; ${also}` : ""}`);
};

/** What a visitor sees of a part of the page: its words, its value, whether it can be pressed. null = not on the page. */
export const PEEK = (sel) => {
  const e = [...document.querySelectorAll(sel)].find((x) => x.getClientRects().length);
  if (!e) return null;
  const at = {};
  for (const a of e.attributes) if (/^(data-|aria-|href)/.test(a.name)) at[a.name] = a.value;
  return { text: (e.innerText ?? e.textContent ?? "").replace(/\s+/g, " ").trim(), value: e.value, on: !e.disabled, at };
};

// ---- the steps ---------------------------------------------------------------------------------------------------------------
// p: go(query), reload(), peek(selector), press(selector), type(selector, text) key by key, paste(selector, text), run(function,
// argument) in the page. rpc(chain, method, params). connect(): through the site's own window.
export async function steps({ p, S, rpc, connect, check, log, section, shot, speed }) {
  const GO = "[data-ink-bridge-go]", AMOUNT = "[data-ink-bridge-amount]", MORE = "[data-ink-bridge-more]", SAY = ".ib-say";
  const text = async (sel) => (await p.peek(sel))?.text ?? "";
  const state = async () => `the button says "${await text(GO)}", under it "${await text(SAY)}", the transfer "${(await track())?.at ?? "-"}"`;
  const says = (re, ms = 60_000) => waitFor(async () => { const b = await p.peek(GO); return b && re.test(b.text) ? b : null; }, ms, `the button to say ${re}`, state);
  const track = async () => { const t = await p.peek("[data-ink-bridge-track]"); return t && { at: t.at["data-ink-bridge-track"], id: t.at["data-id"], text: t.text }; };
  const reaches = (at, ms = 60_000) => waitFor(async () => { const t = await track(); return t && [at].flat().includes(t.at) ? t : null; }, ms, `the transfer to be "${at}"`, state);
  const asked = () => p.run(() => window.__inkAsked.slice()), forget = () => p.run(() => { window.__inkAsked.length = 0; window.__inkRejectAt = []; });
  const count = async (chain) => Number(await rpc(chain, "eth_getTransactionCount", [WHO, "latest"])), eth = async (chain, who = WHO) => BigInt(await rpc(chain, "eth_getBalance", [who, "latest"]));
  const coins = async (chain, who) => BigInt(await rpc(chain, "eth_call", [{ to: USDC[chain], data: encodeFunctionData({ abi: PAY, functionName: "balanceOf", args: [who] }) }, "latest"]));
  const since = { [BASE]: await rpc(BASE, "eth_blockNumber"), [INK]: await rpc(INK, "eth_blockNumber") };
  const deposits = (chain) => depositsOf(rpc, chain, since[chain]), last = async (chain, amount) => (await deposits(chain)).filter((d) => d.paid === amount).at(-1);
  const bridgeSays = (d, more) => S.status.set(d.hash, statusOf(d, more));
  const land = async (d) => { const fill = await payOut(rpc, d); bridgeSays(d, { status: "filled", fillTx: fill, fillTxnRef: fill }); return fill; };
  const again = async (amount) => { if (await p.peek(MORE)) await p.press(MORE); await waitFor(() => p.peek(AMOUNT), 20_000, "the card again"); if (amount) await p.type(AMOUNT, amount); };
  /** The page from a link, with the card on it (a transfer whose end was seen has gone to the side by then). */
  const visit = async (q) => { await p.go(q); await waitFor(async () => (await p.peek(AMOUNT)) ?? (await p.peek(MORE)), 20_000, "the card"); await again(); };
  const part = (n) => (BigInt(n) * S.rate) / 100_000n;
  /** The one thing the wallet was asked: ETH, exactly this much, to this wallet, with exactly that much arriving. */
  const isExact = (a, { from, to, amount, out, who = WHO }) => {
    if (a.length !== 1) return `${a.length} questions`;
    const x = a[0];
    if (x.net !== from || !same(x.to, FRONT) || BigInt(x.value) !== amount || !x.data.startsWith("0x609ea081")) return `net ${x.net}, to ${x.to}, value ${x.value}, ${x.data.slice(0, 10)}`;
    const [pool, depositor, recipient, , paid, , arrives, dest] = decodeAbiParameters(NATIVE_ARGS, `0x${x.data.slice(10)}`);
    return same(pool, POOL[from]) && same(depositor, WHO) && same(low(recipient), who) && paid === amount && arrives === out && dest === BigInt(to) ? "" : `pool ${pool}, for ${low(recipient)}, ${paid} in, ${arrives} out, to ${dest}`;
  };

  await section("Opens", async () => {
    await p.go("");
    check((await text("[data-ink-bridge] h1")).startsWith("Bridge"), `Opens: the page is there ("${await text("[data-ink-bridge] h1")}")`);
    check((await text("[data-ink-bridge-refund]")) === "Most transfers arrive in seconds. One that is not filled is refunded, usually to your wallet on the chain you sent from; on some routes that takes about 2.5 hours.", "Opens: the sentence about refunds stands, word for word");
    const at = await waitFor(async () => { const q = await p.run(() => location.search.replace(/%3A/gi, ":")); return /[?&]from=/.test(q) && q; }, 20_000, "the pair in the address bar");
    check(/[?&]from=8453:ETH(&|$)/.test(at) && /[?&]to=57073:ETH(&|$)/.test(at), `Opens: on ETH from Base to Ink (${at})`);
    const t0 = Date.now();
    await p.type(AMOUNT, "0,05");
    check((await p.peek(AMOUNT)).value === "0.05", `Opens: a comma is a decimal sign ("0,05" became "${(await p.peek(AMOUNT)).value}")`);
    const heard = await waitFor(async () => { const m = /You receive ([\d.]+) ETH/.exec(await p.run(() => [...document.querySelectorAll("[data-ink-bridge-form] [role=status]")].map((e) => e.textContent).join(" | "))); return m && m[1]; }, 60_000, "what arrives", state);
    speed?.("bridge: amount typed to a figure", Date.now() - t0);
    check(Math.abs(Number(heard) - 0.04997) < 1e-6, `Opens: without a wallet it already says what arrives (${heard} ETH for 0.05)`);
    const b = await p.peek(GO);
    check(b.text === "Connect wallet" && b.on, `Opens: the button says what to do next ("${b.text}")`);
    await shot?.("bridge-open");
  });

  await section("Into Ink", async () => {
    await connect();
    const b = await says(/^Switch to /);
    check(b.text === "Switch to Base", `Into Ink: a wallet that stands on Ink is asked to change first ("${b.text}")`);
    await p.press(GO);
    await says(/^Bridge 0\.05 ETH$/);
    const added = await p.run(() => window.__inkAdded.slice());
    check(added.length === 1 && added[0].chainId === "0x2105" && added[0].chainName === "Base" && added[0].nativeCurrency?.symbol === "ETH" && /^https:/.test(added[0].rpcUrls?.[0] ?? "") && /basescan\.org/.test(String(added[0].blockExplorerUrls)), `Into Ink: a wallet that has never heard of Base is told how to reach it (${JSON.stringify(added).slice(0, 220)})`);
    check((await asked()).length === 0, "Into Ink: nothing was asked for money yet");
    // (the page says "-" until the chain has answered, never 0: looked at once, this failed in a run where Base took a moment longer)
    const held = await waitFor(async () => { const t = await text('[data-ink-bridge-held="from"]'); return /\d/.test(t) ? t : null; }, 20_000, "the balance on Base").catch(() => "-");
    check(/^(100|99\.9)/.test(held), `Into Ink: the balance on Base is beside the amount (${held} ETH)`);
    await shot?.("bridge-ready");
    const nonce = await count(BASE), before = await eth(INK), t0 = Date.now();
    await p.press(GO);
    const t = await reaches("crossing");
    speed?.("bridge: pressed to on its way", Date.now() - t0);
    check(await p.run(() => !!document.activeElement?.closest("[data-ink-bridge-track]")), "Into Ink: the keyboard goes on from the transfer's card");
    const wrong = isExact(await asked(), { from: BASE, to: INK, amount: parseEther("0.05"), out: part(parseEther("0.05")) });
    check(!wrong, `Into Ink: the wallet is asked once, for exactly 0.05 ETH to this wallet on Ink${wrong ? ` (${wrong})` : ""}`);
    check((await count(BASE)) === nonce + 1, "Into Ink: one transaction left the wallet");
    check(/On its way/.test(t.text) && !/Arrived, done/.test(await p.run(() => document.querySelector("[data-ink-bridge-track]").textContent)), `Into Ink: it is on its way, not arrived (${t.text.slice(0, 120)})`);
    await shot?.("bridge-on-its-way");
    await p.reload();
    const back = await reaches("crossing", 30_000);
    check(back.id === t.id, "Into Ink: a reload keeps the transfer on the page");
    const d = await last(BASE, parseEther("0.05"));
    bridgeSays(d, { status: "filled", fillTx: word("0xdead"), fillTxnRef: word("0xdead") });
    await new Promise((r) => setTimeout(r, 9_000));
    check((await track())?.at === "crossing", `Into Ink: the bridge's word alone is not "Arrived" (its payment is not on Ink): ${(await track())?.at}`);
    await land(d);
    const done = await reaches("arrived");
    check((await eth(INK)) === before + d.out, `Into Ink: "Arrived" after ${d.out} wei came in on Ink (${done.text.slice(0, 120)})`);
    check(!!(await p.peek(`[data-ink-bridge-track] a[href$="/launchpad/ink/terminal"], [data-ink-bridge-track] a[href$="/ink/terminal"]`)), "Into Ink: from there it goes on to trading");
    await shot?.("bridge-arrived");
  });

  await section("A no in the wallet", async () => {
    await again("0.04");
    await says(/^Bridge 0\.04 ETH$/);
    await forget();
    const nonce = await count(BASE), rows = await p.run(() => document.querySelectorAll("[data-ink-bridge-row]").length);
    await p.run(() => { window.__inkRejectAt = [1]; });
    await p.press(GO);
    const said = await waitFor(async () => { const t = await text(SAY); return /Cancelled/.test(t) ? t : null; }, 60_000, "the page to say so", state);
    const b = await says(/^Bridge 0\.04 ETH$/, 20_000);
    check(said === "Cancelled in your wallet. Nothing was sent." && b.on && !(await track()) && (await count(BASE)) === nonce && (await p.run(() => document.querySelectorAll("[data-ink-bridge-row]").length)) === rows, `A no in the wallet: nothing changed and the button is ready again ("${said}")`);
  });

  await section("A wallet that moved on", async () => {
    await forget();
    for (const [what, quiet] of [["account", { me: OTHER }], ["network", { net: numberToHex(INK) }]]) {
      await p.run((q) => { window.__inkQuiet = q; }, quiet);
      await p.press(GO);
      const said = await waitFor(async () => { const t = await text(SAY); return /Nothing was sent/.test(t) ? t : null; }, 60_000, "the page to say so", state);
      await p.run(() => { window.__inkQuiet = null; });
      check(said === "Your wallet is on another account or network. Nothing was sent." && (await asked()).length === 0 && !(await track()), `A wallet that moved on: to another ${what} without telling the page: it is not asked ("${said}")`);
      await says(/^Bridge 0\.04 ETH$/);
    }
  });

  await section("A worse price", async () => {
    await forget();
    S.rate = 98_000n; // (2% less than what stands on the page)
    await p.press(GO);
    const b = await says(/^Now /);
    check(b.text === "Now 0.0392 ETH. Bridge?" && (await asked()).length === 0, `A worse price: the new figure is shown first, the wallet is not asked ("${b.text}")`);
    await p.press(GO);
    await reaches("crossing");
    const wrong = isExact(await asked(), { from: BASE, to: INK, amount: parseEther("0.04"), out: parseEther("0.0392") });
    check(!wrong, `A worse price: one more press takes it, at the figure shown${wrong ? ` (${wrong})` : ""}`);
    S.rate = 99_940n;
    await land(await last(BASE, parseEther("0.04")));
    await reaches("arrived");
  });

  await section("A receipt that cannot be read", async () => {
    await again("0.03");
    await says(/^Bridge 0\.03 ETH$/);
    await forget();
    S.silent.add(BASE);
    await p.press(GO);
    const seen = new Set();
    await reaches("sent");
    for (let i = 0; i < 24; i++) { seen.add((await track())?.at); await new Promise((r) => setTimeout(r, 500)); }
    check([...seen].join() === "sent", `A receipt that cannot be read: "Sending" for 12 seconds, never failed (${[...seen].join(", ")})`);
    await again("0.03");
    const b = await says(/^Already on its way$/);
    check(!b.on && (await asked()).length === 1, "A receipt that cannot be read: the same transfer cannot be sent a second time");
    await p.type(AMOUNT, "0.031");
    check((await says(/^Bridge 0\.031 ETH$/)).on, "A receipt that cannot be read: another amount can go");
    await p.type(AMOUNT, "0.03");
    await says(/^Already on its way$/);
    S.silent.delete(BASE);
    await says(/^Bridge 0\.03 ETH$/, 90_000);
    check((await deposits(BASE)).filter((d) => d.paid === parseEther("0.03")).length === 1, "A receipt that cannot be read: once the node answers it is on its way, and one deposit is on the chain");
    await land(await last(BASE, parseEther("0.03")));
  });

  await section("No answer from the wallet", async () => {
    await p.type(AMOUNT, "0.02");
    await says(/^Bridge 0\.02 ETH$/);
    await forget();
    await p.run(() => { window.__inkLose = true; });
    await p.press(GO);
    const first = await reaches(["unknown", "sent", "crossing"]);
    check(!/failed|not sent/i.test(first.text), `No answer from the wallet: it is looked for, not called failed (${first.at}: ${first.text.slice(0, 100)})`);
    await reaches("crossing", 90_000);
    check((await deposits(BASE)).filter((d) => d.paid === parseEther("0.02")).length === 1 && (await asked()).length === 1, "No answer from the wallet: found on the chain by itself, sent once");
    await land(await last(BASE, parseEther("0.02")));
    await reaches("arrived");
  });

  await section("A route that fails on the chain", async () => {
    await again("0.06");
    await says(/^Bridge 0\.06 ETH$/);
    await forget();
    S.old = 18_000; S.relay = "none"; // (five hours behind: Across's own contract refuses it; and nobody else has a route)
    const nonce = await count(BASE);
    await p.press(GO);
    const said = await waitFor(async () => { const t = await text(SAY); return /Nothing was sent/.test(t) ? t : null; }, 60_000, "the page to say so", state);
    check(said === "No bridge took it just now. Nothing was sent." && (await asked()).length === 0 && (await count(BASE)) === nonce, `A route that fails on the chain: the wallet is never asked ("${said}")`);
    S.old = 0; S.relay = "busy";
    check((await says(/^Bridge 0\.06 ETH$/)).on, "A route that fails on the chain: the page is ready again");
  });

  await section("An answer for somebody else", async () => {
    const amount = parseEther("0.061");
    await again("0.061");
    await says(/^Bridge 0\.061 ETH$/);
    await forget();
    S.spoil = Infinity; S.relay = "none";
    await p.press(GO);
    const said = await waitFor(async () => { const t = await text(SAY); return /Nothing was sent/.test(t) ? t : null; }, 60_000, "the page to say so", state);
    check((await asked()).length === 0, `An answer for somebody else: the wallet never hears of it ("${said}")`);
    check((await text(GO)) === "Bridge 0.061 ETH", `An answer for somebody else: the good figure from before stays ("${await text(GO)}")`);
    // one of those among right ones: asked once more, and the right one is taken
    S.spoil = 1; S.relay = "busy";
    await p.press(GO);
    await reaches(["sent", "crossing"]);
    const wrong = isExact(await asked(), { from: BASE, to: INK, amount, out: part(amount) });
    check(!wrong, `An answer for somebody else: the next one is right and is taken, for this wallet${wrong ? ` (${wrong})` : ""}`);
    S.spoil = 0;
    await reaches("crossing");
    await land(await last(BASE, amount));
    await reaches("arrived");
  });

  await section("Busy bridges", async () => {
    S.across = "busy";
    await again("0.07");
    const b = await says(/^Bridges are busy/);
    check(b.on && b.text === "Bridges are busy. Try again", `Busy bridges: said as it is, not "no route" ("${b.text}")`);
    S.across = "good";
    await says(/^Bridge 0\.07 ETH$/, 60_000);
    check(true, "Busy bridges: it heals by itself, without a press");
    S.across = "none";
    await p.type(AMOUNT, "0.071");
    const n = await says(/^No route now/);
    S.across = "good";
    await says(/^Bridge 0\.071 ETH$/, 90_000);
    check(true, `Busy bridges: "${n.text}" heals by itself as well`);
    await p.type(AMOUNT, "5000");
    check(!(await says(/^Not enough ETH on Base$/)).on, "Busy bridges: more than the wallet holds is said, and cannot be pressed");
  });

  await section("Busy at the press", async () => {
    const amount = parseEther("0.072");
    await p.type(AMOUNT, "0.072");
    await says(/^Bridge 0\.072 ETH$/);
    await forget();
    S.across = "busy";
    await p.press(GO);
    const b = await says(/^Waiting for the bridge$/), OUT = ".ib-say button, .ib-peek button", way = await waitFor(async () => (await text(OUT)) || null, 10_000, "a way out", state);
    check(!b.on && way === "The bridge is busy. Asking again. Stop waiting" && !(await asked()).length, `Busy at the press: the page waits, says for what, and has a way out ("${b.text}", "${way}")`);
    await shot?.("bridge-busy");
    await p.press(OUT);
    const free = await says(/^Bridge 0\.072 ETH$/, 10_000);
    check(free.on && !(await asked()).length && !(await track()), "Busy at the press: \"Stop waiting\" gives the button back, and the wallet was asked for nothing");
    await p.press(GO);
    await says(/^Waiting for the bridge$/);
    S.across = "good";
    await reaches(["sent", "crossing"]);
    const wrong = isExact(await asked(), { from: BASE, to: INK, amount, out: part(amount) });
    check(!wrong, `Busy at the press: once a bridge answers it goes on by itself, asked once, for exactly 0.072 ETH${wrong ? ` (${wrong})` : ""}`);
    await reaches("crossing");
    await land(await last(BASE, amount));
    await reaches("arrived");
  });

  await section("A transfer that loses money", async () => {
    const LOST = "[data-ink-lost]", nonce = await count(BASE);
    S.rate = 80_000n;
    await again("0.073");
    await says(/^Bridge 0\.073 ETH$/);
    const note = await waitFor(() => p.peek(LOST), 20_000, "a word about it", state);
    check(note.at["data-ink-lost"] === "ask" && /about 20%|You send \$[\d,.]+ and get about \$[\d,.]+ worth/.test(note.text), `A transfer that loses money: a fifth of it, and the page says so ("${note.text}")`);
    await forget();
    await p.press(GO);
    const b = await says(/^Bridge anyway, lose about 20%$/);
    check(b.on && !(await asked()).length && !(await track()), `A transfer that loses money: the first press only names it ("${b.text}")`);
    await shot?.("bridge-loses");
    S.rate = 40_000n;
    await p.type(AMOUNT, "0.074");
    const c = await says(/^This transfer is blocked$/);
    check(!c.on && (await p.peek(LOST))?.at["data-ink-lost"] === "stop" && (await count(BASE)) === nonce, `A transfer that loses money: more than half of it, and there is nothing to press ("${await text(LOST)}")`);
    S.rate = 99_940n;
    await p.type(AMOUNT, "0.075");
    await says(/^Bridge 0\.075 ETH$/);
    check(!(await p.peek(LOST)), "A transfer that loses money: a good price says nothing of the kind");
  });

  await section("USDC", async () => {
    await visit("?from=8453:USDC&to=57073:USDC");
    await p.type(AMOUNT, "10");
    await says(/^Approve USDC$/);
    await forget();
    await p.press(GO);
    await says(/^Bridge 10 USDC$/, 90_000);
    const a = await asked(), want = encodeFunctionData({ abi: PAY, functionName: "approve", args: [POOL[BASE], 10_000_000n] });
    check(a.length === 1 && same(a[0].to, USDC[BASE]) && same(a[0].data, want) && BigInt(a[0].value) === 0n, `USDC: the wallet is asked to allow exactly 10 USDC, to Across's pool and nobody else (${a.length} asked, ${a[0]?.data?.slice(0, 10)})`);
    check((await text(SAY)) === "USDC approved, only this amount.", `USDC: the page says so ("${await text(SAY)}")`);
    await forget();
    await p.press(GO);
    await reaches("crossing");
    const x = await asked(), d = await last(BASE, 10_000_000n);
    check(x.length === 1 && same(x[0].to, POOL[BASE]) && BigInt(x[0].value) === 0n && d?.paid === 10_000_000n && d.out === part(10_000_000n) && same(d.who, WHO), "USDC: exactly 10 USDC left, no ETH with it, to this wallet on Ink");
    bridgeSays(d, { status: "expired" });
    const back = await reaches("refunding");
    check(/Coming back/.test(back.text), `USDC: one that is not filled is "Coming back" (${back.text.slice(0, 120)})`);
    await shot?.("bridge-coming-back");
    bridgeSays(d, { status: "refunded", depositRefundTxHash: d.hash, depositRefundTxnRef: d.hash });
    check(/Refunded/.test((await reaches("refunded")).text), "USDC: and then \"Refunded\"");
  });

  await section("Several wallets", async () => {
    await p.go("?from=8453:ETH&to=57073:ETH");
    check(!!(await waitFor(() => p.peek(AMOUNT), 20_000, "the card")), "Several wallets: a transfer whose end was seen does not stand in the way of the next one");
    await p.press('[data-ink-bridge-who="many"]');
    await waitFor(() => p.peek("#ib-list"), 30_000, "the list");
    await p.paste("#ib-list", `${PEOPLE[0]} 0.01\n${USDC[INK]} 0.02`);
    const coinSay = await waitFor(async () => { const t = await text("#ib-list-say"); return /contract/.test(t) ? t : null; }, 40_000, "the coin's own address in the list to be found out", state);
    check(/^Line 2: a coin's contract, not a wallet\.$/.test(coinSay) && !(await p.peek(GO)).on, `Several wallets: a coin's own address in the list is refused, nothing can be sent ("${coinSay}", "${await text(GO)}")`);
    await p.paste("#ib-list", `${PEOPLE[0]} 12,50`);
    await says(/^Send to 1 wallet$/, 90_000);
    check(/Still to send 12\.5 ETH/.test(await text(".ib-facts")), `Several wallets: "12,50" is twelve and a half, not 1,250 (${(await text(".ib-facts")).slice(0, 60)})`);
    await p.paste("#ib-list", `${PEOPLE[0]} 0.01\n${PEOPLE[1]}, 0.011\n${PEOPLE[2]}\t0,012`);
    await says(/^Send to 3 wallets$/, 90_000);
    await forget();
    const rows = () => p.run(() => [...document.querySelectorAll("li[data-row]")].map((e) => e.dataset.row)), paid = async () => { const all = await deposits(BASE); return PEOPLE.map((x) => all.filter((d) => same(d.who, x)).map((d) => d.paid)); };
    await p.run(() => { window.__inkRejectAt = [2]; });
    await p.press(GO);
    const b = await says(/^Go on with /, 120_000);
    check(b.text === "Go on with 2 left" && (await asked()).length === 2 && (await rows())[1] === "left" && /The rest was not sent/.test(await text(SAY)), `Several wallets: a no stops the list, nobody after it is asked for ("${b.text}", "${await text(SAY)}", ${(await rows()).join(" ")})`);
    await shot?.("bridge-several-stopped");
    await p.reload();
    await says(/^Go on with 2 left$/, 90_000);
    await forget();
    await p.press(GO);
    await says(/^New list$/, 180_000);
    const got = await waitFor(async () => { const x = await paid(); return x.every((l) => l.length) && x; }, 60_000, "three deposits on the chain", async () => JSON.stringify((await paid()).map((l) => l.map(String))));
    check((await asked()).length === 2 && got.map((x) => x.join()).join(" ") === [parseEther("0.01"), parseEther("0.011"), parseEther("0.012")].join(" "), `Several wallets: after a reload it goes on where it stopped; each of the three was paid once, its own amount (${got.map((x) => x.join("+") || "-").join(" ")})`);
    for (const d of (await deposits(BASE)).filter((x) => PEOPLE.some((q) => same(q, x.who)))) await land(d);
    await waitFor(async () => (await rows()).every((r) => r === "arrived"), 90_000, "all three to have arrived", async () => (await rows()).join(" "));
    check((await Promise.all(PEOPLE.map((x) => eth(INK, x)))).every((v, i) => v === part(parseEther(["0.01", "0.011", "0.012"][i]))), "Several wallets: all three have it on Ink");
    await shot?.("bridge-several-arrived");
    await p.press(GO);
    await waitFor(async () => (await p.peek("#ib-list"))?.value === "", 10_000, "an empty list");
    await p.press('[data-ink-bridge-who="me"]');
  });

  await section("Out of Ink", async () => {
    await visit("?from=57073:ETH&to=8453:ETH");
    await p.type(AMOUNT, "0.08");
    await says(/^Switch to Ink$/);
    await p.run(() => { window.__inkKeep = true; });
    await p.press(GO);
    const kept = await waitFor(async () => { const t = await text(SAY); return /Nothing was sent/.test(t) ? t : null; }, 60_000, "the page to say so", state);
    check(kept === "You kept your network. Nothing was sent." && (await says(/^Switch to Ink$/)).on, `Out of Ink: a no to the change of network changes nothing ("${kept}")`);
    await p.press(GO);
    await says(/^Bridge 0\.08 ETH$/);
    await forget();
    const before = await eth(BASE);
    await p.press(GO);
    await reaches("crossing");
    const wrong = isExact(await asked(), { from: INK, to: BASE, amount: parseEther("0.08"), out: part(parseEther("0.08")) });
    check(!wrong, `Out of Ink: the wallet is asked once, for exactly 0.08 ETH to this wallet on Base${wrong ? ` (${wrong})` : ""}`);
    S.statusDown = true; // (Across's server is out: its contract on Base says it as well)
    const d = await last(INK, parseEther("0.08"));
    await payOut(rpc, d);
    await reaches("arrived", 120_000);
    check((await eth(BASE)) === before + d.out, "Out of Ink: arrived on Base, found on the chain while the bridge's own server was out");
    S.statusDown = false;
  });

  await section("History", async () => {
    await p.press("[data-ink-bridge-past]");
    await waitFor(() => p.peek("[data-ink-bridge-history]"), 30_000, "the history");
    const rows = await p.run(() => [...document.querySelectorAll("[data-ink-bridge-history] [data-ink-bridge-row]")].map((e) => e.getAttribute("data-ink-bridge-row")));
    check(rows.length === 11 && rows.filter((r) => r === "arrived").length === 10 && rows.includes("refunded"), `History: all eleven transfers, ten arrived and one refunded (${rows.join(" ")})`);
    check((await p.peek("[data-ink-bridge-past]")).at["aria-pressed"] === "true", "History: its button is lit");
    if (!(await p.peek("[data-ink-bridge-older] + *"))) await p.press("[data-ink-bridge-older]");
    await shot?.("bridge-history");
    await p.press("[data-ink-bridge-history] [data-ink-bridge-row]");
    check((await waitFor(track, 10_000, "one of them")).at === "arrived", "History: a row opens its transfer");
    await p.press(MORE);
  });

  await section("Networks and coins", async () => {
    await p.press("button[data-ink-bridge-net]");
    await waitFor(() => p.peek('[data-net="1"]'), 20_000, "the networks");
    const nets = await p.run(() => [...document.querySelectorAll("[data-net]")].map((e) => e.getAttribute("data-net")));
    check(["1", "10", "42161", "8453", "130", "137", "56", "solana"].every((x) => nets.includes(x)) && nets.length >= 17, `Networks: ${nets.length} to choose from (${nets.join(" ")})`);
    await p.press('[data-net="42161"]');
    await waitFor(async () => /42161/.test(await p.run(() => location.search)), 10_000, "Arbitrum in the address bar");
    await p.press('button[data-ink-bridge-coin]');
    await waitFor(() => p.peek("[data-coins]"), 20_000, "the coins");
    await shot?.("bridge-coins");
    await p.run(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await waitFor(async () => !(await p.peek("[data-coins]")), 10_000, "Escape closes the window");
    await p.press("button[data-ink-bridge-net]");
    await waitFor(() => p.peek('[data-net="solana"]'), 20_000, "Solana in the list");
    await p.press('[data-net="solana"]');
    await waitFor(() => p.peek('[data-ink-bridge="solana"]'), 30_000, "the way from Solana");
    check(true, "Networks: the way from Solana is still there");
    await shot?.("bridge-solana");
  });
}

// ---- on the build machine ----------------------------------------------------------------------------------------------------
async function main() {
  const { chromium } = require("playwright");
  const APP = process.env.APP_URL || "http://127.0.0.1:3112", SITE = `${APP}/launchpad`, SHOTS = process.env.SHOTS || "/tmp/shots";
  const RPCS = { [INK]: process.env.INK_FORK_RPC || "http://127.0.0.1:8641", [BASE]: process.env.BASE_FORK_RPC || "http://127.0.0.1:8651" };
  fs.mkdirSync(SHOTS, { recursive: true });
  const LOG = `${process.env.RUNNER_TEMP || "/tmp"}/bridge-e2e.log`, log = (...a) => { const l = a.join(" "); console.log(l); fs.appendFileSync(LOG, `${l}\n`); };
  let failures = 0;
  const check = (ok, what) => { log(`${ok ? "PASS" : "FAIL"} ${what}`); if (!ok) failures++; };
  const rpc = async (chain, method, params = []) => {
    const r = await (await fetch(RPCS[chain], { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) })).json();
    if (r.error) throw new Error(`${method} on ${chain}: ${r.error.message}`);
    return r.result;
  };
  // (whatever stands at these addresses on the real chains is taken away on the forks: only the wallet's money is there)
  for (const chain of [INK, BASE]) {
    for (const a of [WHO, RELAYER]) await rpc(chain, "anvil_impersonateAccount", [a]);
    // (a block of its own first: the time on the fork is the time now, and what is looked for later starts after it)
    await rpc(chain, "evm_mine", []);
    for (const a of [WHO, OTHER, RELAYER, ...PEOPLE]) { await rpc(chain, "anvil_setCode", [a, "0x"]); await rpc(chain, "anvil_setBalance", [a, same(a, WHO) || same(a, RELAYER) ? "0x56bc75e2d63100000" : "0x0"]); }
  }
  await giveUsdc(rpc, BASE, WHO, 250_000_000n);

  const S = switches(), browser = await chromium.launch(), first = await rpc(BASE, "eth_blockNumber");
  const clockOf = async (chain) => (RPCS[chain] ? Number((await rpc(chain, "eth_getBlockByNumber", ["latest", false])).timestamp) : Math.floor(Date.now() / 1000));
  /** A browser of its own: the wallet in it, the bridges and all nodes but the two forks played. */
  const visitor = async (opts, { me, holds = {} }) => {
    const ctx = await browser.newContext({ serviceWorkers: "block", ...opts });
    await ctx.addInitScript(SHIM, { me, first: "0xdef1", rpcs: { "0xdef1": RPCS[INK], "0x2105": RPCS[BASE] } });
    const give = (route, status, body) => route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: typeof body === "string" ? body : JSON.stringify(body) }).catch(() => {});
    await ctx.route((u) => ["app.across.to", "li.quest", "api.relay.link"].includes(u.host), async (route) => { const a = await bridgeAnswer(S, route.request().url(), clockOf).catch((e) => ({ status: 500, body: { message: String(e.message) } })); return give(route, a.status, a.body); });
    // (the site's own way to Relay, for a visitor whose address has had its share: it has none left either)
    await ctx.route((u) => u.pathname.endsWith("/api/ink-bridge"), (route) => give(route, 200, { status: 429, body: null }));
    // (the wallet window asks for the balance of every token on Ink in one question: hundreds of contracts, which the copy of Ink would
    // have to fetch one by one. This wallet holds none of them)
    await ctx.route((u) => u.href.startsWith(RPCS[INK]), (route) => (/"method":"eth_call","params":\[\{"data":"0x6370a0823160e01b/.test((route.request().postData() ?? "").slice(0, 200)) ? give(route, 200, { jsonrpc: "2.0", id: JSON.parse(route.request().postData()).id, result: "0x" }) : route.fallback()));
    await ctx.route((u) => nodeOf(u.host) !== null, async (route) => {
      const chain = nodeOf(new URL(route.request().url()).host), said = route.request().postData() ?? "";
      if (S.silent.has(chain) && /eth_getTransactionReceipt|eth_getTransactionByHash/.test(said)) return give(route, 503, "{}");
      if (chain === BASE) return give(route, 200, await (await fetch(RPCS[BASE], { method: "POST", headers: { "content-type": "application/json" }, body: said })).text().catch(() => "{}"));
      const q = JSON.parse(said || "{}"), one = (x) => ({ jsonrpc: "2.0", id: x.id, result: emptyChain(chain, x, holds[chain]) });
      return give(route, 200, Array.isArray(q) ? q.map(one) : one(q));
    });
    return ctx;
  };
  const driver = (page) => ({
    async go(q) {
      await page.goto(`${SITE}/ink/bridge${q}`, { waitUntil: "domcontentloaded" });
      await this.awake();
    },
    async reload() { await page.reload({ waitUntil: "domcontentloaded" }); await this.awake(); },
    // (the server's picture takes no clicks: the page is used once its scripts run)
    awake: () => page.waitForFunction(() => { const b = document.querySelector("[data-ink-bridge] button"); return !!b && Object.keys(b).some((k) => k.startsWith("__reactProps")); }, null, { timeout: 90_000 }),
    peek: (sel) => page.evaluate(PEEK, sel),
    run: (f, a) => page.evaluate(f, a),
    press: (sel) => page.locator(sel).locator("visible=true").first().click({ timeout: 30_000 }),
    async type(sel, v) { await page.locator(sel).first().click({ timeout: 30_000 }); await page.keyboard.press("ControlOrMeta+A"); await page.keyboard.press("Delete"); await page.keyboard.type(v, { delay: 15 }); },
    paste: (sel, v) => page.locator(sel).fill(v),
  });

  const ctx = await visitor({ viewport: { width: 1280, height: 900 } }, { me: WHO }), page = await ctx.newPage(), errors = [];
  page.on("pageerror", (e) => errors.push(String(e)));
  const outside = new Map();
  page.on("request", (r) => { const u = new URL(r.url()); if (/^https?:$/.test(u.protocol) && !/^(127\.0\.0\.1|localhost)$/.test(u.hostname) && nodeOf(u.host) === null && !["app.across.to", "li.quest", "api.relay.link"].includes(u.host)) outside.set(u.host, (outside.get(u.host) ?? 0) + 1); });
  const section = async (name, fn) => {
    log(`-- ${name}`);
    try { await fn(); } catch (e) {
      check(false, `${name}: ${String(e?.message ?? e).split("\n")[0].slice(0, 500)}`);
      await page.screenshot({ path: `${SHOTS}/fail-bridge-${name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.png`, fullPage: true }).catch(() => {});
      log(`NOTE ${name}: ${(await page.evaluate(() => (document.querySelector("[data-ink-bridge]") ?? document.body).innerText).catch(() => "")).replace(/\s+/g, " ").slice(0, 700)}`);
      // (what the page wrote down, and what the chain holds: which transfer was taken for which)
      const kept = await page.evaluate(() => JSON.parse(localStorage.getItem("inklauncher:bridge:v1") ?? "[]").map((s) => [s.amount, s.at, `number ${String(s.hash).slice(0, 12)}`, `mark ${s.mark}`, `from block ${s.block}`, `count ${s.nonce}`, `paid by ${String(s.fill).slice(0, 12)}`].join(" "))).catch((x) => [String(x)]);
      for (const l of kept) log(`NOTE   the page: ${l}`);
      for (const d of await depositsOf(rpc, BASE, first).catch(() => [])) log(`NOTE   Base: ${d.paid} to ${d.to}, number ${d.hash.slice(0, 12)}, block ${d.block}, times ${d.quoted.toString(16)} ${d.deadline.toString(16)}, status ${S.status.get(d.hash)?.status ?? "-"}`);
    }
  };
  // The header shows one Connect button; the window connects by itself when exactly one wallet fits, else it lists them.
  const connect = async () => {
    const off = page.locator('button[aria-label="Connect wallet"]:visible'), pick = page.getByRole("button", { name: /MetaMask/ }).first();
    if (await page.locator('[data-ink-bridge-go="connect"]').count()) await page.locator("[data-ink-bridge-go]").first().click(); else await off.first().click();
    await waitFor(async () => {
      if (!(await page.locator('[data-ink-bridge-go="connect"]').count())) return true;
      if (await pick.isVisible().catch(() => false)) await pick.click({ timeout: 5_000 }).catch(() => {});
      return false;
    }, 60_000, "the wallet to be connected");
    await waitFor(async () => !(await page.locator("[data-ink-wallet-sheet]").count()), 20_000, "the wallet window to close");
  };
  const shot = async (name) => { for (const [label, vp] of [["mobile", { width: 390, height: 844 }], ["desktop", { width: 1280, height: 900 }]]) { await page.setViewportSize(vp); await page.waitForTimeout(400); await page.screenshot({ path: `${SHOTS}/${name}-${label}.png`, fullPage: true }).catch(() => {}); } };
  await steps({ p: driver(page), S, rpc, connect, check, log, section, shot, speed: (what, ms) => log(`SPEED ${what}: ${Math.round(ms)} ms`) });

  // (names spelled in pieces: they must not be written out anywhere, this file included)
  await section("Names", async () => {
    const others = new RegExp(`\\b(${["Uni", "STARK", "ZK", "Elys", "ARC"].map((x) => `${x}${"Pad"}`).join("|")})\\b`);
    await page.goto(`${SITE}/ink/bridge`, { waitUntil: "networkidle" }).catch(() => {}); // (prices are asked again and again: it may never be quite still)
    const own = await page.evaluate(() => document.querySelector("[data-ink-bridge]").innerText);
    const said = await page.evaluate(() => [document.body.innerText, document.title, ...[...document.querySelectorAll("meta[content]")].map((e) => e.content), ...[...document.querySelectorAll("[aria-label],[title],[alt],[placeholder]")].flatMap((e) => ["aria-label", "title", "alt", "placeholder"].map((k) => e.getAttribute(k) ?? ""))].join("\n"));
    check(!others.test(said) && /INK\s*Launcher/.test(said), `Names: only this site's own${others.test(said) ? ` (found "${others.exec(said)[0]}")` : ""}`);
    check(!/private key|wallet keys/i.test(said), "Names: nobody is asked for a key");
    // (only the bridge's own words: the bar above it carries names people gave their tokens)
    check(!/\p{Extended_Pictographic}/u.test(own.replace(/[\u2190-\u21ff\u2122\u00a9\u00ae]/g, "")), "Names: no emoji");
  });

  await section("Phones", async () => {
    for (const [width, height] of [[390, 844], [360, 780], [320, 568]]) {
      const c = await visitor({ viewport: { width, height }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 }, { me: WHO });
      try {
        const pg = await c.newPage(), d = driver(pg);
        await d.go("");
        await pg.locator("[data-ink-bridge-amount]").tap();
        await pg.keyboard.type("0,05");
        await waitFor(async () => /^Connect wallet$/.test((await d.peek("[data-ink-bridge-go]"))?.text ?? "") && /You receive/.test(await pg.evaluate(() => [...document.querySelectorAll("[data-ink-bridge-form] [role=status]")].map((e) => e.textContent).join(" "))), 60_000, "a figure on the phone");
        await pg.keyboard.press("Enter");
        await pg.waitForTimeout(700);
        const look = await pg.evaluate(() => {
          const W = document.documentElement.clientWidth, H = innerHeight, out = [], thin = [];
          for (const e of document.querySelectorAll("[data-ink-bridge] *")) {
            const r = e.getBoundingClientRect();
            if (!r.width || !r.height || getComputedStyle(e).pointerEvents === "none" || e.closest(".sr-only")) continue;
            if (r.right > W + 1 || r.left < -1) out.push(`${e.tagName.toLowerCase()}.${String(e.className?.baseVal ?? e.className).split(" ")[0]} ${Math.round(r.left)}..${Math.round(r.right)}`);
            if (e.matches("button, a[href], input:not([type=checkbox]), textarea") && e.offsetHeight < 39.5) thin.push(`${(e.getAttribute("aria-label") || e.textContent || "").trim().slice(0, 24)} ${e.offsetHeight}`);
          }
          const go = document.querySelector("[data-ink-bridge-go]").getBoundingClientRect();
          return { wide: document.documentElement.scrollWidth - W, out: out.slice(0, 4), thin: thin.slice(0, 4), go: go.top >= 0 && go.bottom <= H, value: document.querySelector("[data-ink-bridge-amount]").value };
        });
        check(look.wide <= 0 && !look.out.length, `Phones: nothing sticks out at ${width} px (${look.out.join(" | ") || "clean"})`);
        check(!look.thin.length, `Phones: everything is big enough for a finger at ${width} px (${look.thin.join(" | ") || "nothing under 40 px"})`);
        check(look.go && look.value === "0.05", `Phones: at ${width} px the button is on the screen without scrolling, the comma was read (${look.value})`);
        await pg.screenshot({ path: `${SHOTS}/bridge-phone-${width}.png`, fullPage: true }).catch(() => {});
      } finally { await c.close(); }
    }
  });

  await section("Money elsewhere", async () => {
    const c = await visitor({ viewport: { width: 1280, height: 900 } }, { me: OTHER, holds: { 10: parseEther("1.5") } });
    try {
      const pg = await c.newPage(), d = driver(pg);
      await d.go("");
      await pg.locator("[data-ink-bridge-go]").first().click();
      const pick = pg.getByRole("button", { name: /MetaMask/ }).first();
      await waitFor(async () => { if (await pick.isVisible().catch(() => false)) await pick.click({ timeout: 5_000 }).catch(() => {}); return /[?&]from=10(:|%3A)ETH/.test(pg.url()); }, 60_000, "OP Mainnet to be chosen");
      check(/1\.5/.test(await waitFor(async () => { const t = (await d.peek('[data-ink-bridge-held="from"]'))?.text ?? ""; return /\d/.test(t) ? t : null; }, 20_000, "its balance").catch(() => "-")), "Money elsewhere: a wallet whose ETH is on OP Mainnet starts from there, with its balance");
    } finally { await c.close(); }
  });

  log(`NOTE asked besides the ones played here: ${[...outside].map(([h, n]) => `${h} ${n}`).join(", ") || "nobody"}`);
  check(errors.length === 0, `No page errors${errors.length ? ` (${[...new Set(errors)].slice(0, 5).join(" | ").slice(0, 600)})` : ""}`);
  await browser.close();
  for (const chain of [INK, BASE]) for (const a of [WHO, RELAYER]) await rpc(chain, "anvil_stopImpersonatingAccount", [a]).catch(() => {}); // (the fork of Ink is used by the steps after this one)
  log(failures ? `${failures} FAILED` : "ALL PASSED");
  process.exit(failures ? 1 : 0);
}
if (typeof process !== "undefined" && /inkpad-bridge-e2e\.mjs$/.test(process.argv?.[1] ?? "")) main().catch((e) => { console.error(`FAIL ${e?.stack ?? e}`); process.exit(1); });
