// /bundle on every chain with an adapter: the picker lists them, each chain's SDK loads only when picked, Arc keeps its
// dashboard, Sui its own desk, and the EVM chains share one adapter (KyberSwap, each wallet its own tx).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";

register(new URL("./alias-hook.mjs", import.meta.url));
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const { BUNDLE_SPECS } = await import("../lib/bundle/specs/index.ts");
const { KYBER_SLUG, EVM_SPECS } = await import("../lib/bundle/specs/evm.ts");

test("every EVM spec has a KyberSwap slug and an explorer", () => {
  assert.deepEqual(EVM_SPECS.map((s) => s.chain).sort(), ["base-mainnet", "bsc-mainnet", "monad-mainnet", "robinhood"]);
  for (const s of EVM_SPECS) { assert.ok(KYBER_SLUG[s.chain], s.chain); assert.match(s.explorerTx("0xab"), /^https:\/\/.+\/tx\/0xab$/); }
});

test("the registry covers every registered spec and loads adapters lazily", () => {
  const reg = src("lib/client/bundle/registry.ts");
  for (const s of BUNDLE_SPECS) assert.ok(reg.includes(`"${s.chain}"`) || s.family === "evm", `${s.chain} in the picker order`);
  assert.ok(!/^import .*Adapter"/m.test(reg), "no adapter is imported eagerly");
  assert.match(reg, /await import\("@\/lib\/client\/bundle\/evmAdapter"\)/);
});

test("the page routes: Arc dashboard + picker, Sui desk, every other chain the adapter page", () => {
  const page = src("app/(site)/bundle/page.tsx");
  assert.match(page, /if \(chain === "sui"\) return <SuiBundleDesk/);
  assert.match(page, /if \(chain !== "arc-mainnet" && chain !== "arc"\) return <MultiChainBundle chain=\{chain\}/);
  assert.match(page, /<ChainPicker chain="arc-mainnet"/);
});

test("the EVM adapter: each wallet signs its own txs, all wallets in parallel; fee + referrer in one native call", () => {
  const ev = src("lib/client/bundle/evmAdapter.ts");
  assert.match(ev, /await Promise\.all\(p\.legs\.map\(async \(l, i\) =>/);
  assert.match(ev, /const acct = privateKeyToAccount\(w\.secret as Hex\);/);
  assert.match(ev, /functionName: "aggregate3Value"/);
  assert.match(ev, /referralSplit\(fee, !!referrer\)/);
  assert.match(src("components/bundle/MultiChainBundle.tsx"), /ad\?\.family === "evm" && ref/);
});
