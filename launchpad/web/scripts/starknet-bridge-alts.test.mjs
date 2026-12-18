// No route out of Starknet: the screen recommends nearby options, and ONLY ones that quoted just now
// (lib/starknet/bridgeAlts.ts, probed by lib/server/starknet/bridgeOut.ts planOutOrAlts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const A = await import("../lib/starknet/bridgeAlts.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const NETS = [
  { name: "SOLANA_MAINNET", display: "Solana", type: "solana", chainId: null, tokens: ["USDC", "SOL", "USDT"] },
  { name: "BASE_MAINNET", display: "Base", type: "evm", chainId: "8453", tokens: ["USDC", "ETH"] },
  { name: "ARBITRUM_MAINNET", display: "Arbitrum", type: "evm", chainId: "42161", tokens: ["USDC", "ETH", "USDT"] },
  { name: "ETHEREUM_MAINNET", display: "Ethereum", type: "evm", chainId: "1", tokens: ["USDC", "ETH", "USDT"] },
  { name: "BSC_MAINNET", display: "BNB Chain", type: "evm", chainId: "56", tokens: ["USDT", "BNB"] },
];

test("targets: USDC on the same chain, the same token on Base / Arbitrum / Ethereum, Solana via Base; never the request", () => {
  const sol = A.altTargets({ network: "SOLANA_MAINNET", destToken: "SOL" }, NETS);
  assert.deepEqual(sol.map((t) => [t.network, t.destToken, t.then ?? ""]), [["SOLANA_MAINNET", "USDC", ""], ["BASE_MAINNET", "USDC", "Solana"]]);
  const solUsdc = A.altTargets({ network: "SOLANA_MAINNET", destToken: "USDC" }, NETS);
  assert.deepEqual(solUsdc.map((t) => [t.network, t.destToken, t.then ?? ""]), [["BASE_MAINNET", "USDC", "Solana"], ["ARBITRUM_MAINNET", "USDC", ""], ["ETHEREUM_MAINNET", "USDC", ""]]);
  const eth = A.altTargets({ network: "BASE_MAINNET", destToken: "ETH" }, NETS);
  assert.deepEqual(eth.map((t) => [t.network, t.destToken]), [["BASE_MAINNET", "USDC"], ["ARBITRUM_MAINNET", "ETH"], ["ETHEREUM_MAINNET", "ETH"]]);
  for (const ts of [sol, solUsdc, eth]) assert.ok(ts.length <= A.ALT_MAX);
  // a token a chain doesn't list is never probed there
  assert.ok(!A.altTargets({ network: "BSC_MAINNET", destToken: "BNB" }, NETS).some((t) => t.destToken === "BNB"));
});

test("only options whose quote came back with a route are offered (throws, empty, zero, late: dropped)", async () => {
  const targets = [
    { network: "SOLANA_MAINNET", display: "Solana", type: "solana", destToken: "USDC" },
    { network: "BASE_MAINNET", display: "Base", type: "evm", destToken: "USDC", then: "Solana" },
    { network: "ARBITRUM_MAINNET", display: "Arbitrum", type: "evm", destToken: "USDC" },
    { network: "ETHEREUM_MAINNET", display: "Ethereum", type: "evm", destToken: "USDC" },
    { network: "BSC_MAINNET", display: "BNB Chain", type: "evm", destToken: "USDT" },
  ];
  const probed = [];
  const probe = async (t) => {
    probed.push(t.network);
    if (t.network === "SOLANA_MAINNET") throw Object.assign(new Error("too large to bridge in one go - the maximum is 0.345077 USDC"), { code: "GREATER_THAN_MAX_ERROR" });
    if (t.network === "BASE_MAINNET") return [{ receive: 198.7, receiveSymbol: "USDC", outputUsd: 198.7 }];
    if (t.network === "ARBITRUM_MAINNET") return [];
    if (t.network === "ETHEREUM_MAINNET") return [{ receive: 0, receiveSymbol: "USDC", outputUsd: 0 }];
    return new Promise((r) => setTimeout(() => r([{ receive: 199, receiveSymbol: "USDT", outputUsd: 199 }]), 500)); // late
  };
  const t0 = Date.now();
  const alts = await A.probeAlts(targets, probe, 150);
  assert.ok(Date.now() - t0 < 450, "one deadline for all");
  assert.equal(probed.length, 5, "all probed at once");
  assert.deepEqual(alts, [{ network: "BASE_MAINNET", display: "Base", type: "evm", destToken: "USDC", then: "Solana", receive: 198.7, receiveSymbol: "USDC", usd: 198.7 }]);
  // nothing quoted: nothing offered
  assert.deepEqual(await A.probeAlts(targets, async () => { throw new Error("down"); }, 100), []);
});

test("one line each with what arrives; the API re-checks what it passes on", () => {
  const a = { network: "BASE_MAINNET", display: "Base", type: "evm", destToken: "USDC", receive: 198.7, receiveSymbol: "USDC", usd: 198.7 };
  const t = (en, vars) => en.replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? String(vars[k]) : m));
  const l = A.altLine({ ...a, usd: 199.2 });
  assert.equal(t(l.key, l.vars), "Send as USDC on Base instead: about $199 arrives");
  const v = A.altLine({ ...a, then: "Solana", usd: 42.5 });
  assert.equal(t(v.key, v.vars), "Send as USDC on Base instead, then on to Solana: about $42.50 arrives");
  assert.equal(A.altAmount({ receive: 0.9512, receiveSymbol: "SOL", usd: 0 }), "0.9512 SOL");
  assert.deepEqual(A.cleanAlts([a, { ...a, receive: 0 }, { ...a, network: "<script>" }, { ...a, then: 5 }, null, "x"]), [a]);
  assert.deepEqual(A.cleanAlts("nope"), []);
});

test("wired: every no-route reason probes (input errors don't), the API passes them, the screen switches the form", async () => {
  const out = read("lib/server/starknet/bridgeOut.ts");
  assert.match(out, /if \(INPUT_ERROR\.test\(String\(\(e as Error\)\?\.message \?\? ""\)\)\) throw e;/);
  assert.match(out, /throw alternatives\.length \? Object\.assign\(e as Error, \{ alternatives \}\) : e;/);
  assert.match(out, /probeAlts\(targets, async \(t\) => \(await planOut\(\{ \.\.\.r, network: t\.network, destToken: t\.destToken, destAddress: "" \}, \{ noChain: true \}\)\)\.routes\)/, "a probe is a real quote");
  const route = read("app/api/starknet/bridge/route.ts");
  assert.match(route, /await planOutOrAlts\(body\.outPlan\)/);
  assert.match(route, /const alternatives = cleanAlts\(x\?\.alternatives\)/);
  const eng = read("components/starknet/bridgeOutEngine.ts");
  assert.match(eng, /setAlts\(cleanAlts\(\(e as \{ alternatives\?: unknown \}\)\.alternatives\)\)/);
  assert.match(eng, /setAlts\(\[\]\);/, "cleared on every new quote");
  const ui = read("components/starknet/BridgeOut.tsx");
  assert.match(ui, /alternatives=\{err \? alts : undefined\} onAlternative=\{\(a\) => \{ setDestExtra\(null\); if \(a\.type !== net\?\.type\) setDest\(""\); setNetName\(a\.network\); setDestSym\(a\.destToken\); \}\}/);
  assert.match(read("components/starknet/BridgeError.tsx"), /t\(l\.key, l\.vars\)/);
  // every line key in all 13 dictionaries, placeholders kept
  const keys = new Set(JSON.parse(read("lib/i18n/dict/keys.json")));
  for (const k of A.ALT_KEYS) assert.ok(keys.has(k), k);
  for (const c of ["zh", "es", "ar", "fa", "vi", "ru", "tr", "ko", "ja", "fr", "pt", "id", "hi"]) {
    const d = (await import(`../lib/i18n/dict/${c}.ts`)).default;
    const ph = (s) => (s.match(/\{\w+\}/g) ?? []).sort().join();
    for (const k of A.ALT_KEYS) assert.equal(ph(d[k] ?? ""), ph(k), `${c}: ${k}`);
  }
});
