// Run actual component/hook transitions without a browser, RPC, or wallet.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import React from "react";
import ts from "typescript";
import * as autoSlip from "../lib/autoSlippage.ts";
import * as mevRoute from "../lib/mevRoute.ts";

const require = createRequire(import.meta.url);
const root = new URL("../", import.meta.url);
const address = digit => `0x${digit.repeat(40)}`;
const token = { address: address("1"), decimals: 18, symbol: "ONE" };
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };

// Swap-page requests are fully inert: quote/balance/write promises are resolved by
// each test, and polling uses an in-memory clock instead of real timers or RPCs.
async function swapPage() {
  const base = { address: address("1"), decimals: 6, symbol: "USDC" };
  const buy = { address: address("2"), decimals: 18, symbol: "BUY" };
  const state = { chain: "arc-mainnet", address: address("a"), connected: true,
    cfg: { key: "arc-mainnet", chainId: 5042, label: "Arc", baseSymbol: "USDC", contracts: { weth: base.address } } };
  const balances = [], quotes = [], writes = [], timeouts = new Map(), intervals = new Map();
  let timerId = 0;
  const viem = require("viem");
  const feed = { data: { tokens: [] } };
  const routes = { list: [] }; // what the Arc route finder answers (other venues); empty = only the v3 path
  function Wallet() { return null; }
  function Picker() { return null; }
  const h = harness("app/(site)/swap/page.tsx", "default", undefined, {
    wagmi: { useAccount: () => ({ address: state.connected ? state.address : undefined, isConnected: state.connected }) },
    "wagmi/actions": { readContract: (_config, p) => {
      if (p.functionName === "symbol") return Promise.resolve(base.symbol);
      if (p.functionName === "decimals") return Promise.resolve(base.decimals);
      assert.equal(p.functionName, "balanceOf"); const job = { ...deferred(), p }; balances.push(job); return job.promise;
    } },
    "@/lib/wagmi": { wagmiConfig: {} },
    "@/components/ChainProvider": { useChain: () => ({ chain: state.chain, cfg: state.cfg }) },
    "@/components/ConnectWallet": { ConnectWallet: Wallet },
    "@/components/ChainLogo": { ChainLogo: () => null },
    // the in-page network row (the simplification pass): picking a chain is not what this suite tests
    "@/components/NetworkPicker": { SwapNetworks: () => null },
    "next/link": { __esModule: true, default: () => null },
    "@/components/Toast": { useToast: () => () => {} },
    "@/lib/client/poll": { usePoll: () => feed },
    "@/lib/basePath": { withBase: path => path },
    // Max / 25% / 50% fill (rounds down; pinned in scripts/format-numbers.test.mjs)
    "@/lib/client/visibleInterval": { visibleInterval: fn => { const id = ++timerId; intervals.set(id, fn); return id; } },
    // the Arc route finder (other venues): no alternative routes here, so these tests keep exercising the v3 path
    "@/lib/client/arcRoutes": { findArcRoutes: async () => routes.list },
    // Auto slippage + MEV line: the real pure modules
    "@/lib/autoSlippage": autoSlip,
    "@/lib/mevRoute": mevRoute,
    // Uni stocks in the picker: none on the test chain
    "@/lib/mirrors": { mirrorDeploymentFor: () => null },
    // the swap's Orders tab (2026-11-08): flag off here, so the page renders exactly the swap these tests pin
    "@/lib/live/flag": { LIVE_ORDERS_ENABLED: false },
    "@/lib/client/conditions": { consumeCondition: async () => ({}), refreshConditions: () => {}, useConditions: () => ({ data: null, error: "", retry: () => {} }), isExecutable: () => false, EXECUTE_EVENT: "unipad:execute-condition" },
    "@/components/swap/SwapOrders": { SwapOrders: () => null, orderTokenOf: () => null },
    "@/lib/format": { unitsToInput: (wei, decimals) => viem.formatUnits(wei, decimals), fmtWei: (wei, decimals) => viem.formatUnits(wei, decimals), fmtAmount: (n, sym) => `${n}${sym ? ` ${sym}` : ""}` },
    "@/lib/client/useNetwork": { useNetwork: () => ({ wrong: false }) },
    "@/lib/client/walletWriteGuard": { exactTradeAmount: (value, decimals) => {
      if ((value.split(".")[1] ?? "").length > decimals) throw new Error(`This asset supports at most ${decimals} decimal places; the amount will not be rounded.`);
      return viem.parseUnits(value, decimals);
    } },
    "@/lib/chains": { swapRouterFor: () => address("3"), cappedSwapRouterFor: () => "", quotesFor: () => [], SWAP_FEE_BPS: 50, MAX_IMPACT_BPS: 500 },
    "@/lib/client/arcSwap": {
      quoteSwap: (chain, tokenIn, tokenOut, amountIn) => { const job = { ...deferred(), chain, tokenIn, tokenOut, amountIn, chainId: state.cfg.chainId }; quotes.push(job); return job.promise; },
      executeSwap: (_chain, p) => { const job = { ...deferred(), p }; writes.push(job); return job.promise; },
      floorFrom: amount => amount * 98n / 100n, explainWriteError: error => error.message,
      pendingOnChain: async () => null, repairArcRpc: async () => false, probeDepth: async () => null,
      ARC_SEND_RPC: "https://rpc.mainnet.arc.io", SwapUnavailable: Error,
    },
    "@/components/swap/TokenSelectModal": { TokenSelectModal: Picker },
    // the shared quote summary (components/TradeSummary.tsx): rendered shallowly, so its own
    // markup is not what this suite tests; the page's buttons and errors still are
    "@/components/TradeSummary": { TradeSummary: () => null },
    "@/components/ui": { Avatar: () => null },
    "@/components/icons": { ArrowUpDown: () => null, CaretDown: () => null, Info: () => null, Wrench: () => null },
  }, {
    document: environment().doc,
    setTimeout: fn => { const id = ++timerId; timeouts.set(id, fn); return id; }, clearTimeout: id => timeouts.delete(id),
    setInterval: fn => { const id = ++timerId; intervals.set(id, fn); return id; }, clearInterval: id => intervals.delete(id),
  });
  const settle = async () => { for (let i = 0; i < 4; i++) { await flush(); h.render(); } };
  await settle();
  const page = { h, state, balances, quotes, writes, Wallet, settle, routes,
    input(value) { one(h, e => e.type === "input").props.onChange({ target: { value } }); h.render(); },
    // The picker's open state lives in PickerHost (the swap page no longer re-renders on open, 2026-11-11); the page hands it
    // the same pick handler, now told which side was open. The default here is the Buy side, as before.
    pick(t = buy, side = "buy") { one(h, e => typeof e.type === "function" && e.type.name === "PickerHost").props.onPick(side, t); h.render(); },
    tick() { const jobs = [...timeouts.values()]; timeouts.clear(); jobs.forEach(fn => fn()); h.render(); },
    action(label) { return one(h, e => e.type === "button" && content(e) === label); },
    balance(label = "Sell") { return one(h, e => typeof e.type === "function" && e.props.label === label).props.balance; },
    async price() {
      const q = quotes.at(-1); assert.ok(q);
      q.resolve({ chainId: q.chainId, tokenIn: q.tokenIn, tokenOut: q.tokenOut, amountIn: q.amountIn,
        amountOut: 10n ** 18n, poolOut: 10n ** 18n, platformFee: 1n, poolFee: 3000, impactBps: 0,
        taxBps: 0n, spotX96: null, tried: [{ poolFee: 3000 }], quotedAt: Date.now() });
      await settle();
    },
  };
  return page;
}

test("swap invalidates the prior quote immediately when amount changes during debounce", async () => {
  const p = await swapPage(); p.pick(); p.input("1"); p.tick(); await p.price();
  assert.equal(p.action("Swap").props.disabled, false);
  p.input("2"); assert.equal(p.action("Waiting for quote…").props.disabled, true);
  assert.equal(p.writes.length, 0); p.h.dispose();
});

test("swap reports excessive token precision instead of rounding the entered amount", async () => {
  const p = await swapPage(); p.pick(); p.input("0.1234567"); p.tick();
  assert.match(content(p.h.tree), /at most 6 decimal places/);
  assert.equal(p.action("Check amount precision").props.disabled, true);
  assert.equal(p.quotes.length, 0); p.h.dispose();
});

test("clearing swap input cancels loading and ignores an old in-flight quote", async () => {
  const p = await swapPage(); p.pick(); p.input("1"); p.tick();
  assert.equal(p.action("Finding best price…").props.disabled, true);
  p.input(""); p.tick(); await p.price();
  assert.equal(p.action("Enter an amount").props.disabled, true);
  assert.doesNotMatch(content(p.h.tree), /Finding best price/); p.h.dispose();
});

test("swap balances cannot leak across wallet changes, late responses or disconnection", async () => {
  const p = await swapPage(); assert.ok(p.balances.length);
  p.balances[0].resolve(100n); await p.settle(); assert.equal(p.balance(), 100n);
  p.state.address = address("b"); p.h.render(); assert.equal(p.balance(), null);
  const old = p.balances.at(-1);
  p.state.address = address("c"); p.h.render(); old.resolve(999n); await p.settle();
  assert.equal(p.balance(), null);
  p.balances.at(-1).resolve(200n); await p.settle(); assert.equal(p.balance(), 200n);
  p.state.connected = false; p.h.render(); assert.equal(p.balance(), null); p.h.dispose();
});

test("rapid duplicate swap clicks submit only once and carry reviewed quote metadata", async () => {
  const p = await swapPage(); p.pick(); p.input("1"); p.tick(); await p.price();
  const click = p.action("Swap").props.onClick;
  const first = click(); await click();
  assert.equal(p.writes.length, 1); assert.equal(p.writes[0].p.quote.amountIn, 1000000n);
  p.writes[0].resolve({ amountOut: 10n ** 18n }); await first; p.h.dispose();
});

test("no v3 pool but another Arc venue fills: the swap offers that route and signs its floor, never 'No route'", async () => {
  const p = await swapPage();
  const ran = [];
  p.routes.list = [{ id: "v4", label: "UniRouter · UniPad v4 pool", detail: "USDC → BUY", amountOut: 9n * 10n ** 24n, feeBps: 30, taxBps: 0,
    run: async (minOut, slip) => { ran.push([minOut, slip]); return "0x1"; } }];
  p.pick(); p.input("10"); p.tick();
  p.quotes.at(-1).reject(new Error("No Uniswap v3 pool with liquidity for this pair on Arc.")); await p.settle();
  assert.doesNotMatch(content(p.h.tree), /No route/);
  const swap = p.action("Swap via UniRouter · UniPad v4 pool");
  assert.equal(swap.props.disabled, false);
  await swap.props.onClick();
  assert.equal(ran.length, 1);
  assert.equal(ran[0][0], (9n * 10n ** 24n * 98n) / 100n, "min-out is the route's own output at the slippage");
  assert.equal(p.writes.length, 0, "the v3 path is not used"); p.h.dispose();
});

test("'No route' only when no Arc venue at all can fill", async () => {
  const p = await swapPage(); p.pick(); p.input("10"); p.tick();
  p.quotes.at(-1).reject(new Error("No Uniswap v3 pool with liquidity for this pair on Arc.")); await p.settle();
  assert.equal(p.action("No route").props.disabled, true);
  const summary = one(p.h, (e) => typeof e.type === "function" && "minReceived" in e.props);
  assert.match(summary.props.error, /No other Arc venue can fill it either/); p.h.dispose();
});

test("a better route elsewhere wins over the v3 pool; a worse one does not", async () => {
  const p = await swapPage();
  p.routes.list = [{ id: "unipool", label: "UniPool · book + pool", detail: "x", amountOut: 2n * 10n ** 18n, feeBps: 30, taxBps: 0, run: async () => "0x1" }];
  p.pick(); p.input("1"); p.tick(); await p.price(); // v3 pays 1e18
  assert.ok(p.action("Swap via UniPool · book + pool"));
  p.routes.list = [{ id: "kyber", label: "KyberSwap", detail: "x", amountOut: 10n ** 17n, feeBps: 30, taxBps: 0, run: async () => "0x1" }];
  p.input("2"); p.tick(); await p.price();
  assert.equal(p.action("Swap").props.disabled, false, "v3 pays more: it stays"); p.h.dispose();
});

test("disconnected swap offers an actionable wallet control, and non-Arc hides Arc RPC repair", async () => {
  const p = await swapPage();
  assert.match(content(p.h.tree), /Repair this network/);
  p.state.cfg = { ...p.state.cfg, key: "base-mainnet", chainId: 8453, label: "Base" };
  p.state.chain = "base-mainnet"; p.state.connected = false; p.h.render();
  assert.doesNotMatch(content(p.h.tree), /Repair this network/);
  assert.equal(one(p.h, e => e.type === p.Wallet).props.fullWidth, true); p.h.dispose();
});

function environment() {
  const listeners = new Map();
  const doc = { activeElement: null, body: { style: { overflow: "auto" } },
    addEventListener(type, fn) { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    fire(type, event) { for (const fn of listeners.get(type) ?? []) fn(event); },
  };
  const node = (checked = false) => ({ isConnected: true, focus() { doc.activeElement = this; }, getAttribute(name) { return name === "aria-checked" ? String(checked) : null; } });
  return { doc, node };
}

function harness(relative, name, props, stubs = {}, globals = {}, bind = () => {}) {
  const slots = []; let cursor = 0, dirty = false, pending = [], tree;
  const changed = (old, next) => !old || !next || old.length !== next.length || next.some((v, i) => !Object.is(v, old[i]));
  const react = { ...React,
    useState(initial) {
      const i = cursor++;
      if (!slots[i]) slots[i] = { value: typeof initial === "function" ? initial() : initial };
      return [slots[i].value, next => { const value = typeof next === "function" ? next(slots[i].value) : next; if (!Object.is(value, slots[i].value)) { slots[i].value = value; dirty = true; } }];
    },
    useRef(initial) { const i = cursor++; return slots[i] ??= { current: initial }; },
    useId() { const i = cursor++; return `test-${i}`; },
    useMemo(fn, deps) { const i = cursor++; if (changed(slots[i]?.deps, deps)) slots[i] = { value: fn(), deps }; return slots[i].value; },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps); },
    useEffect(fn, deps) {
      const i = cursor++;
      if (changed(slots[i]?.deps, deps)) { const previous = slots[i]; slots[i] = { deps, cleanup: previous?.cleanup }; pending.push(() => { previous?.cleanup?.(); slots[i].cleanup = fn(); }); }
    },
  };
  const filename = fileURLToPath(new URL(relative, root));
  const compiled = ts.transpileModule(readFileSync(filename, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
  const imports = { react, ...stubs };
  const load = id => { if (id in imports) return imports[id]; assert.ok(["react/jsx-runtime", "viem", "clsx"].includes(id), `Unexpected dependency ${id}`); return require(id); };
  const loaded = { exports: {} };
  vm.runInThisContext(`(function(require,module,exports,${Object.keys(globals).join(",")}){${compiled}\n})`, { filename })(load, loaded, loaded.exports, ...Object.values(globals));
  const Component = loaded.exports[name];
  const h = { get tree() { return tree; }, render(next = props) {
    props = next;
    for (let tries = 0; tries < 15; tries++) {
      dirty = false; cursor = 0; pending = []; tree = Component(props); bind(tree);
      for (const effect of pending) effect();
      if (!dirty) return tree;
    }
    assert.fail("Hook state did not settle");
  }, dispose() { for (const slot of slots) slot?.cleanup?.(); } };
  h.render(); return h;
}
function elements(value) {
  if (Array.isArray(value)) return value.flatMap(elements);
  if (!React.isValidElement(value)) return [];
  return [value, ...elements(value.props.children)];
}
function content(value) {
  if (Array.isArray(value)) return value.map(content).join("");
  if (React.isValidElement(value)) return content(value.props.children);
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}
function one(h, match) { const rows = elements(h.tree).filter(match); assert.equal(rows.length, 1); return rows[0]; }
function keyboard(key, shiftKey = false) { return { key, shiftKey, prevented: false, stopped: false, preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } }; }

function picker(extra = {}) {
  const env = environment();
  const opener = env.node(), close = env.node(), input = env.node(), last = env.node();
  opener.focus();
  const controls = [close, input, last];
  const panel = { contains: target => controls.includes(target), querySelectorAll: () => controls };
  const reads = [], lookups = [], picked = []; let closed = 0;
  const props = { open: true, tokens: [token], chainId: 1, owner: address("a"), onClose() { closed++; }, onPick(t) { picked.push(t); },
    resolveUnknown(v) { const pending = deferred(); lookups.push({ address: v, ...pending }); return pending.promise; }, ...extra };
  const h = harness("components/swap/TokenSelectModal.tsx", "TokenSelectModal", props, {
    "react-dom": { createPortal: value => value },
    "wagmi/actions": { multicall: () => { const pending = deferred(); reads.push(pending); return pending.promise; } },
    "@/lib/wagmi": { wagmiConfig: {} }, "@/components/ui": { Avatar: () => null },
    "@/components/icons": { Close: () => null, Search: () => null },
  }, { document: env.doc }, tree => {
    for (const element of elements(tree)) {
      if (!element.ref) continue;
      element.ref.current = element.type === "input" ? input : panel;
    }
  });
  return { h, props, reads, lookups, picked, env, opener, close, input, last, get closed() { return closed; },
    search(q) { one(h, e => e.type === "input").props.onChange({ target: { value: q } }); h.render(); },
    rows() { return elements(h.tree).filter(e => typeof e.type === "function" && e.props.t).map(e => e.props.t); } };
}

test("picker focuses search, wraps Tab in both directions, closes with Escape and restores focus", () => {
  const p = picker();
  assert.equal(p.env.doc.activeElement, p.input);
  assert.equal(p.env.doc.body.style.overflow, "hidden");
  p.last.focus(); const tab = keyboard("Tab"); p.env.doc.fire("keydown", tab);
  assert.equal(tab.prevented, true); assert.equal(p.env.doc.activeElement, p.close);
  const back = keyboard("Tab", true); p.env.doc.fire("keydown", back);
  assert.equal(back.prevented, true); assert.equal(p.env.doc.activeElement, p.last);
  p.env.doc.fire("keydown", keyboard("Escape")); assert.equal(p.closed, 1);
  p.h.render({ ...p.props, open: false });
  assert.equal(p.env.doc.activeElement, p.opener); assert.equal(p.env.doc.body.style.overflow, "auto");
  p.h.dispose();
});

test("failed token lookup shows a retryable network error without an unhandled rejection", async () => {
  const p = picker(); p.search(address("2")); await flush();
  p.lookups[0].reject(new Error("RPC offline")); await flush(); p.h.render();
  assert.match(content(p.h.tree), /Could not look up this token/);
  one(p.h, e => e.type === "button" && content(e) === "Try again").props.onClick(); p.h.render(); await flush();
  assert.equal(p.lookups.length, 2);
  p.lookups[1].resolve({ address: address("2"), decimals: 6, symbol: "TWO" }); await flush(); p.h.render();
  assert.equal(p.rows()[0].symbol, "TWO"); p.h.dispose();
});

test("clearing an unresolved address removes loading and ignores its eventual result", async () => {
  const p = picker(); p.search(address("2")); await flush();
  assert.match(content(p.h.tree), /Looking up/);
  p.search(""); assert.doesNotMatch(content(p.h.tree), /Looking up/);
  p.lookups[0].resolve({ address: address("2"), decimals: 6, symbol: "TWO" }); await flush(); p.h.render();
  assert.deepEqual(p.rows().map(t => t.symbol), ["ONE"]); p.h.dispose();
});

test("changing lookup address immediately hides the previous token", async () => {
  const p = picker(); p.search(address("2")); await flush();
  p.lookups[0].resolve({ address: address("2"), decimals: 6, symbol: "TWO" }); await flush(); p.h.render();
  assert.equal(p.rows()[0].symbol, "TWO");
  p.search(address("3")); assert.equal(p.rows().length, 0); p.h.dispose();
});

test("excluded-token search explains why the token cannot be picked", async () => {
  const p = picker({ exclude: token.address }); p.search(token.address); await flush();
  assert.match(content(p.h.tree), /already selected on the other side/);
  assert.equal(p.rows().length, 0); assert.equal(p.lookups.length, 0); p.h.dispose();
});

test("wallet change clears old balances and ignores an old in-flight wallet read", async () => {
  const p = picker();
  p.reads[0].resolve([{ status: "success", result: 18 }, { status: "success", result: 123n }]); await flush(); p.h.render();
  assert.equal(p.rows()[0].balance, 123n);
  const next = { ...p.props, owner: address("b") }; p.h.render(next);
  assert.equal(p.rows()[0].balance, undefined);
  p.h.render({ ...next, owner: address("c") });
  p.reads[1].resolve([{ status: "success", result: 18 }, { status: "success", result: 999n }]); await flush(); p.h.render();
  assert.equal(p.rows()[0].balance, undefined); p.h.dispose();
});

test("disconnecting cannot reuse a previous wallet balance", async () => {
  const p = picker();
  p.reads[0].resolve([{ status: "success", result: 18 }, { status: "success", result: 321n }]); await flush(); p.h.render();
  p.h.render({ ...p.props, owner: undefined }); assert.equal(p.rows()[0].balance, undefined); p.h.dispose();
});

test("menu supports selected focus, arrow wrapping, Home/End, Escape and outside focus dismissal", () => {
  const env = environment(), first = env.node(), selected = env.node(true), last = env.node(), trigger = env.node();
  const choices = [first, selected, last];
  const h = harness("components/usePopupMenu.ts", "usePopupMenu", undefined, {}, { document: env.doc });
  h.tree.rootRef.current = { querySelectorAll: () => choices, contains: target => choices.includes(target) || target === trigger };
  h.tree.triggerRef.current = trigger;
  h.tree.toggle(); h.render(); assert.equal(env.doc.activeElement, selected);
  h.tree.onMenuKeyDown(keyboard("End")); assert.equal(env.doc.activeElement, last);
  h.tree.onMenuKeyDown(keyboard("ArrowDown")); assert.equal(env.doc.activeElement, first);
  h.tree.onMenuKeyDown(keyboard("ArrowUp")); assert.equal(env.doc.activeElement, last);
  h.tree.onMenuKeyDown(keyboard("Home")); assert.equal(env.doc.activeElement, first);
  h.tree.onMenuKeyDown(keyboard("Escape")); h.render(); assert.equal(h.tree.open, false); assert.equal(env.doc.activeElement, trigger);
  const up = keyboard("ArrowUp"); h.tree.onTriggerKeyDown(up); h.render(); assert.equal(up.stopped, true); assert.equal(env.doc.activeElement, last);
  env.doc.fire("focusin", { target: env.node() }); h.render(); assert.equal(h.tree.open, false); h.dispose();
});

test("network selection keeps working when browser storage is blocked and rejects unknown chains", () => {
  const chains = [{ key: "base" }, { key: "robinhood" }];
  const h = harness("components/ChainProvider.tsx", "ChainProvider", { children: null }, {
    "@/lib/chains": { CHAINS: chains, DEFAULT_CHAIN: "base", getChain: key => chains.find(c => c.key === key) },
    // ARC-ONLY: the provider defaults to Arc only when arc-mainnet is in CHAINS; here it is not,
    // so the default stays "base" and this test still proves the storage/unknown-chain behaviour.
    "@/lib/arcOnly": { ARC_ONLY: true, ARC_KEY: "arc-mainnet", ELYSIUM_KEY: "elysium-mainnet", isLaunchChain: (c) => !!c && (c.key === "arc-mainnet" || (c.key === "elysium-mainnet" && !!c.contracts?.launchpad)) },
    "@/lib/site": { isElyspadHost: () => false },
    "@/lib/basePath": { BASE_PATH: "" },
  }, { localStorage: { getItem() { throw new Error("blocked"); }, setItem() { throw new Error("blocked"); } },
    document: { documentElement: { style: { removeProperty() {} } } } });
  assert.equal(h.tree.props.value.chain, "base");
  h.tree.props.value.setChain("robinhood"); h.render(); assert.equal(h.tree.props.value.chain, "robinhood");
  h.tree.props.value.setChain("unknown"); h.render(); assert.equal(h.tree.props.value.chain, "robinhood"); h.dispose();
});

test("Robinhood launch/discover/swap links select the network before navigation", () => {
  const selected = [];
  const rh = { key: "robinhood", quotes: [], contracts: {}, dex: "Test", baseSymbol: "ETH", explorer: "https://example.test" };
  const Link = () => null;
  const h = harness("app/(site)/rh/page.tsx", "default", {}, {
    "next/link": Link,
    "@/lib/chains": { CHAINS: [rh], hasDlmm: () => false, dlmmFor: () => null, hasV3: () => true, hasV2: () => false, hasCurve: () => true },
    "@/components/ChainLogo": { ChainLogo: () => null },
    "@/components/ChainProvider": { useChain: () => ({ setChain: value => selected.push(value) }) },
    "@/components/LearnMore": { LearnMore: () => null },
  });
  const links = elements(h.tree).filter(e => e.type === Link && ["/", "/create", "/swap"].includes(e.props.href));
  // (the footnote's create/swap links went with the 2026-11-01 copy trim: the header's two remain)
  assert.equal(links.length, 2);
  for (const link of links) link.props.onClick();
  assert.deepEqual(selected, ["robinhood", "robinhood"]); h.dispose();
});
