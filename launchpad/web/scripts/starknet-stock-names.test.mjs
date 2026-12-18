// Owner rule 2026-12-09: a Uni stock's Starknet copy is named "S-" + company / "S-" + ticker (S-NVIDIA / S-NVDA).
// lib/multichain/starknet.ts starknetCopyMeta is the one place the rule lives; planCopy (the copy's constructor, hence
// its address) and checkStarknetMember (what the Mirror tab and lib/server/starknet/mirrors.ts accept) both use it.
// Every other multichain member keeps home's name, exactly as before.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const SN = await import("../lib/multichain/starknet.ts");
const E = await import("../lib/starknet/encode.ts");
const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const ARC = 5042;
const NVDA = "0x902E4bfa0359158b0bBF5CFF955AeBa8CE3F947d"; // Uni NVIDIA on Arc mainnet (lib/generated/mirrors-mainnet.json)
const TSLA = "0x5d5226bf7b0FA7A878ff6eCd9D61B07a55C48115";
const pad32 = (a) => `0x${BigInt(a).toString(16).padStart(64, "0")}`;
const ACCOUNT = "0x64b48806902a367c8598f4f95c305e8c1a1acba5f082d294a43793113115691";
const W = SN.STARKNET_WARP.mainnet;

// contracts/STARKNET_STOCK_ROUTE_DEPLOY.md section 4, the table the owner deploys from (company = Arc name minus "Uni ")
const TABLE = {
  "0x5d5226bf7b0FA7A878ff6eCd9D61B07a55C48115": ["S-Tesla", "S-TSLA"],
  "0x902E4bfa0359158b0bBF5CFF955AeBa8CE3F947d": ["S-NVIDIA", "S-NVDA"],
  "0x3711A356223082Fb30bCC63673a0f45bA60B5e68": ["S-Apple", "S-AAPL"],
  "0x1472f60EEf4f476D1cA842Db0a112807eaaA6a15": ["S-Microsoft", "S-MSFT"],
  "0x70A304C8a3170d5D096E65Bed4AE9757fE12797A": ["S-Alphabet", "S-GOOGL"],
  "0x33558d8Ab9054353f884EdB81d7893bB5cDabF23": ["S-Meta", "S-META"],
  "0x5aA2dF78cB182f347400a07F836F385b371D8561": ["S-MicroStrategy", "S-MSTR"],
  "0xaE0E50303d0Ad6bF1A223f559454D4dB38686926": ["S-Circle", "S-CRCL"],
  "0x965cD45a9FA79CF8D2B68c8D9438058f16A9395f": ["S-Coinbase", "S-COIN"],
  "0x8b0152dBb45a31E2E82f343c32384289EA6DD0C5": ["S-Palantir", "S-PLTR"],
  "0xffbaF1F0819643533D3eC1d016e9541a8bD10B28": ["S-SP500", "S-SPY"],
  "0xd3Cd28fd15107984fBe14121a01794eeb40625cD": ["S-Nasdaq", "S-QQQ"],
  "0xf38C5eB08cB4ea9b47D783a46318766341750Fa4": ["S-Micron Technology", "S-MU"],
  "0x69F950062bfeF67ef54F2D0E2c2A8BE2093178F7": ["S-Costco", "S-COST"],
  "0x0d65C37B322436A3E52F276C4bCb86c51B9C5A39": ["S-Taiwan Semiconductor Manufacturing", "S-TSM"],
  "0x847e295c25838a5a9D23ce8743F5661bD0261A7E": ["S-iShares 0-3 Month Treasury Bond", "S-SGOV"],
};

test("every listed Uni stock gets its S- name and symbol, as in the deploy kit's table", () => {
  for (const [token, [name, symbol]] of Object.entries(TABLE)) {
    const m = SN.starknetCopyMeta({ home: ARC, homeToken: token, name: "ignored", symbol: "ignored" });
    assert.deepEqual(m, { name, symbol, stock: true }, token);
    // the spec's bytes32 form and any letter case resolve the same stock
    assert.deepEqual(SN.starknetCopyMeta({ home: ARC, homeToken: pad32(token), name: "x", symbol: "x" }), m);
    assert.deepEqual(SN.starknetCopyMeta({ home: ARC, homeToken: token.toLowerCase(), name: "x", symbol: "x" }), m);
  }
  assert.equal(SN.STOCK_COPY_PREFIX, "S-");
});

test("anything that is not a Uni stock on its home chain keeps home's name exactly", () => {
  const cat = { name: "Fork Cat", symbol: "FCAT" };
  assert.deepEqual(SN.starknetCopyMeta({ home: ARC, homeToken: "0x1111111111111111111111111111111111111111", ...cat }), { ...cat, stock: false });
  // a Uni stock's address on another home chain is not that stock
  assert.deepEqual(SN.starknetCopyMeta({ home: 8453, homeToken: NVDA, ...cat }), { ...cat, stock: false });
  // malformed or out-of-range home tokens never throw, never match
  for (const t of ["", "0x", "nope", `0x1${"0".repeat(40)}`, "0x0"]) assert.deepEqual(SN.starknetCopyMeta({ home: ARC, homeToken: t, ...cat }), { ...cat, stock: false }, t);
});

test("planCopy builds a Uni stock's copy with the S- names; the Arc names would be another address", () => {
  const id = { home: ARC, homeToken: NVDA, deployer: "0x2222222222222222222222222222222222222222", name: "Uni NVIDIA", symbol: "UniNVDA", decimals: 18, evm: [ARC] };
  const plan = SN.planCopy("mainnet", id, ACCOUNT, 0);
  assert.equal(plan.name, "S-NVIDIA");
  assert.equal(plan.symbol, "S-NVDA");
  assert.deepEqual(plan.ctor, SN.copyCtor("mainnet", { name: "S-NVIDIA", symbol: "S-NVDA", decimals: 18 }, ACCOUNT));
  const joined = plan.ctor.join(",");
  assert.ok(joined.includes(E.byteArray("S-NVIDIA").join(",")) && joined.includes(E.byteArray("S-NVDA").join(",")));
  assert.ok(!joined.includes(E.byteArray("Uni NVIDIA").join(",")));
  // the old behaviour (the Arc name copied) lands elsewhere: the Arc router must enroll THIS address
  const arcNamed = SN.copyAddress("mainnet", ACCOUNT, plan.salt, SN.copyCtor("mainnet", { name: "Uni NVIDIA", symbol: "UniNVDA", decimals: 18 }, ACCOUNT));
  assert.notEqual(plan.address, arcNamed);
  // MultiChainPanel plans with the token address, StarknetMember with the spec's bytes32: same copy, same address
  assert.equal(SN.planCopy("mainnet", { ...id, homeToken: pad32(NVDA) }, ACCOUNT, 0).address, plan.address);
  // the name the caller passes does not matter for a stock (the catalog decides)
  assert.equal(SN.planCopy("mainnet", { ...id, name: "anything", symbol: "ANY" }, ACCOUNT, 0).address, plan.address);
});

test("planCopy of a non-stock token is unchanged (home's name in the constructor)", () => {
  const id = { home: 8453, homeToken: "0x1111111111111111111111111111111111111111", deployer: "0x2222222222222222222222222222222222222222", name: "Fork Cat", symbol: "FCAT", decimals: 18, evm: [56, 8453] };
  const plan = SN.planCopy("mainnet", id, ACCOUNT, 7);
  assert.equal(plan.name, "Fork Cat");
  assert.deepEqual(plan.ctor, SN.copyCtor("mainnet", { name: "Fork Cat", symbol: "FCAT", decimals: 18 }, ACCOUNT));
  assert.equal(plan.address, SN.copyAddress("mainnet", ACCOUNT, plan.salt, plan.ctor));
});

// the state a correct copy leaves (as in scripts/multichain-starknet.test.mjs), for an Arc route
const ROUTER = "0x00000000000000000000000000000000000000000000000000000000000a11ce";
const readOf = (name, symbol) => ({
  classHash: W.syntheticClass, owner: "0x0", ism: W.ism, hook: W.hook, mailbox: W.mailbox, decimals: 18, name, symbol,
  domains: [ARC], routers: { [ARC]: ROUTER }, gas: { [ARC]: SN.STARKNET_GAS_TO_HOME }, totalSupply: 5n,
});
const expectOf = (homeToken) => ({ net: "mainnet", home: ARC, homeToken, name: "Uni NVIDIA", symbol: "UniNVDA", decimals: 18, routers: { [ARC]: ROUTER }, maxSupply: 5n });

test("checkStarknetMember: a Uni stock's copy must carry the S- names", () => {
  assert.deepEqual(SN.checkStarknetMember(readOf("S-NVIDIA", "S-NVDA"), expectOf(NVDA)), []);
  assert.deepEqual(SN.checkStarknetMember(readOf("S-NVIDIA", "S-NVDA"), expectOf(pad32(NVDA))), []);
  // the Arc names (what the old setup code would have built) are refused, with words that say what is expected
  const p = SN.checkStarknetMember(readOf("Uni NVIDIA", "UniNVDA"), expectOf(NVDA));
  assert.deepEqual(p, ["Its name or symbol isn't the Starknet stock name (S-NVIDIA / S-NVDA)."]);
  // half right is still wrong; another stock's S- name too
  assert.equal(SN.checkStarknetMember(readOf("S-NVIDIA", "UniNVDA"), expectOf(NVDA)).length, 1);
  assert.equal(SN.checkStarknetMember(readOf("S-Tesla", "S-TSLA"), expectOf(NVDA)).length, 1);
  assert.deepEqual(SN.checkStarknetMember(readOf("S-Tesla", "S-TSLA"), { ...expectOf(TSLA), name: "Uni Tesla", symbol: "UniTSLA" }), []);
});

test("checkStarknetMember: every other copy is checked against home's name exactly as before", () => {
  const cat = "0x1111111111111111111111111111111111111111";
  const e = { ...expectOf(cat), name: "Fork Cat", symbol: "FCAT" };
  assert.deepEqual(SN.checkStarknetMember(readOf("Fork Cat", "FCAT"), e), []);
  assert.deepEqual(SN.checkStarknetMember(readOf("S-Fork Cat", "S-FCAT"), e), ["Its name or symbol differs from home's."]);
  // a caller that passes no homeToken keeps the old rule, even for a stock address (nothing silently loosens)
  const { homeToken: _drop, ...noToken } = expectOf(NVDA);
  assert.deepEqual(SN.checkStarknetMember(readOf("Uni NVIDIA", "UniNVDA"), noToken), []);
  assert.deepEqual(SN.checkStarknetMember(readOf("S-NVIDIA", "S-NVDA"), noToken), ["Its name or symbol differs from home's."]);
});

test("the server's mirror list and the token page both check with the home token", () => {
  const m = src("lib/server/starknet/mirrors.ts");
  assert.match(m, /checkStarknetMember\(read, \{ net: "mainnet", home: ARC, homeToken: arcToken,/);
  assert.match(m, /copyName: meta\.name, copySymbol: meta\.symbol/);
  assert.match(src("components/multichain/StarknetMember.tsx"), /checkStarknetMember\(r, \{ net: net\.net, home: p\.spec\.home, homeToken: p\.spec\.homeToken,/);
  // both planners go through planCopy (which applies the rule); nobody builds a copy constructor by hand in the UI
  for (const f of ["components/multichain/StarknetMember.tsx", "components/multichain/MultiChainPanel.tsx"]) assert.doesNotMatch(src(f), /copyCtor\(/, f);
});
