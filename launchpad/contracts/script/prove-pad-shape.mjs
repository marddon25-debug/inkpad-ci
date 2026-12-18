#!/usr/bin/env node
/**
 * THE SILENT DECODE, MEASURED AGAINST A REAL PAD.
 *
 *   (stage first - see script/BscAppPath.s.sol)
 *   node script/prove-pad-shape.mjs
 *
 * `Launchpad.LaunchView` gained a `gradV2` bool in the MIDDLE of the struct when the v2
 * graduation venue landed. Every member is a static type, so the struct is encoded inline as a
 * flat run of words and the app's hand-copied ABI was one word short. That does not throw. It
 * SHIFTS - and a shifted `pool` is not a small error, it is the address every quote, chart,
 * DAO gate and "is this one of ours" check reads.
 *
 * This script proves both halves against the pad staged on the fork, using
 * `web/lib/padShape.ts` itself:
 *   1. the LEGACY ABI decodes a real, graduated launch into a `pool` of 0x…01 - i.e. the app
 *      before this fix was reading the gradV2 flag as the venue address, silently;
 *   2. `padAbiFor` picks the modern ABI against that pad, and picks the LEGACY one when the
 *      probe answers with a pre-gradV2 pad's narrower struct, which is what keeps the
 *      already-deployed testnet chains working;
 *   3. THE AMBIGUOUS PROBE (section 2b), which this file never had. Sections 1 and 2 are the
 *      two happy paths: a pad that answers. The failure that took the whole site down was a
 *      pad that answered NOTHING - and under the old two-decode probe, silence and a narrow
 *      pad produced identical evidence, so the legacy shape was cached for a chain id that
 *      never expires and every launch vanished from every surface until the process
 *      restarted. A shape harness that only tests shapes cannot see it.
 */

import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = resolve(here, "..");
const WEB = resolve(here, "../../web");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8557";
const fail = (m) => {
  console.error(`FAIL: ${m}`);
  process.exit(1);
};

// The app's own module, compiled by the app's own tsc. CommonJS so node can resolve the
// extensionless relative import tsc emits for ./generated/launchpad.abi.
const outDir = mkdtempSync(join(tmpdir(), "padshape-"));
execFileSync("npx", ["tsc", "lib/padShape.ts", "--outDir", outDir, "--module", "commonjs", "--target", "es2020", "--skipLibCheck", "--esModuleInterop"], {
  cwd: WEB,
  stdio: "inherit",
});
// The module encodes its own probe calldata now (it measures a WIDTH, so it needs the bytes
// rather than a decode), which makes viem a RUNTIME import rather than a type-only one. Link
// the app's own node_modules beside the compiled output so it resolves the app's own viem -
// nothing is written inside web/, and no second copy of viem enters this proof.
symlinkSync(join(WEB, "node_modules"), join(outDir, "node_modules"), "dir");
const req = createRequire(import.meta.url);
const { padAbiFor, legacyLaunchpadAbi, GENERATED_ABI_HAS_GRAD_V2, PAD_SHAPE_MEASURABLE } = req(join(outDir, "padShape.js"));
const { launchpadAbi } = req(join(outDir, "generated/launchpad.abi.js"));
if (!GENERATED_ABI_HAS_GRAD_V2) fail("the generated ABI has no gradV2 - regenerate it (contracts/script/sync-web-abis.mjs)");
if (PAD_SHAPE_MEASURABLE !== true) fail("padShape says it cannot tell the two widths apart in this build - see the console warning it prints");

const fx = JSON.parse(readFileSync(resolve(CONTRACTS, "deployments/bsc-fork-apppath.json"), "utf8"));
const { createPublicClient, http, parseAbi } = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const chain = { id: 56, name: "bsc-fork", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });

const read = (abi) => pub.readContract({ address: fx.launchpad, abi, functionName: "getLaunch", args: [fx.token] });
/** getLaunch(address) calldata, hand-encoded so the raw-word check below depends on no ABI. */
const encodeGetLaunch = (token) => `b3964f23${token.slice(2).toLowerCase().padStart(64, "0")}`; // cast sig "getLaunch(address)"

// ── 1. what each ABI makes of the SAME bytes ─────────────────────────────────────────
const modern = await read(launchpadAbi);
if (modern.pool.toLowerCase() !== String(fx.pair).toLowerCase()) fail(`the modern ABI did not read the pair: ${modern.pool}`);
if (modern.gradV2 !== true) fail("the staged launch does not report gradV2 - the fixture is stale");
console.log(`modern ABI: pool ${modern.pool}  gradV2 ${modern.gradV2}`);

// The app's ABI before the regeneration. It cannot read this pad AT ALL: the shift hands the
// pool ADDRESS to the `tickLower` int24 slot and viem refuses to make a JS number of it. The
// error names nothing that points at the cause, which is what makes a stale ABI expensive.
let legacyErr = "";
try {
  await read(legacyLaunchpadAbi);
} catch (e) {
  legacyErr = (e.cause?.shortMessage ?? e.shortMessage ?? e.message).split("\n")[0];
}
if (!legacyErr) fail("the pre-gradV2 ABI read this pad without complaint - then there is nothing to fix");
console.log(`legacy ABI: could not read this launch - ${legacyErr}`);

// And the shift itself, off the raw bytes, so "one word out" is measured rather than argued.
const raw = await pub.call({ to: fx.launchpad, data: `0x${encodeGetLaunch(fx.token)}` });
const words = (raw.data ?? "0x").slice(2).match(/.{64}/g) ?? [];
if (words.length !== 17) fail(`expected a 17-word struct from a modern pad, got ${words.length}`);
const legacyComponents = legacyLaunchpadAbi.find((e) => e.name === "getLaunch").outputs[0].components;
if (legacyComponents[9].name !== "pool") fail("the legacy ABI's 10th field is not `pool` - this check is misaimed");
if (BigInt(`0x${words[9]}`) !== 1n) fail("word 10 of the answer is not the gradV2 flag");
if (`0x${words[10].slice(24)}`.toLowerCase() !== String(fx.pair).toLowerCase()) fail("word 11 is not the pair");
console.log("  ok - the pad answers gradV2 in word 10 and the pair in word 11; the old ABI reads word 10 as `pool`");

// ── 2. the selection ─────────────────────────────────────────────────────────────────
/** The probe transport the app uses on the server: one raw eth_call, returndata back. */
const rawProbe = (data) => pub.call({ to: fx.launchpad, data }).then((r) => r.data);
const modernPicked = await padAbiFor(56, rawProbe);
if (modernPicked !== launchpadAbi) fail("padAbiFor did not pick the modern ABI against a modern pad");
console.log("  ok - padAbiFor picks the modern ABI against this pad");

const zeroWords = (n) => "0x" + "0".repeat(64 * n);

// ── 2a. A PRE-gradV2 PAD'S ANSWER, BUILT OUT OF A REAL ONE ───────────────────────────
//
// This section used to hand `padAbiFor` a `zeroWords(16)` stub, whose only property is its
// LENGTH. That proves the counter counts, and nothing about the thing the counter is for:
// that the narrow ABI, applied to what a narrow pad really sends, yields the same sixteen
// fields the wide ABI reads off the wide answer. A stub of the right length would pass
// identically if `legacyLaunchpadAbi` had dropped the wrong field, or two fields, or
// reordered them - the exact failures a derived ABI can have.
//
// So the legacy answer is DERIVED FROM THE MODERN ONE: take the 17 words this real,
// graduated launch just returned and delete word 10, the `gradV2` flag. That is bit-for-bit
// what a pad without the field encodes for the same launch, because every member of
// `LaunchView` is a static single-word type and the struct is a flat run of words - the same
// property `MODERN_WORDS` in padShape.ts checks before it will count anything.
const GRAD_V2_WORD = 9; // measured above: word 10 of the answer is the gradV2 flag
const legacyAnswer = "0x" + words.filter((_, i) => i !== GRAD_V2_WORD).join("");
if ((legacyAnswer.length - 2) / 64 !== 16) fail("the derived legacy answer is not 16 words");

// AND ALL SIXTEEN FIELDS SURVIVE THE DELETION, decoded rather than asserted about. This is
// the check the harness never had: `legacyLaunchpadAbi` is `launchpadAbi` with one component
// filtered out, and if that filter ever takes the wrong one, the width stays 16 and every
// value moves.
const { decodeFunctionResult } = await import(`file://${join(WEB, "node_modules/viem/_esm/index.js")}`);
const legacyDecoded = decodeFunctionResult({ abi: legacyLaunchpadAbi, functionName: "getLaunch", data: legacyAnswer });
const modernComponents = launchpadAbi.find((e) => e.type === "function" && e.name === "getLaunch").outputs[0].components;
const shared = modernComponents.filter((c) => c.name !== "gradV2").map((c) => c.name);
if (shared.length !== 16) fail(`the modern struct minus gradV2 is ${shared.length} fields, not 16`);
if (Object.keys(legacyDecoded).length !== 16) fail(`the legacy decode produced ${Object.keys(legacyDecoded).length} fields, not 16`);
for (const name of shared) {
  const a = modern[name];
  const b = legacyDecoded[name];
  if (String(a) !== String(b)) fail(`field \`${name}\` moved when gradV2 was deleted: modern ${a} vs legacy ${b}`);
}
if ("gradV2" in legacyDecoded) fail("the legacy decode still produced a gradV2 field");
// The control for the control: the deletion has to have been LOAD-BEARING. If the same 16
// values came back from the untouched 17-word answer, the loop above would prove nothing.
let wideRefusedTheNarrowAnswer = false;
try {
  decodeFunctionResult({ abi: launchpadAbi, functionName: "getLaunch", data: legacyAnswer });
} catch {
  wideRefusedTheNarrowAnswer = true;
}
if (!wideRefusedTheNarrowAnswer) fail("the modern ABI decoded a 16-word answer, so the two shapes are not actually distinguishable here");
console.log(`  ok - a real pad's answer minus the gradV2 word decodes under the legacy ABI into the same 16 fields (${shared.slice(0, 4).join(", ")}, …, ${shared[15]})`);

// And THAT is what the selection is fed - a pre-gradV2 pad simulated at the only place its
// shape is observable: it answers with one word fewer, and the words are a real launch's.
let legacyProbes = 0;
const picked = await padAbiFor(999999, async () => {
  legacyProbes++;
  return legacyAnswer;
});
if (picked !== legacyLaunchpadAbi) fail("padAbiFor did not fall back to the legacy ABI for a pre-gradV2 pad");
if (legacyProbes !== 1) fail(`the width is one call, not one call per candidate shape: saw ${legacyProbes}`);
// And it is remembered: a second call must not re-probe.
await padAbiFor(999999, async () => fail("padAbiFor re-probed a chain it had already resolved"));
console.log("  ok - padAbiFor falls back for a pre-gradV2 pad, and caches the answer");

// ── 2b. THE AMBIGUOUS PROBE: silence must not be mistaken for a shape ─────────────────
// The case this file did not have, and the one that emptied every surface. Under the old
// probe the two shapes were told apart by DECODING the same bytes twice, so a pad that did
// not answer at all produced the identical evidence to a narrow pad: the wide decode threw
// (nothing to decode), the narrow decode was tried, and against a modern pad's zeroed probe
// struct it SUCCEEDS - viem ignores the trailing word. `legacy` was then cached for a chain
// id, permanently, and every real launch threw on decode from that moment on.
//
// Four consecutive failures are what it took: one read plus viem's three retries, about
// 700ms. A rate limit is a window, not a coin flip.
{
  // FIRST: the ambiguity itself, measured on THIS pad rather than argued. The old probe's
  // whole evidence for "narrow pad" was that the narrow ABI decoded the probe answer. Against
  // the modern pad in front of us, it does - `getLaunch(address(0))` is 17 zero words, a
  // 16-field decode reads the first 16 and ignores the trailing one. So "the narrow decode
  // succeeded" was never evidence of anything, and this is the line that proves it.
  const ZERO_ADDR = "0x0000000000000000000000000000000000000000";
  const probeRaw = (await pub.call({ to: fx.launchpad, data: `0x${encodeGetLaunch(ZERO_ADDR)}` })).data ?? "0x";
  const probeWords = (probeRaw.length - 2) / 64;
  if (probeWords !== 17) fail(`the probe answer from a modern pad is ${probeWords} words, not 17 - this section is misaimed`);
  // The pad answers a non-launch with an EMPTY record rather than a revert, which is what
  // makes it a safe probe: the fields the shift would corrupt - `gradV2` and the `pool` and
  // `tick` words behind it - are all zero, so no value lands out of range and the narrow
  // decode has nothing to choke on. (Word 3 is `quote`, which the pad fills with the base
  // asset for any address; it is ahead of the divergence and cannot affect the decode.)
  const probeWordAt = (i) => BigInt(`0x${probeRaw.slice(2).slice(i * 64, i * 64 + 64)}`);
  for (const i of [9, 10, 11, 12]) {
    if (probeWordAt(i) !== 0n) fail(`word ${i + 1} of the probe answer is not zero, so this probe is not shift-safe`);
  }
  let narrowDecodedTheModernProbe = true;
  try {
    await pub.readContract({ address: fx.launchpad, abi: legacyLaunchpadAbi, functionName: "getLaunch", args: [ZERO_ADDR] });
  } catch {
    narrowDecodedTheModernProbe = false;
  }
  if (!narrowDecodedTheModernProbe) fail("the narrow ABI refused this modern pad's probe answer - then the old probe was not ambiguous and this section can go");
  console.log(`  measured: the narrow ABI decodes this MODERN pad's ${probeWords}-word probe answer without complaint`);

  // NOW the failure that produced. A rate limit is a WINDOW: the four attempts the wide probe
  // spends (one read plus viem's three retries, ~700ms) fall inside it, and the next call
  // lands after it. Under the old two-decode probe that sequence read as "the wide shape
  // throws, the narrow shape answers" - a pre-gradV2 pad - and cached `legacy` for a chain id
  // that never expires. Every real launch then threw on decode, /api/token-info and
  // /api/tokenlist went to 0 tokens, and nothing errored, so nothing said so.
  const DEAD_CHAIN = 424242;
  let attempts = 0;
  const flaky = async (data) => {
    attempts++;
    if (attempts <= 1) throw new Error("HTTP request failed. Status: 429"); // inside the window
    return (await pub.call({ to: fx.launchpad, data })).data; // the window has closed
  };
  const abi = await padAbiFor(DEAD_CHAIN, flaky);
  if (attempts === 0) fail("the ambiguous fixture never probed - the assertion below would prove nothing");
  if (abi === legacyLaunchpadAbi) fail("a chain that dropped one probe was resolved to the LEGACY shape - the exact defect this section is for");
  if (abi !== launchpadAbi) fail("a dropped probe must fall back to the modern ABI so the real call surfaces the real error");
  // And the assertion that matters more than which ABI came back: NOTHING WAS REMEMBERED. A
  // wrong answer that re-probes costs one round trip. A wrong answer that is cached for a
  // chain id costs every launch on that chain until the process restarts.
  let reprobed = false;
  const after = await padAbiFor(DEAD_CHAIN, async (data) => {
    reprobed = true;
    return flaky(data);
  });
  if (!reprobed) fail("a failed probe was CACHED: the chain was never asked again, which is the permanent-outage shape");
  if (after !== launchpadAbi) fail("the re-probe reached the real pad, measured 17 words, and still did not pick the modern ABI");
  console.log(`  ok - a dropped probe taught padAbiFor nothing (${attempts} calls), and the re-probe resolved the real pad`);

  // And the other half of the ambiguity, pointed the other way: a MODERN pad whose answer is
  // truncated, or empty, must not read as legacy either. `0x` is what an address with no code
  // returns - a wrong launchpad address in a chain config - and it is not 16 words.
  for (const [what, answer] of [["an empty answer (no code at that address)", "0x"], ["a truncated body", zeroWords(16) + "00"], ["a null", null]]) {
    let cached = false;
    const id = 424243 + what.length;
    const got = await padAbiFor(id, async () => answer);
    await padAbiFor(id, async () => {
      cached = true;
      return zeroWords(17);
    });
    if (got !== launchpadAbi) fail(`${what} was resolved to the legacy shape`);
    if (!cached) fail(`${what} was remembered as a shape`);
  }
  console.log("  ok - an empty, truncated or null answer is not a width, and is not remembered");

  // THE CONTROL. If the fixture above could not distinguish a real narrow pad from silence,
  // it would pass for the wrong reason. Sixteen real words, on a fresh chain id, must still
  // resolve to legacy and must still be cached - i.e. the harness is measuring the width and
  // not just refusing to decide.
  const narrow = await padAbiFor(424299, async () => zeroWords(16));
  if (narrow !== legacyLaunchpadAbi) fail("the control failed: 16 words no longer reads as a legacy pad");
  await padAbiFor(424299, async () => fail("the control's answer was not cached"));
  console.log("  ok - CONTROL: 16 real words still resolve to legacy and are still cached");

  // A single chain can expose its current pad and one or more legacy pads. Their bytecode,
  // and therefore their answer widths, can differ. Prove that resolving the first address
  // cannot poison the second address through a chain-only cache key.
  const SAME_CHAIN = 424300;
  let modernAddressProbes = 0;
  let legacyAddressProbes = 0;
  const modernSameChain = await padAbiFor(SAME_CHAIN, async () => {
    modernAddressProbes++;
    return zeroWords(17);
  }, "0x0000000000000000000000000000000000000017");
  const legacySameChain = await padAbiFor(SAME_CHAIN, async () => {
    legacyAddressProbes++;
    return zeroWords(16);
  }, "0x0000000000000000000000000000000000000016");
  if (modernSameChain !== launchpadAbi || legacySameChain !== legacyLaunchpadAbi) {
    fail("two pads on one chain did not retain their independent modern/legacy shapes");
  }
  await padAbiFor(SAME_CHAIN, async () => fail("the modern pad address was re-probed"), "0x0000000000000000000000000000000000000017");
  await padAbiFor(SAME_CHAIN, async () => fail("the legacy pad address was re-probed"), "0x0000000000000000000000000000000000000016");
  if (modernAddressProbes !== 1 || legacyAddressProbes !== 1) fail("per-pad shapes were not cached independently");
  console.log("  ok - current and legacy pad addresses on the same chain keep independent ABI shapes");
}

// ── 2c. THE EIGHTEENTH FIELD, which turns the classifier itself into the shift ────────
//
// Everything above holds while `LaunchView` is 17 words. Add an 18th static member and every
// derived quantity in padShape.ts still agrees with itself - `MODERN_WORDS` becomes 18,
// `GENERATED_ABI_HAS_GRAD_V2` is still true, `legacyLaunchpadAbi` is still "modern minus
// gradV2" - while the REAL pads deployed today, the ones that carry gradV2, answer in 17
// words. Seventeen is then `MODERN_WORDS - 1`, so every live pad is classified LEGACY and
// decoded with an ABI that has the new field and no gradV2: the identical silent shift this
// module exists to stop, arrived at through the guard rather than around it.
//
// Measured, not argued: the app's own module is recompiled against a generated ABI with one
// extra `uint256` on the end, and asked about a real 17-word answer.
{
  const nextDir = mkdtempSync(join(tmpdir(), "padshape18-"));
  mkdirSync(join(nextDir, "generated"), { recursive: true });
  cpSync(join(outDir, "padShape.js"), join(nextDir, "padShape.js"));
  cpSync(join(outDir, "generated/launchpad.abi.js"), join(nextDir, "generated/launchpad.abi.js"));
  symlinkSync(join(WEB, "node_modules"), join(nextDir, "node_modules"), "dir");
  const abiPath = join(nextDir, "generated/launchpad.abi.js");
  const src = readFileSync(abiPath, "utf8");
  // One extra static word at the END of the struct: the least disruptive change anyone would
  // make, and the one the width test cannot see.
  const patched = src.replace(
    /(\{\s*"?name"?:\s*"gradV2"[\s\S]*?\})/,
    `$1, { "name": "settlementEpoch", "type": "uint256", "internalType": "uint256" }`,
  );
  if (patched === src) fail("could not inject an 18th field into the generated ABI - the emitted shape changed");
  writeFileSync(abiPath, patched);
  const next = req(join(nextDir, "padShape.js"));
  const nextAbi = req(join(nextDir, "generated/launchpad.abi.js")).launchpadAbi;
  const nextComponents = nextAbi.find((e) => e.type === "function" && e.name === "getLaunch").outputs[0].components;
  if (nextComponents.length !== 18) fail(`the patched ABI has ${nextComponents.length} fields, not 18`);
  if (!next.GENERATED_ABI_HAS_GRAD_V2) fail("the patched ABI lost gradV2 - then this section is testing the wrong thing");

  // THE TRAP, stated as a measurement: this build would read a real pad's 17 words as
  // "one narrower than modern", which is the legacy signal.
  if (words.length !== nextComponents.length - 1) fail("the 18-field build does not actually mistake a 17-word pad for a narrow one - this section is misaimed");

  // AND THE GUARD REFUSES. Not "returns something plausible": it declines to classify, hands
  // back the generated ABI so the real call surfaces the real error, and remembers nothing.
  if (next.PAD_SHAPE_MEASURABLE !== false) fail("padShape still claims it can tell the widths apart with an 18-field struct");
  let probes = 0;
  const probe = async () => {
    probes++;
    return raw.data;
  };
  const got = await next.padAbiFor(777001, probe);
  if (got === next.legacyLaunchpadAbi) fail("THE TRAP: a live 17-word pad was classified LEGACY by an 18-field build");
  if (got !== nextAbi) fail("an unmeasurable build must fall back to the generated ABI so the real call surfaces the real error");
  await next.padAbiFor(777001, probe);
  // It never asks: a width it cannot name is not worth a round trip, and there is nothing to
  // remember either way. (If it ever did probe, the second call must still not be cached.)
  if (probes !== 0) fail(`an unmeasurable build spent ${probes} probe(s) on a width it cannot name`);
  console.log("  ok - an 18-field LaunchView stops the measurement instead of misreading every live pad");
  rmSync(nextDir, { recursive: true, force: true });
}

// ── 3. and what the app must read off the VENUE, now that the venue is a pair ────────
// `lib/server/read.ts` priced every graduated launch off `slot0()`. A pair does not have one,
// so the read reverted and the token dropped off the feed, the chart and its own page the
// moment it graduated. The replacement prices off the reserves; both halves are checked here.
const pairAbi = parseAbi([
  "function getReserves() view returns (uint112,uint112,uint32)",
  "function token0() view returns (address)",
  "function slot0() view returns (uint160,int24,uint16,uint16,uint16,uint8,bool)",
]);
let slot0Failed = false;
try {
  await pub.readContract({ address: fx.pair, abi: pairAbi, functionName: "slot0" });
} catch {
  slot0Failed = true;
}
if (!slot0Failed) fail("slot0() answered on a v2 pair - then this branch is unnecessary");

const [r0, r1] = await pub.readContract({ address: fx.pair, abi: pairAbi, functionName: "getReserves" });
const t0 = await pub.readContract({ address: fx.pair, abi: pairAbi, functionName: "token0" });
const tokenIsT0 = t0.toLowerCase() === String(fx.token).toLowerCase();
const [rQuote, rToken] = tokenIsT0 ? [r1, r0] : [r0, r1];
// read.ts: Number((rQuote * 1e18) / rToken) / 10 ** quoteDecimals, with an 18-dp quote here.
const priceBase = Number((rQuote * 10n ** 18n) / rToken) / 1e18;

// Cross-checked against a source that is not this formula: what the ROUTER pays for one whole
// token, grossed back up by PancakeSwap's own 25 bps. Agreement to well under a percent means
// the reserve ratio really is the venue's price and not a plausible-looking number.
const routerAbi2 = parseAbi(["function getAmountsOut(uint256,address[]) view returns (uint256[])"]);
const oneOut = (await pub.readContract({
  address: fx.v2Router, abi: routerAbi2, functionName: "getAmountsOut", args: [10n ** 18n, [fx.token, fx.quote]],
}))[1];
const fromRouter = (Number(oneOut) / 1e18) / 0.9975;
const drift = Math.abs(priceBase - fromRouter) / priceBase;
console.log(`price from reserves ${priceBase.toExponential(6)}  from the router ${fromRouter.toExponential(6)}  drift ${(drift * 100).toFixed(4)}%`);
if (!(priceBase > 0) || drift > 0.01) fail("the reserve-ratio price does not agree with the router's own quote");
console.log("  ok - a graduated pair prices off its reserves, and slot0() would have reverted");

rmSync(outDir, { recursive: true, force: true });
console.log("\nPASS - web/lib/padShape.ts reads a real pad correctly, an older one still works, and a graduated pair prices.");
