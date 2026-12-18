// Connecting a wallet on Elysium (99901): the add-network entry, a wallet that already has 99901 under another
// name/RPC, a declined switch, and the visible wrong-network state. Offline: EIP-1193 mocks + source checks.
import assert from "node:assert/strict";
import { test } from "node:test";
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { addElysiumNetwork, ensureElysiumOn, ELYSIUM_ADD_PARAMS, ELYSIUM_HEX, isUserRejection } from "../lib/elysium/network.ts";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { parseWalletChains, isWalletChain, isWalletChainId } = await import("../lib/walletChains.ts");

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const err = (code, message) => Object.assign(new Error(message), { code });

/** A wallet. `saved` = 99901 already stored (under some other name/RPC); `reAdd` = how it answers an add for a chain it
 *  has ("ok" | "refuse" with -32602); `autoSwitch` = moves to the chain on add. */
function wallet({ saved = false, reAdd = "ok", autoSwitch = true, rejectAdd = false, rejectSwitch = false } = {}) {
  let chain = "0xa4b1";
  const known = new Set(["0x1", "0xa4b1", ...(saved ? [ELYSIUM_HEX] : [])]);
  const calls = [];
  const added = [];
  return {
    calls, added, get chain() { return chain; },
    request: async ({ method, params }) => {
      calls.push(method);
      if (method === "eth_chainId") return chain;
      if (method === "wallet_switchEthereumChain") {
        if (rejectSwitch) throw err(4001, "User rejected the request.");
        if (!known.has(params[0].chainId)) throw err(4902, "Unrecognized chain ID");
        chain = params[0].chainId; return null;
      }
      if (method === "wallet_addEthereumChain") {
        if (rejectAdd) throw err(4001, "User rejected the request.");
        if (known.has(params[0].chainId) && reAdd === "refuse") throw err(-32602, "Chain already exists");
        added.push(params[0]); known.add(params[0].chainId);
        if (autoSwitch) chain = params[0].chainId;
        return null;
      }
      throw new Error("unexpected " + method);
    },
  };
}

test("add-network params: 0x1863d, Elysium, HYPE 18 dp, a wallet-usable RPC (not this site's same-site proxy), https explorer", () => {
  assert.equal(ELYSIUM_ADD_PARAMS.chainId, "0x1863d");
  assert.equal(parseInt(ELYSIUM_ADD_PARAMS.chainId, 16), 99901);
  assert.equal(ELYSIUM_ADD_PARAMS.chainName, "Elysium");
  assert.deepEqual(ELYSIUM_ADD_PARAMS.nativeCurrency, { name: "HYPE", symbol: "HYPE", decimals: 18 });
  for (const u of [...ELYSIUM_ADD_PARAMS.rpcUrls, ...ELYSIUM_ADD_PARAMS.blockExplorerUrls]) assert.match(u, /^https:\/\/[^\s/]+/);
  // /api/elysium/rpc refuses anything that is not this site's own page (a wallet extension is not same-site: 403
  // "Cross-origin RPC requests are unavailable.", measured 2026-11-07), so it must never be the wallet's RPC.
  for (const u of ELYSIUM_ADD_PARAMS.rpcUrls) assert.doesNotMatch(u, /\/api\/elysium\/rpc|unipad\.club|localhost/);
});

test("wagmi's Elysium chain = the add-network entry (same RPC and explorer), so wagmi's own 4902 add matches", () => {
  const w = src("lib/wagmi.ts");
  const m = /const elysiumWallet = \{ id: 99901, name: "Elysium", symbol: "HYPE", rpc: "([^"]+)", explorer: "([^"]+)"/.exec(w);
  assert.ok(m, "elysiumWallet entry with an explorer");
  assert.equal(m[1], ELYSIUM_ADD_PARAMS.rpcUrls[0]);
  assert.equal(m[2], ELYSIUM_ADD_PARAMS.blockExplorerUrls[0]);
});

test("a wallet that already has 99901 under another name/RPC is OFFERED ElysPad's entry, then lands on Elysium", async () => {
  const w = wallet({ saved: true });
  await addElysiumNetwork(w);
  assert.equal(w.calls[0], "wallet_addEthereumChain", "add goes first, not a silent switch onto the old entry");
  assert.deepEqual(w.added[0], ELYSIUM_ADD_PARAMS);
  assert.equal(w.chain, ELYSIUM_HEX);
  // the old switch-first path never shows the wallet our RPC (why the button needed its own path)
  const old = wallet({ saved: true });
  await ensureElysiumOn(old);
  assert.ok(!old.calls.includes("wallet_addEthereumChain"));
});

test("a wallet that refuses to re-add a chain it has falls back to a plain switch", async () => {
  const w = wallet({ saved: true, reAdd: "refuse" });
  await addElysiumNetwork(w);
  assert.equal(w.chain, ELYSIUM_HEX);
  assert.ok(w.calls.includes("wallet_switchEthereumChain"));
});

test("add without auto-switch: switched afterwards; fresh wallet: added", async () => {
  const w = wallet({ autoSwitch: false });
  await addElysiumNetwork(w);
  assert.equal(w.chain, ELYSIUM_HEX);
  assert.deepEqual(w.calls.slice(-2), ["eth_chainId", "wallet_switchEthereumChain"]);
});

test("declines carry code 4001 (so the header chip stays quiet) and a plain message", async () => {
  for (const [fn, opts, msg] of [
    [ensureElysiumOn, { saved: true, rejectSwitch: true }, /Switching to Elysium was declined/],
    [ensureElysiumOn, { rejectAdd: true }, /Adding Elysium was declined/],
    [addElysiumNetwork, { rejectAdd: true }, /Adding Elysium was declined/],
    [addElysiumNetwork, { autoSwitch: false, rejectSwitch: true }, /Switching to Elysium was declined/],
  ]) {
    const e = await fn(wallet(opts)).then(() => null, (x) => x);
    assert.ok(e, "rejects");
    assert.match(e.message, msg);
    assert.equal(e.code, 4001);
    assert.ok(isUserRejection(e));
  }
});

test("wrong-network chip: a failed switch is shown on screen (not only in a hover title); 4001 stays quiet", () => {
  const ns = src("components/NetworkSwitch.tsx");
  assert.match(ns, /role="alert"/);
  assert.match(ns, /\{net\.error\}/);
  assert.match(ns, /fixed inset-x-4/, "phone: pinned inside the 375 px screen, no overflow");
  const un = src("lib/client/useNetwork.ts");
  assert.match(un, /ensureElysiumNetwork\(\)/);
  assert.match(un, /code === 4001\) \{ setError\(""\)/);
});

test("Add Elysium button: always asks to add, tick only while on 99901, no em dashes in UI text", () => {
  const b = src("components/elysium/AddElysiumButton.tsx");
  assert.match(b, /await addElysiumNetwork\(p\)/);
  assert.match(b, /chainId === 99901/);
  assert.doesNotMatch(b, /Elysium added/);
  for (const f of ["components/elysium/AddElysiumButton.tsx", "components/NetworkSwitch.tsx"]) {
    const ui = src(f).split("\n").filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join("\n");
    assert.doesNotMatch(ui, /—/, `${f}: no em dash`);
    assert.doesNotMatch(ui, /Pad/);
  }
});

const BUILD_ENV_PRESENT = existsSync(new URL("../fly/starkpad.build.env", import.meta.url)); // withheld from CI
test("production allowlist offers Elysium (connect + switch), and 99901 maps to it", (t) => {
  if (!BUILD_ENV_PRESENT) return t.skip("skipped: input withheld from CI (fly/starkpad.build.env is not shipped to the runner)");
  const env = src("fly/starkpad.build.env");
  const raw = /NEXT_PUBLIC_WALLET_CHAINS="([^"]*)"/.exec(env)?.[1];
  assert.ok(raw);
  const list = parseWalletChains(raw);
  assert.ok(isWalletChain("elysium-mainnet", list));
  assert.ok(isWalletChainId(99901, list));
});
