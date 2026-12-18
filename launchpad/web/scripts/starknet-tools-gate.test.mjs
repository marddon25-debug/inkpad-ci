// Starknet on UniPad's shared tools: everything behind NEXT_PUBLIC_STARKNET_TOOLS (off by default), and the collect
// fix found by the mainnet proof (a sweep right after a deploy never sends more than the deploy left).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./alias-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("off by default: no Starknet tool in the catalog, no Starknet bundle tab", async () => {
  delete process.env.NEXT_PUBLIC_STARKNET_TOOLS;
  const { STARKNET_TOOLS } = await import("../lib/starknet/toolsFlag.ts");
  assert.equal(STARKNET_TOOLS, false);
  const { TOOLS } = await import("../lib/tools/catalog.ts");
  assert.ok(!TOOLS.some((t) => t.id === "starknet"));
  const page = read("app/(site)/bundle/page.tsx");
  assert.match(page, /STARKNET_TOOLS && asked === "starknet"/);
  assert.match(page, /const snTab = STARKNET_TOOLS && !isElyspadHost\(here\)/);
  assert.match(read("components/tools/ToolsHub.tsx"), /case "starknet": return STARKNET_TOOLS \? <StarknetTools \/> : null;/);
});

test("the flag reads exactly NEXT_PUBLIC_STARKNET_TOOLS=1", () => {
  assert.match(read("lib/starknet/toolsFlag.ts"), /process\.env\.NEXT_PUBLIC_STARKNET_TOOLS === "1"/);
});

test("collect after a deploy: the amount is capped by the deploy's real fee (from its receipt)", () => {
  const ad = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(ad, /async function deployNow\(w: BundleWallet\): Promise<bigint>/);
  assert.match(ad, /actual_fee\?\.amount/);
  assert.match(ad, /const strkLeft = deployFee > 0n && read > strk - deployFee \? strk - deployFee : read;/);
});

test("keys never leave except as the user's download; a plain copy needs an explicit acknowledgement", () => {
  const ui = read("components/tools/StarknetTools.tsx");
  assert.ok(!/console\.(log|info|debug)/.test(ui), "no logging in the tools UI");
  assert.ok(!/localStorage|sessionStorage/.test(ui), "keys are never stored");
  assert.ok(!/fetch\([^)]*privateKey/.test(ui), "keys are never sent");
  assert.match(ui, /plainOk && <button/);
  assert.match(ui, /encryptWallets\(wallets, pw\)/);
});

// ── tools batch release conditions ─────────────────────────────────────────────────────────────────────────────
import { spawnSync } from "node:child_process";
const catalogJson = (flag) => {
  const env = { ...process.env }; delete env.NEXT_PUBLIC_STARKNET_TOOLS; if (flag) env.NEXT_PUBLIC_STARKNET_TOOLS = flag;
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e",
    `import { register } from "node:module"; register(${JSON.stringify(new URL("./alias-hook.mjs", import.meta.url).href)}); const { TOOLS } = await import(${JSON.stringify(new URL("../lib/tools/catalog.ts", import.meta.url).href)}); process.stdout.write(JSON.stringify(TOOLS));`], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};

test("flag off is byte-identical to the catalog without the Starknet entry (and any value but \"1\" is off)", () => {
  const off = catalogJson(null), on = catalogJson("1");
  const without = JSON.stringify(JSON.parse(on).filter((t) => t.id !== "starknet"));
  assert.equal(off, without, "flag off: not one byte of the catalog changes");
  assert.equal(catalogJson("true"), off);
  assert.ok(JSON.parse(on).some((t) => t.id === "starknet"));
});

test("reachable from both doors only with the flag: unipad.club /tools and STARKPad's Tools tab", () => {
  const sp = read("components/starknet/Tools.tsx");
  assert.match(sp, /\.\.\.\(STARKNET_TOOLS \? \[\["wallets", "Wallets", "Wallets"\]\] : \[\]\)/);
  assert.match(sp, /tool === "wallets" && STARKNET_TOOLS \? \(\s*<WalletTools initial="wallets" \/>/);
  assert.match(sp, /dynamic\(\(\) => import\("@\/components\/tools\/StarknetTools"\)/, "loads only when opened");
  assert.match(read("components/tools/ToolsHub.tsx"), /dynamic\(\(\) => import\("\.\/StarknetTools"\)/);
});

test("fees shown before signing; encrypted export is the default, plain only behind the warning", () => {
  const ui = read("components/tools/StarknetTools.tsx");
  assert.match(ui, /data-fee-line="send">Fees: \{site\} takes nothing/);
  assert.match(ui, /data-fee-line="collect">Fees: \{site\} takes nothing/);
  assert.match(ui, /Each wallet&apos;s first transaction deploys its account: about/);
  assert.match(ui, /I understand a plain copy lets anyone who sees it take the funds/);
  assert.ok(ui.indexOf("Save the keys (encrypted)") < ui.indexOf("Download plain CSV"));
});

test("collect totals count landed sweeps only, from what each one moved", () => {
  const ui = read("components/tools/StarknetTools.tsx");
  assert.match(ui, /legs\.filter\(\(l\) => l\.phase === "done" && l\.moved\)/);
  assert.match(ui, /Collected \(landed\)/);
  assert.match(read("lib/client/bundle/starknetAdapter.ts"), /put\(x\.i, l\.ok \? \{ phase: "done", block: l\.block, moved \}/);
});

test("network grep: generating, encrypting, opening and importing wallets makes no request at all", async () => {
  const seen = [];
  const rec = (kind) => (...a) => { seen.push([kind, a]); throw new Error(`network call: ${kind}`); };
  const saved = { fetch: globalThis.fetch, XMLHttpRequest: globalThis.XMLHttpRequest, WebSocket: globalThis.WebSocket };
  globalThis.fetch = rec("fetch");
  globalThis.XMLHttpRequest = function () { rec("xhr")(); };
  globalThis.WebSocket = function () { rec("ws")(); };
  try {
    const G = await import("../lib/starknet/walletGen.ts");
    const seed = G.randomSeed();
    const rows = G.snWallets(seed, 0, 25);
    const f = await G.encryptWallets(rows, "a long enough password");
    await G.decryptWallets(f, "a long enough password");
    G.importKeys(G.walletsCsv(rows)); G.addressesCsv(rows);
    assert.deepEqual(seen, [], "no network call");
    // and the encrypted file holds neither the seed nor any key in clear
    const blob = JSON.stringify(f);
    assert.ok(!blob.includes(seed.slice(2)) && rows.every((w) => !blob.includes(w.privateKey.slice(2))));
  } finally { Object.assign(globalThis, saved); }
  // the page's only request is the token lookup (a token address): no key, seed or wallet list is ever in a URL or body
  const ui = read("components/tools/StarknetTools.tsx");
  assert.deepEqual([...ui.matchAll(/fetch\(/g)].length, 1);
  assert.match(ui, /fetch\(withBase\(`\/api\/starknet\/route\?starknet=1&q=\$\{encodeURIComponent\(a\)\}`\)\)/);
  assert.ok(!/fetch\(/.test(read("lib/starknet/walletGen.ts")) && !/fetch\(/.test(read("lib/client/starknetBundleSeed.ts")));
});

test("multisender: Generate N fills the recipients and blocks Send until the keys are saved or the loss is accepted", () => {
  const ui = read("components/tools/StarknetTools.tsx");
  assert.match(ui, /const genBlocked = gen\.length > 0 && !keysSaved && !skipKeys;/);
  // the send itself is components/starknet/BulkRun.tsx: blocked while the new keys are unsaved
  assert.match(ui, /<BulkRun tok=\{tok\} rows=\{ok \? plan\.rows : \[\]\}[^>]*disabled=\{genBlocked\}/);
  const run = read("components/starknet/BulkRun.tsx");
  assert.match(run, /const ready = !!conn && [^;]*&& !disabled;/);
  assert.match(run, /disabled=\{!ready \|\| busy\}/);
  assert.match(ui, /<KeyExport wallets=\{gen\} onSaved=\{\(\) => setKeysSaved\(true\)\} \/>/);
  assert.match(ui, /setList\(ws\.map\(\(w\) => w\.address\)\.join/);
});

test("desk → multisender: addresses only, via this tab's sessionStorage (never a URL, never a key)", async () => {
  const m = read("lib/client/snMultisendPrefill.ts");
  assert.ok(!/secret|privateKey|private_key/.test(m.replace(/^\/\/.*$/gm, "")));
  const desk = read("components/bundle/MultiChainBundle.tsx");
  assert.match(desk, /putMultisendPrefill\(picked\); router\.push\("\/tools\?tool=starknet"\)/);
  assert.match(desk, /const picked = \(sel\.size \? wallets\.filter\(\(w\) => sel\.has\(w\.address\)\) : wallets\)\.map\(\(w\) => w\.address\);/);
  assert.match(read("components/tools/StarknetTools.tsx"), /takeMultisendPrefill\(\)/);
  const store = new Map();
  globalThis.sessionStorage = { setItem: (k, v) => store.set(k, v), getItem: (k) => store.get(k) ?? null, removeItem: (k) => store.delete(k) };
  const P = await import("../lib/client/snMultisendPrefill.ts");
  const a = "0x" + "1".padStart(64, "0");
  assert.equal(P.putMultisendPrefill([a, "nope"]), 1);
  assert.equal(P.takeMultisendPrefill().length, 1);
  assert.deepEqual(P.takeMultisendPrefill(), [], "read once, then gone");
  delete globalThis.sessionStorage;
});

test("desk Fund: a wallet turns funded only after its balance reads back the amount; Fund signs fundChunkCalls", () => {
  const ad = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(ad, /const got = await readBack\(chunk\.map\(\(x, j\) => \(\{ address: x\.wallet\.address, min: pre\[j\] === null \? null : pre\[j\]! \+ x\.amount \}\)\)\);/);
  assert.match(ad, /: \{ \.\.\.states\[idx\[j\]\], phase: "sent", note: "landed; the balance hasn't shown it yet, check the tx" \}/);
  assert.match(ad, /executeStarknet\(conn, fundChunkCalls\(/);
});

test("readiness 2026-12-06: the CCTP multisender is inside the gated StarknetTools; it stores only transfer receipts", () => {
  const ui = read("components/tools/StarknetTools.tsx");
  assert.match(ui, /\{tab === "cctp" && <StarknetCctpMulti \/>\}/);
  assert.match(read("components/starknet/Tools.tsx"), /tool === "wallets" && STARKNET_TOOLS \?/);
  const cm = read("components/tools/StarknetCctpMulti.tsx");
  // what it saves: { domain, tx, to, raw, status, got } per burn - no key, no seed
  assert.match(cm, /type Sent = \{ domain: number; tx: string; to: string; raw: string; status: "pending" \| "ready" \| "minted"; got\?: string \};/);
  assert.ok(!/privateKey|seed|mnemonic|SnGenWallet/.test(cm));
});
