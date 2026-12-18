// A wallet locked or disconnected in its own window is not shown connected (owner 2026-12-09). The rule is pure:
// only a clear "no" drops the connection; no answer in time keeps it; another account replaces the address.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";

const src = readFileSync(new URL("../lib/client/wallets/adapters.ts", import.meta.url), "utf8");
const { stillConnectedVerdict: verdict } = await import("../lib/client/wallets/stillConnected.ts");

test("the verdict", () => {
  assert.equal(verdict("A", { ok: true, address: "A" }), "keep");
  assert.deepEqual(verdict("A", { ok: true, address: "B" }), { address: "B" });
  assert.equal(verdict("A", { ok: true, address: "" }), "drop", "the wallet answered with no account");
  assert.equal(verdict("A", { ok: false, timedOut: false }), "drop", "the wallet said no (locked, revoked)");
  assert.equal(verdict("A", { ok: false, timedOut: true }), "keep", "no answer in time changes nothing");
});

test("wiring: silent only, on view / focus / sheet open, started with the restore", () => {
  assert.match(src, /ask\(\{ silent: true \}\)/);
  assert.doesNotMatch(src.slice(src.indexOf("export function checkStillConnected"), src.indexOf("let watchingView")), /connect\(\)|connect\(undefined\)/, "never a popup");
  assert.match(src, /document\.addEventListener\("visibilitychange", go\);\n\s+window\.addEventListener\("focus", go\);/);
  assert.match(src, /startDiscovery\(\);\n  watchStillConnected\(\);/);
  const sheet = readFileSync(new URL("../components/wallet/WalletSheet.tsx", import.meta.url), "utf8");
  assert.match(sheet, /useEffect\(\(\) => \{ checkStillConnected\(\); \}, \[\]\);/);
});
