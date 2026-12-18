// Fixes from the 2026-12-07 STARKPad client audit, pinned: the STARKPad account's signing guard + confirm sheet (H1),
// the starknet pages' report-only CSP (M1), key derivation from the raw signature, as snap10 (M2, canonicalization reverted), look-alike tickers
// refused at launch and flagged on the board (M3), and www.starkpad.fun redirected to the apex (L1).
// Throwaway keys only; nothing touches the network.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
register(new URL("./alias-hook.mjs", import.meta.url));
register(new URL("./ts-esm-hook.mjs", import.meta.url)); // signPolicy.ts now has an extensionless sibling import
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const P = await import("../lib/starknet/signPolicy.ts");
const S = await import("../lib/starknet/tokenSearch.ts");
const V = await import("../lib/starknet/virtualAccount.ts");
const { privateKeyToAccount } = await import("viem/accounts");
const { recoverMessageAddress } = await import("viem");

// ── H1: signing guard ────────────────────────────────────────────────────────────────────────
const SELF = "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c";
const EVIL = "0x0666";
const FEE = "0x0abc";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
const TOKEN = "0x0123456789";
const EKR = "0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e";
const AVNU = "0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f";
const PAD = "0x0777";
const ROUTER = "0x0888";
const policy = { self: SELF, feeRecipients: [FEE], contracts: { [EKR]: "ekuboRouter", [AVNU]: "avnu", [PAD]: "curvePad", [ROUTER]: "router" } };
const h = (n) => "0x" + BigInt(n).toString(16);
const u = (n) => [h(BigInt(n) & ((1n << 128n) - 1n)), h(BigInt(n) >> 128n)];
const call = (contract_address, entry_point, calldata) => ({ contract_address, entry_point, calldata });
const E = 10n ** 18n;
// lib/starknet/ekubo.ts swapCalls + the app fee transfer (lib/server/starknet/swap.ts ekuboCalls)
const ekuboSwap = ({ fee = 3n * E / 1000n, feeTo = FEE, min = 5n * E, to = SELF, clear = true } = {}) => [
  ...(fee ? [call(STRK, "transfer", [feeTo, ...u(fee)])] : []),
  call(STRK, "transfer", [EKR, ...u(E)]),
  call(EKR, "swap", [STRK, TOKEN, "0x1", "0x2", "0x0", ...u(1n), "0x0", STRK, h(E), "0x0"]),
  call(EKR, "clear_minimum_to_recipient", [TOKEN, ...u(min), to]),
  ...(clear ? [call(EKR, "clear", [STRK])] : []),
];
// lib/starknet/avnu.ts verifyAvnu shape
const avnu = ({ approve = E, sell = E, min = 5n, beneficiary = SELF, bps = 30, feeTo = FEE } = {}) => [
  call(STRK, "approve", [AVNU, ...u(approve)]),
  call(AVNU, "multi_route_swap", [STRK, ...u(sell), TOKEN, ...u(10n), ...u(min), beneficiary, h(bps), bps ? feeTo : "0x0", "0x1", "0x0"]),
];

test("H1: the app's own swap shapes sign without asking", () => {
  assert.equal(P.reviewCalls(ekuboSwap(), policy).auto, true);
  assert.equal(P.reviewCalls(ekuboSwap({ fee: 0n }), policy).auto, true);
  assert.equal(P.reviewCalls(avnu(), policy).auto, true);
  assert.equal(P.reviewCalls([call(STRK, "approve", [PAD, ...u(E)]), call(PAD, "buy_exact_in", [TOKEN, ...u(E), ...u(7n), SELF])], policy).auto, true);
  assert.equal(P.reviewCalls([call(TOKEN, "approve", [ROUTER, ...u(E)]), call(ROUTER, "swap", [TOKEN, ...u(E), STRK, ...u(9n), SELF, "0x1", "0x1"])], policy).auto, true);
  // the pool takes the whole input (refundIn: false): a swap of exactly the amount paid in
  assert.equal(P.reviewCalls(ekuboSwap({ clear: false }), policy).auto, true);
});

test("H1: anything outside the policy is NOT auto-signed", () => {
  const no = (calls, why) => { const r = P.reviewCalls(calls, policy); assert.equal(r.auto, false, why); return r; };
  no([call(STRK, "transfer", [EVIL, ...u(E)])], "transfer to a stranger");
  no([call(STRK, "approve", [AVNU, ...u((1n << 256n) - 1n)]), avnu()[1]], "unlimited approval");
  no([call(STRK, "approve", [EVIL, ...u(E)]), avnu()[1]], "approval to an unknown spender");
  no(avnu({ approve: 2n * E }), "approval above what the swap pulls");
  no(avnu({ beneficiary: EVIL }), "AVNU paying someone else");
  no(avnu({ min: 0n }), "AVNU with no minimum");
  no(avnu({ feeTo: EVIL }), "AVNU integrator fee to a stranger");
  no(ekuboSwap({ to: EVIL }), "Ekubo payout to someone else");
  no(ekuboSwap({ min: 0n }), "Ekubo with no minimum");
  no(ekuboSwap({ feeTo: EVIL }), "fee to an unknown wallet");
  no(ekuboSwap({ fee: E / 10n }), "fee above 2% of the trade");
  no([call(STRK, "transfer", [EKR, ...u(E)]), call(EKR, "swap", [STRK, TOKEN, "0x1", "0x2", "0x0", ...u(1n), "0x0", STRK, h(1n), "0x0"])], "input left in Ekubo's router");
  no([call(PAD, "buy_exact_in", [TOKEN, ...u(E), ...u(7n), EVIL])], "curve buy for someone else");
  no([call(TOKEN, "transfer_from", [SELF, EVIL, ...u(E)])], "transfer_from");
  const r = no([call("0x0999", "claim", ["0x1"])], "unknown contract");
  assert.equal(r.reviews[0].ok, false);
  assert.match(r.reviews[0].why, /contract or function STARKPad doesn.t know/);
  // the user's own bundle wallets: transfers to them pass once linked in this tab
  assert.equal(P.reviewCalls([call(STRK, "transfer", ["0x0555", ...u(E)])], { ...policy, linked: ["0x555"] }).auto, true);
});

test("H1: the account asks before anything outside the policy, and ?execute= waits for a click", () => {
  const c = read("lib/client/virtualStarknet.ts");
  const ex = c.slice(c.indexOf("async function execute("));
  const guard = ex.indexOf("reviewCalls(calls, starkpadSignPolicy(");
  assert.ok(guard > 0 && guard < ex.indexOf("sending.then"), "the guard runs before the send queue");
  assert.match(ex, /if \(!review\.auto\) \{[\s\S]*?confirmVirtualCalls\(review\.reviews\)[\s\S]*?throw new Error\("Signature cancelled/);
  const sheet = read("components/starknet/VirtualSignConfirm.tsx");
  assert.match(sheet, /Sign and send/);
  assert.doesNotMatch(sheet, /[\u{1F300}-\u{1FAFF}]/u, "no emojis");
  const pol = read("lib/client/virtualSignPolicy.ts");
  assert.match(pol, /process\.env\.NEXT_PUBLIC_STARKPAD_ROUTER/);
  assert.match(pol, /process\.env\.NEXT_PUBLIC_STARKPAD_FEE_RECIPIENT/);
  const o = read("components/starknet/orders/SnOrdersCard.tsx");
  const eff = o.slice(o.indexOf('params?.get("execute")'), o.indexOf("if (!LIVE_ORDERS_ENABLED)"));
  assert.doesNotMatch(eff, /execute\(x\)/, "a link never executes on load");
});

// ── M1: CSP ──────────────────────────────────────────────────────────────────────────────────
test("M1: starknet pages get a report-only CSP; framing stays blocked (enforced)", async () => {
  const cfg = createRequire(import.meta.url)("../next.config.js");
  const hs = await cfg.headers();
  const site = hs.find((x) => x.source === "/:path*").headers.find((x) => x.key === "Content-Security-Policy").value;
  assert.match(site, /frame-ancestors 'none'/);
  for (const src of ["/starknet", "/starknet/:path*", "/terminal/:path*"]) {
    const e = hs.find((x) => x.source === src);
    assert.ok(e, src);
    assert.deepEqual(e.headers.map((x) => x.key), ["Content-Security-Policy-Report-Only"], `${src}: report-only, nothing enforced`);
    const v = e.headers[0].value;
    assert.match(v, /script-src 'self'/);
    assert.match(v, /connect-src 'self' /);
    assert.match(v, /wss:\/\/\*\.walletconnect\.com/);
    assert.doesNotMatch(v, /connect-src[^;]* https: /, "no blanket https:");
  }
});

// ── M2: canonical signatures ─────────────────────────────────────────────────────────────────
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
test("M2 (reverted): the key comes from the RAW signature, byte-for-byte as web-snap10 derived it", async () => {
  const evm = privateKeyToAccount("0x" + "11".repeat(32)); // the existing test's throwaway key
  const msg = V.virtualMessage("evm", evm.address);
  const sig = await evm.signMessage({ message: msg });
  // pinned BEFORE the change (2026-12-07): existing users keep their accounts
  const PINNED = { address: "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c", publicKey: "0x07caa1747bdbf972dcd2d0873894bfc6d3597ee2c6e1ff310608fd6c623460b7" };
  const a = V.deriveVirtualAccount("evm", evm.address, sig);
  assert.equal(a.address, PINNED.address);
  assert.equal(a.publicKey, PINNED.publicKey);
  assert.equal(V.canonicalEvmSignature, undefined, "no canonicalization helper left to call");
  const r = sig.slice(2, 66), s = sig.slice(66, 130), v = parseInt(sig.slice(130), 16);
  const v01 = "0x" + r + s + (v - 27).toString(16).padStart(2, "0");
  const highS = "0x" + r + (N - BigInt("0x" + s)).toString(16).padStart(64, "0") + (v === 27 ? "1c" : "1b");
  const upper = "0x" + sig.slice(2).toUpperCase();
  // web-snap10's own output for each encoding (computed with web-snap10/lib/starknet/virtualAccount.ts, 2026-12-07):
  // a wallet that answered v 0/1 or high s owns a DIFFERENT account than the v 27/28 low-s one, and must keep it.
  const SNAP10 = {
    v27: "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c",
    v01: "0x0622b5d76bd5ea69ad00337fd0ca8eedfa8091a975305a3888db02feafc4257e",
    highS: "0x0205d484c917e0a340efe0c88e4c1cdc09c0f4cc62b92c8d60c4232257696031",
    upper: "0x035f0be25541a471ff10cbbfbc1a2e1ee7b52ba9e81cd01b60a54ec5c73aab6c",
  };
  for (const [k, x] of Object.entries({ v27: sig, v01, highS, upper })) {
    assert.equal((await recoverMessageAddress({ message: msg, signature: x })).toLowerCase(), evm.address.toLowerCase(), `${k} verifies`);
    assert.equal(V.deriveVirtualAccount("evm", evm.address, x).address, SNAP10[k], `${k}: the snap10 account`);
  }
  // Solana (ed25519 is not malleable): pinned unchanged
  const { ed25519 } = await import("@noble/curves/ed25519");
  const sec = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const sol = "9C6hybhQ6Aycep9jaUnP6uL9ZYvDjUp1aSkFWPUFJtpj";
  const ss = "0x" + Buffer.from(ed25519.sign(new TextEncoder().encode(V.virtualMessage("solana", sol)), sec)).toString("hex");
  assert.equal(V.deriveVirtualAccount("solana", sol, ss).address, "0x050f5211ab02917688e9bbd26d2e7d6e7e5eab451f82ee5760e6a047c18ce8bb");
});

// ── M3: look-alike tickers ───────────────────────────────────────────────────────────────────
test("M3: tickers and names that read as a protected ticker are caught (digits and other scripts folded, not stripped)", () => {
  const cases = { "STARKPAD": "STARKPAD", "5TARKPAD": "STARKPAD", "STARKPAD1": "STARKPAD", "STARK PAD": "STARKPAD", "ꓢTARKPAD": "STARKPAD", "STARKPAᎠ": "STARKPAD", "ЅТАRКРАD": "STARKPAD",
    "U5DC": "USDC", "USDꓚ": "USDC", "W8TC": "WBTC", "3TH": "ETH", "ETꓧ": "ETH", "ΕΤΗ": "ETH", "5TRK": "STRK", "ꓢTRK": "STRK", "U5DT": "USDT", "D4I": "DAI", "1ORDS": "LORDS" };
  for (const [t, want] of Object.entries(cases)) assert.equal(S.protectedLookalike(t), want, t);
  for (const t of ["PEPE", "STARK", "WOOF", "ETHER", "USD", "STARKPADX", "BTC"]) assert.equal(S.protectedLookalike(t), "", t);
  assert.equal(S.protectedLookalike("MOON", "Stark Pad"), "STARKPAD", "a name counts too");
  // board rows: flagged unless official / featured
  assert.equal(S.boardRowLookalike({ symbol: "5TARKPAD", name: "x", source: "starkpad" }), "STARKPAD");
  assert.equal(S.boardRowLookalike({ symbol: "STARKPAD", name: "STARKPad", source: "starkpad", official: true }), "");
  assert.equal(S.boardRowLookalike({ symbol: "USDC", name: "USD Coin", source: "featured" }), "");
  // search still flags them
  const hit = (symbol, trust) => ({ address: "0x1", symbol, name: "", logo: "", trust, priceUsd: null, liqUsd: null, mcapUsd: null, group: "all", lookalike: false });
  assert.deepEqual(S.flagLookalikes([hit("5TARKPAD", "starkpad"), hit("ꓢTRK", "unverified"), hit("WOOF", "listed")]).map((x) => x.lookalike), [true, true, false]);
});

test("M3: both launch planners refuse them (owner exempt) and the board shows the flag", () => {
  for (const f of ["lib/server/starknet/launch.ts", "lib/server/starknet/curve.ts"]) {
    const c = read(f);
    assert.match(c, /import \{ protectedLookalike \} from "\.\.\/\.\.\/starknet\/tokenSearch";/, f);
    // (launch.ts: inside launchNameProblem, which the planner AND the listing call since the launch-flow audit #1)
    assert.match(c, /const lookalike = isPlatformOwner\(creator\) \? "" : protectedLookalike\(symbol, name\);\n\s+if \(lookalike\) (throw bad\(|return )`reserved:/, f);
  }
  assert.match(read("lib/server/starknet/launch.ts"), /const nameProblem = launchNameProblem\(name, symbol, creator\);\n\s+if \(nameProblem\) throw bad\(nameProblem\);/);
  const b = read("components/starknet/TerminalBoard.tsx");
  assert.equal((b.match(/<LookalikePill r=\{r\} \/>/g) ?? []).length, 2, "both board row layouts");
  assert.match(b, /boardRowLookalike\(r\)/);
});

// ── L1: www ──────────────────────────────────────────────────────────────────────────────────
test("L1: www.starkpad.fun redirects to the apex and never offers the account", async () => {
  assert.equal(V.isVirtualHost("www.starkpad.fun"), false);
  assert.equal(V.isVirtualHost("starkpad.fun"), true);
  const prev = process.env.NEXT_PUBLIC_BASE_PATH;
  process.env.NEXT_PUBLIC_BASE_PATH = "/launchpad";
  const req = createRequire(import.meta.url);
  delete req.cache[req.resolve("../next.config.js")];
  try {
    const r = await req("../next.config.js").redirects();
    assert.deepEqual(r[0], { source: "/:path*", has: [{ type: "host", value: "www\\.starkpad\\.fun" }], destination: "https://starkpad.fun/:path*", basePath: false, permanent: false });
  } finally {
    if (prev === undefined) delete process.env.NEXT_PUBLIC_BASE_PATH; else process.env.NEXT_PUBLIC_BASE_PATH = prev;
    delete req.cache[req.resolve("../next.config.js")];
  }
});

// ── H1 follow-up: bundle funding of the user's own wallets passes the guard ─────────────────────
test("H1: bundle funding trusts the user's own bundle wallets (keys in this tab) and the referrer only as a fee", () => {
  // the shape lib/client/bundle/starknetAdapter.ts fundChunkCalls signs: each wallet's STRK + the 0.5% fee (80% platform, 20% referrer)
  const W1 = "0x0aaa1", W2 = "0x0aaa2", REF = "0x0bbb";
  const legs = [call(STRK, "transfer", [W1, ...u(10n * E)]), call(STRK, "transfer", [W2, ...u(10n * E)])];
  const fee = (20n * E * 50n) / 10_000n;
  const calls = [...legs, call(STRK, "transfer", [FEE, ...u((fee * 8n) / 10n)]), call(STRK, "transfer", [REF, ...u((fee * 2n) / 10n)])];
  assert.equal(P.reviewCalls(calls, policy).auto, false, "untrusted: confirm sheet");
  const trusted = { ...policy, linked: [W1, W2], feeRecipients: [FEE, REF] };
  assert.equal(P.reviewCalls(calls, trusted).auto, true, "own wallets + referrer fee: no sheet");
  assert.equal(P.reviewCalls([call(STRK, "transfer", [REF, ...u(E)])], trusted).auto, false, "a referrer never receives more than a fee");
  const a = read("lib/client/bundle/starknetAdapter.ts");
  assert.match(a, /async function trustOwnWallets\([\s\S]*?\.filter\(\(w\) => !!w\.secret\)[\s\S]*?trustVirtualRecipients\(own\);\n\s+if \(referrer\) m\.trustVirtualRecipients\(\[referrer\], \{ feeOnly: true \}\);/);
  assert.match(a, /await trustOwnWallets\(legs\.map\(\(l\) => l\.wallet\), referrer\);/, "fund()");
  assert.match(a, /if \(p\.source\.kind === "owner" && p\.own\) await trustOwnWallets\(/, "fundAsset()");
  assert.match(read("components/bundle/StarknetDesk.tsx"), /onLeg: p\.onLeg, own: targets \}\)/);
  const v = read("lib/client/virtualStarknet.ts");
  assert.match(v, /starkpadSignPolicy\(info\.address, \[\.\.\.linkedRecipients\], \[\.\.\.feeLikeRecipients\]\)/);
});

// ── pre-ship checks (2026-12-07 #7/#8) ───────────────────────────────────────────────────────
const BUILD_ENV_PRESENT = existsSync(new URL("../fly/starkpad.build.env", import.meta.url)); // withheld from CI
test("build env carries the public fee wallet + router the signing guard reads; the CSP lists the browser's read hosts", (t) => {
  if (!BUILD_ENV_PRESENT) return t.skip("skipped: input withheld from CI (fly/starkpad.build.env is not shipped to the runner)");
  const env = read("fly/starkpad.build.env");
  const v2 = JSON.parse(read("lib/starknet/v2.json"));
  const fee = /^NEXT_PUBLIC_STARKPAD_FEE_RECIPIENT=(0x[0-9a-fA-F]{1,64})$/m.exec(env)?.[1];
  assert.ok(fee, "NEXT_PUBLIC_STARKPAD_FEE_RECIPIENT in fly/starkpad.build.env (every build sources it)");
  assert.equal(BigInt(fee), BigInt(v2.platformRecipient), "the platform fee wallet");
  assert.match(env, /^NEXT_PUBLIC_STARKPAD_ROUTER=0x0?3481bc59[0-9a-f]+35ee$/m, "the StarkPad Router");
  assert.doesNotMatch(env, /^STARKPAD_ROUTER=/m, "only the public copy: the server's router stays its runtime secret's choice");
  const cfg = read("next.config.js");
  for (const h of ["https://api.geckoterminal.com", "https://*.arc.io", "https://arc.gateway.tenderly.co"]) assert.ok(cfg.includes(h), h);
});
