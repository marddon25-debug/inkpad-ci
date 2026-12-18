// ZKPad's launch form, the pure part (lib/zkpad/launch.ts): what a creator types -> the problem to show, or the exact
// arguments the app's launch calls take. Offline. The same builder is driven against ZKsync Era mainnet, read-only,
// by scripts/zksync-flows-probe.mjs (zkpad-launch, zkpad-launchCurve, zkpad-launchAndBuy, zkpad-launchCurveAndBuy).
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { encodeFunctionData } from "viem";
register(new URL("./ts-esm-hook.mjs", import.meta.url));

const src = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const L = await import("../lib/zkpad/launch.ts");
const F = await import("../lib/zksync/flows.ts");
const { launchpadAbi } = await import("../lib/generated/launchpad.abi.ts");
const { EVM_LOCK_SECONDS, EVM_LP_MODE } = await import("../lib/lpPolicy.ts");
const { DEFAULT_CURVE_VIRTUAL_BASE, CURVE_GRAD_MULTIPLE } = await import("../lib/curveCustom.ts");
const { stripOversizeLogo, LOGO_MAX_CHARS } = await import("../lib/client/tradeConsts.ts");

const E = 10n ** 18n;
const ok = { ...L.ZK_DRAFT, name: "Zeta", symbol: "zeta" };
const logo = (n) => `data:image/webp;base64,${"A".repeat(n - 23)}`;

/** The feed's reader (lib/server/read.ts parseMeta + cleanSocials + sanitizeLogo), restated; the pins below keep
 *  this copy honest against the source. */
function feedReads(uri) {
  const i = uri.indexOf(",");
  if (!uri.startsWith("data:") || i < 0) return null;
  const j = JSON.parse(uri.slice(i + 1));
  const socials = {};
  for (const k of ["twitter", "telegram", "discord", "website"]) if (typeof j.socials?.[k] === "string" && /^https?:\/\/.+/i.test(j.socials[k])) socials[k] = j.socials[k].slice(0, 200);
  const lg = typeof j.logo === "string" && j.logo.trim().length <= 4200 && /^data:image\/(png|jpe?g|gif|webp);base64,[A-Za-z0-9+/]+=*$/.test(j.logo.trim()) ? j.logo.trim() : "";
  return { description: String(j.description ?? "").slice(0, 2000), sector: String(j.sector ?? "meme").slice(0, 40), socials, logo: lg };
}

test("the fallback limits are the chain's (measured 2026-12-08) and match the manifest", () => {
  const m = JSON.parse(src("lib/generated/zksync-mainnet.json")).deployment;
  assert.equal(String(L.ZK_LIMITS.minVirtualBase), m.minCurveVirtualBase);
  assert.deepEqual({ ...L.ZK_LIMITS, minVirtualBase: 0 }, { minVirtualBase: 0, taxCapBps: 200, launchTaxCapBps: 3000, launchTaxMaxSec: 604800 });
  assert.equal(Object.isFrozen(L.ZK_LIMITS), true);
  assert.equal(Object.isFrozen(L.ZK_DRAFT), true);
  assert.equal(L.ZK_DRAFT.startText, "2", "the pad's standard curve");
  assert.equal(L.zkWei(L.ZK_DRAFT.startText), DEFAULT_CURVE_VIRTUAL_BASE);
  // the page reads the live values and may only ever tighten the form with them
  const hook = src("components/zkpad/useZkPad.ts");
  for (const f of ["tradeFeeBps", "creationFee", "MIN_CURVE_VIRTUAL_BASE", "GRAD_BASE_TARGET", "MEME_TAX_CAP", "MAX_LAUNCH_TAX", "MAX_LAUNCH_TAX_DURATION", "MIN_LOCK", "tokenFeeBps"]) assert.ok(hook.includes(`"${f}"`), f);
  // the reads are positional: the list and the indexes that pick from it stay in step
  const fields = JSON.parse(hook.match(/const FIELDS = (\[[^\]]+\]) as const;/)[1]);
  const pick = Object.fromEntries([...hook.matchAll(/(\w+): (?:bps|big|secs)\(at\((\d+)\)\)/g)].map((m) => [m[1], fields[Number(m[2])]]));
  assert.deepEqual(pick, { tradeFeeBps: "tradeFeeBps", tokenFeeBps: "tokenFeeBps", creationFee: "creationFee", minVirtualBase: "MIN_CURVE_VIRTUAL_BASE", gradTarget: "GRAD_BASE_TARGET",
    taxCapBps: "MEME_TAX_CAP", launchTaxCapBps: "MAX_LAUNCH_TAX", launchTaxMaxSec: "MAX_LAUNCH_TAX_DURATION", minLockSec: "MIN_LOCK" });
  for (const f of ["MIN_CURVE_VIRTUAL_BASE", "MEME_TAX_CAP", "MAX_LAUNCH_TAX", "MAX_LAUNCH_TAX_DURATION", "MIN_LOCK", "GRAD_BASE_TARGET", "tradeFeeBps", "creationFee", "tokenFeeBps"]) {
    assert.ok(launchpadAbi.some((x) => x.type === "function" && x.name === f && x.inputs.length === 0), `${f}() is in the pad ABI`);
  }
  // viem answers a JS number for uint32 and smaller and a bigint above: the small ones here are the bps values and
  // the anti-snipe window (uint32). The readers take both, so none of them prints as unread when it did read.
  const out = (f) => launchpadAbi.find((x) => x.type === "function" && x.name === f).outputs[0].type;
  assert.deepEqual(["tradeFeeBps", "MEME_TAX_CAP", "MAX_LAUNCH_TAX", "MAX_LAUNCH_TAX_DURATION", "MIN_LOCK"].map(out), ["uint16", "uint16", "uint16", "uint32", "uint256"]);
  for (const name of ["bps", "secs"]) assert.match(hook, new RegExp(`const ${name} = \\(v: unknown\\): number \\| null => \\(\\(?typeof v === "bigint" \\|\\| typeof v === "number"\\)`), `${name} takes a number or a bigint`);
});

test("amounts: plain decimals only, to the wei", () => {
  assert.equal(L.zkWei("2"), 2n * E);
  assert.equal(L.zkWei(" 0.41 "), 41n * 10n ** 16n);
  assert.equal(L.zkWei(".5"), 5n * 10n ** 17n);
  assert.equal(L.zkWei("1."), E);
  assert.equal(L.zkWei("0"), 0n);
  assert.equal(L.zkWei("0.000000000000000001"), 1n);
  assert.equal(L.zkWei("123456789.123456789123456789"), 123456789123456789123456789n, "no float anywhere");
  for (const bad of ["", " ", "-1", "+1", "1e3", "1,5", "abc", "0x10", "1.2.3", ".", "0.0000000000000000001", "Infinity", "NaN", "1 2", null, undefined]) assert.equal(L.zkWei(bad), null, String(bad));
});

test("percents: basis points, at most two decimals", () => {
  assert.equal(L.zkBps(""), 0, "empty = no tax");
  assert.equal(L.zkBps("0"), 0);
  assert.equal(L.zkBps("2"), 200);
  assert.equal(L.zkBps("1.25"), 125);
  assert.equal(L.zkBps(".5"), 50);
  assert.equal(L.zkBps("0.07"), 7, "no float drift");
  assert.equal(L.zkBps("30"), 3000);
  for (const bad of ["2.345", "-1", "1e1", "abc", "1,5", "2%", ".", "1000.5.1", "1234"]) assert.equal(L.zkBps(bad), null, bad);
});

test("links: handles and domains are completed; anything that is not http(s) is refused", () => {
  assert.equal(L.zkLink("website", ""), "");
  assert.equal(L.zkLink("website", "example.com"), "https://example.com");
  assert.equal(L.zkLink("website", "example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(L.zkLink("website", "https://example.com/x"), "https://example.com/x");
  assert.equal(L.zkLink("website", "http://example.com"), "http://example.com");
  assert.equal(L.zkLink("twitter", "@zk_pad"), "https://x.com/zk_pad");
  assert.equal(L.zkLink("twitter", "zkpad"), "https://x.com/zkpad");
  assert.equal(L.zkLink("twitter", "https://x.com/zkpad"), "https://x.com/zkpad");
  assert.equal(L.zkLink("telegram", "t.me/zkpad_chat"), "https://t.me/zkpad_chat");
  assert.equal(L.zkLink("telegram", "@zkpad_chat"), "https://t.me/zkpad_chat");
  for (const [k, bad] of [
    ["website", "javascript:alert(1)"], ["website", "data:text/html,<script>1</script>"], ["website", "ftp://example.com"], ["website", "example"], ["website", "exa mple.com"],
    ["website", "https://localhost"], ["website", "https://"], ["website", "x".repeat(190) + ".example.com"], ["twitter", "@way_too_long_for_a_handle"], ["twitter", "bad handle"],
    ["twitter", "vbscript:x"], ["telegram", "abc"], ["telegram", "t.me/a b"], ["telegram", "mailto:x@y.z"],
  ]) assert.equal(L.zkLink(k, bad), null, `${k}: ${bad}`);
});

test("metadata: the shape the feed reads back, raw JSON, with every link and the logo intact", () => {
  const d = { ...ok, description: '  5% of "nothing", really\n ', logo: logo(L.ZK_LOGO_CAP), website: "example.com", twitter: "@zkpad", telegram: "t.me/zkpad_chat" };
  const uri = L.zkMetadataURI(d);
  assert.ok(uri.startsWith("data:application/json;utf8,{"));
  assert.equal(uri.includes("%22"), false, "never percent-encoded: the reader does not decode it");
  const back = feedReads(uri);
  assert.equal(back.description, '5% of "nothing", really');
  assert.equal(back.sector, "meme");
  assert.deepEqual(back.socials, { twitter: "https://x.com/zkpad", telegram: "https://t.me/zkpad_chat", website: "https://example.com" });
  assert.equal(back.logo, d.logo);
  // the launch call keeps this logo (it strips only one over its own cap), so nothing is lost on the way to the chain
  assert.ok(d.logo.length <= LOGO_MAX_CHARS);
  assert.deepEqual(stripOversizeLogo(uri), { metadataURI: uri, logoStripped: false });
  // a bare draft still parses, with no empty objects in it
  const bare = L.zkMetadataURI(ok);
  assert.equal(bare, 'data:application/json;utf8,{"description":"","sector":"meme","utilityUrl":""}');
  // a logo that is not a small raster image never reaches the chain; nor does a refused link
  for (const bad of ["data:image/svg+xml;base64,AAAA", "javascript:alert(1)", "https://example.com/x.png", logo(L.ZK_LOGO_CAP + 401), "data:image/png;base64,AA<script>"]) {
    assert.equal(feedReads(L.zkMetadataURI({ ...ok, logo: bad })).logo, "", bad.slice(0, 40));
    assert.equal(JSON.parse(L.zkMetadataURI({ ...ok, logo: bad }).split(",").slice(1).join(",")).logo, undefined);
  }
  assert.deepEqual(feedReads(L.zkMetadataURI({ ...ok, website: "javascript:alert(1)", twitter: "bad handle" })).socials, {});
  assert.equal(JSON.parse(L.zkMetadataURI({ ...ok, description: "x".repeat(900) }).slice(27)).description.length, L.ZK_DESCRIPTION_MAX);
  // the restated reader above is the feed's: same socials rule, same logo rule, same cap
  const read = src("lib/server/read.ts");
  assert.match(read, /for \(const k of \["twitter", "telegram", "discord", "website"\] as const\)/);
  assert.match(read, /typeof v === "string" && \/\^https\?:\\\/\\\/\.\+\/i\.test\(v\)\) s\[k\] = v\.slice\(0, 200\)/);
  assert.match(read, /const LOGO_MAX = 4200;/);
  assert.match(read, /\^data:image\\\/\(png\|jpe\?g\|gif\|webp\);base64,\[A-Za-z0-9\+\/\]\+=\*\$/);
  assert.match(read, /const j = JSON\.parse\(metadataURI\.slice\(i \+ 1\)\);/);
  assert.ok(L.ZK_LOGO_CAP + 400 <= 4200, "ZKPad's logo always fits the feed's cap");
});

test("problems: the first thing wrong, in words; nothing wrong = empty", () => {
  const p = (o, limits) => L.zkLaunchProblem({ ...ok, ...o }, limits);
  assert.equal(p({}), "");
  assert.equal(p({ name: "  " }), "Give the token a name.");
  assert.equal(p({ name: "x".repeat(65) }), "Keep the name to 64 characters.");
  assert.equal(p({ symbol: "" }), "Give the token a ticker.");
  assert.equal(p({ symbol: "ZK PAD" }), "The ticker can only use letters and numbers.");
  assert.equal(p({ symbol: "$ZK" }), "The ticker can only use letters and numbers.");
  assert.equal(p({ symbol: "ABCDEFGHIJK" }), "Keep the ticker to 10 characters.");
  assert.equal(p({ description: "x".repeat(501) }), "Keep the description to 500 characters.");
  assert.equal(p({ logo: "data:image/svg+xml;base64,AAAA" }), "That logo cannot be used. Pick a PNG, JPG, WebP or GIF.");
  assert.equal(p({ logo: logo(L.ZK_LOGO_CAP) }), "");
  assert.equal(p({ website: "javascript:alert(1)" }), "The website link is not valid.");
  assert.equal(p({ twitter: "bad handle" }), "The X link is not valid.");
  assert.equal(p({ telegram: "abc" }), "The Telegram link is not valid.");
  assert.equal(p({ startText: "" }), "Enter the starting liquidity in ETH.");
  assert.equal(p({ startText: "abc" }), "Enter the starting liquidity in ETH.");
  assert.equal(p({ startText: "0.4" }), "The starting virtual liquidity must be at least 0.41 ETH.");
  assert.equal(p({ startText: "0.41" }), "");
  assert.match(p({ startText: "200000001" }), /can be at most/);
  assert.match(p({ startText: "1.0000000001" }), /whole number of gwei/);
  assert.equal(p({ taxPct: "abc" }), "The creator tax is not a valid percent.");
  assert.equal(p({ taxPct: "2.01" }), "The creator tax is at most 2%.");
  assert.equal(p({ taxPct: "2" }), "");
  assert.equal(p({ antiSnipePct: "x" }), "The anti-snipe tax is not a valid percent.");
  assert.equal(p({ antiSnipePct: "30.01" }), "The anti-snipe tax is at most 30%.");
  assert.equal(p({ antiSnipePct: "30" }), "");
  assert.equal(p({ antiSnipePct: "20", antiSnipeMinutes: "0" }), "The anti-snipe window is 1 to 10,080 minutes.");
  assert.equal(p({ antiSnipePct: "20", antiSnipeMinutes: "10081" }), "The anti-snipe window is 1 to 10,080 minutes.");
  assert.equal(p({ antiSnipePct: "20", antiSnipeMinutes: "1.5" }), "The anti-snipe window is 1 to 10,080 minutes.");
  assert.equal(p({ antiSnipePct: "20", antiSnipeMinutes: "10080" }), "");
  assert.equal(p({ antiSnipePct: "1", taxPct: "2", antiSnipeMinutes: "" }), "", "an anti-snipe tax at or below the creator tax is off: its window is not asked for");
  assert.equal(p({ buyText: "x" }), "Your first buy is not a valid amount.");
  assert.equal(p({ buyText: "8" }), "Your first buy would fill the whole curve. Use a smaller amount.");
  assert.equal(p({ buyText: "7.99" }), "");
  assert.equal(p({ startText: "0.41", buyText: "1.64" }), "Your first buy would fill the whole curve. Use a smaller amount.");
  // the limits the page read from the chain replace the fallbacks
  const tight = { minVirtualBase: E, taxCapBps: 100, launchTaxCapBps: 1000, launchTaxMaxSec: 600 };
  assert.equal(p({ startText: "0.5" }, tight), "The starting virtual liquidity must be at least 1 ETH.");
  assert.equal(p({ taxPct: "2" }, tight), "The creator tax is at most 1%.");
  assert.equal(p({ antiSnipePct: "20" }, tight), "The anti-snipe tax is at most 10%.");
  assert.equal(p({ antiSnipePct: "10", antiSnipeMinutes: "11" }, tight), "The anti-snipe window is 1 to 10 minutes.");
  // no message carries a long dash or another site's name
  for (const o of [{ name: "" }, { symbol: "" }, { startText: "0.1" }, { taxPct: "9" }, { buyText: "99" }]) assert.doesNotMatch(p(o), /—|UniPad|Launchy/);
});

test("terms and the entry point: standard or custom curve, with or without the creator's own buy", () => {
  assert.equal(L.zkLaunchTerms({ ...ok, name: "" }), null);
  assert.equal(L.zkLaunchCommon({ ...ok, name: "" }), null);
  const t = L.zkLaunchTerms({ ...ok, taxPct: "1", antiSnipePct: "20", antiSnipeMinutes: "10" });
  assert.deepEqual(t, { taxBps: 100, launchTaxBps: 2000, launchTaxDuration: 600, virtualBase: 2n * E, gradTarget: 8n * E, buyWei: 0n, standard: true });
  assert.equal(t.gradTarget, t.virtualBase * CURVE_GRAD_MULTIPLE);
  // off unless above the creator tax: the pad refuses a window without a premium (LtDur) and a premium below the base (LtBase)
  for (const o of [{ taxPct: "2", antiSnipePct: "2" }, { taxPct: "2", antiSnipePct: "1" }, { taxPct: "", antiSnipePct: "" }, { taxPct: "1", antiSnipePct: "0" }]) {
    const x = L.zkLaunchTerms({ ...ok, ...o });
    assert.deepEqual([x.launchTaxBps, x.launchTaxDuration], [0, 0], JSON.stringify(o));
  }
  const kind = (o) => L.zkLaunchCommon({ ...ok, ...o }).kind;
  assert.equal(kind({}), "launch");
  assert.equal(kind({ startText: "2.0" }), "launch");
  assert.equal(kind({ startText: "0.41" }), "launchCurve");
  assert.equal(kind({ startText: "5" }), "launchCurve");
  assert.equal(kind({ buyText: "0.05" }), "launchAndBuy");
  assert.equal(kind({ buyText: "0" }), "launch", "a zero buy is no buy");
  assert.equal(kind({ startText: "0.41", buyText: "0.05" }), "launchCurveAndBuy");
});

test("the summary's numbers: shown while the token is unnamed, and exactly what is sent once it can be launched", () => {
  // an untouched form: the standard curve, no first buy, no taxes
  assert.deepEqual(L.zkLaunchPreview(L.ZK_DRAFT), { taxBps: 0, launchTaxBps: 0, launchTaxDuration: 0, virtualBase: 2n * E, gradTarget: 8n * E, buyWei: 0n, standard: true });
  // the name, ticker, text, logo and links do not gate the numbers
  for (const o of [{ name: "" }, { symbol: "" }, { symbol: "no spaces" }, { website: "javascript:alert(1)" }, { logo: "not a logo" }, { description: "x".repeat(L.ZK_DESCRIPTION_MAX + 1) }]) {
    assert.ok(L.zkLaunchProblem({ ...ok, ...o }), JSON.stringify(o).slice(0, 60));
    assert.deepEqual(L.zkLaunchPreview({ ...ok, ...o }), L.zkLaunchTerms(ok), JSON.stringify(o).slice(0, 60));
  }
  // a number that is not valid: no summary numbers at all, never a guessed one
  for (const o of [{ startText: "" }, { startText: "0.1" }, { startText: "abc" }, { buyText: "1e3" }, { taxPct: "99" }, { antiSnipePct: "31" }, { taxPct: "1", antiSnipePct: "20", antiSnipeMinutes: "0" }]) {
    assert.equal(L.zkLaunchPreview({ ...ok, ...o }), null, JSON.stringify(o));
  }
  // what is shown is what is sent
  for (const o of [{}, { startText: "0.41" }, { buyText: "0.5" }, { startText: "3", buyText: "1", taxPct: "1.5", antiSnipePct: "20", antiSnipeMinutes: "30" }]) {
    assert.deepEqual(L.zkLaunchPreview({ ...ok, ...o }), L.zkLaunchCommon({ ...ok, ...o }).terms, JSON.stringify(o));
  }
  const form = readFileSync(new URL("../components/zkpad/ZkLaunchForm.tsx", import.meta.url), "utf8");
  assert.ok(form.includes("const terms = zkLaunchPreview(d, limits);"), "the summary reads the preview");
  assert.ok(form.includes("const { terms: t, kind, common } = built;"), "the launch itself sends the built terms");
  assert.ok(form.includes("disabled={!!problem || busy}"), "the button stays held while anything is wrong");
});

test("what is sent: locked liquidity, a meme launch, no fee split, and it encodes for all four calls", () => {
  const d = { ...ok, name: "  Zeta Coin ", symbol: " zeta ", description: "gm", taxPct: "1", antiSnipePct: "20", antiSnipeMinutes: "10", website: "example.com" };
  const built = L.zkLaunchCommon(d);
  assert.deepEqual(Object.keys(built.common), ["name", "symbol", "metadataURI", "category", "taxBps", "lpMode", "launchTaxBps", "launchTaxDuration", "lockDuration", "holdersBps", "marketingBps", "marketing"]);
  assert.equal(built.common.name, "Zeta Coin");
  assert.equal(built.common.symbol, "ZETA");
  assert.equal(built.common.lpMode, EVM_LP_MODE, "locked, never burned (owner policy, lib/lpPolicy.ts)");
  assert.equal(built.common.lockDuration, EVM_LOCK_SECONDS);
  assert.equal(built.common.lockDuration, 90 * 86400);
  assert.equal(built.common.category, 0);
  assert.deepEqual([built.common.holdersBps, built.common.marketingBps, built.common.marketing], [0, 0, ""]);
  assert.deepEqual([built.common.taxBps, built.common.launchTaxBps, built.common.launchTaxDuration], [100, 2000, 600]);
  // through the same mapping exec.ts applies (lib/zksync/flows.ts zkLaunchArgs), into real calldata
  const me = F.ZK_PROBE.wallet;
  for (const o of [{}, { startText: "0.41" }, { buyText: "0.05" }, { startText: "0.41", buyText: "0.05" }]) {
    const b = L.zkLaunchCommon({ ...d, ...o });
    const p = F.zkLaunchArgs({ ...b.common, mode: 1 });
    const args = b.kind === "launch" ? [p] : b.kind === "launchCurve" ? [p, b.terms.virtualBase] : b.kind === "launchAndBuy" ? [p, [me], [b.terms.buyWei], 1n] : [p, b.terms.virtualBase, [me], [b.terms.buyWei], 1n];
    assert.match(encodeFunctionData({ abi: launchpadAbi, functionName: b.kind, args }), /^0x[0-9a-f]+$/, b.kind);
  }
});

test("the form: a curve launch on the fixed chain, the first-buy figure at the pad's fee and no token tax", () => {
  const form = src("components/zkpad/ZkLaunchForm.tsx");
  assert.match(form, /launchClient\(cfg\.key, \{ \.\.\.common, mode: 1, quote: "" \}\)/, "mode 1 = CURVE, paired with the pad's base (ETH)");
  assert.match(form, /recipients: \[me\], amounts: \[t\.buyWei\]/, "the bundled buy goes to the creator's own wallet");
  // measured on ZKsync Era (probe zkpad-launchAndBuy): the pad charges the bundled first buy the creator tax only and
  // pays it to the creator, so the wallet holds the model's amount at tax 0, to the wei
  assert.match(form, /simulateBundle\(\[terms\.buyWei\], feeBps, 0, terms\.virtualBase\)/);
  assert.match(form, /feeBps !== null \?/, "no figure until the pad's fee was read");
  assert.match(form, /const cfg = zkChain\(\)|zkChain\(\)/);
  assert.doesNotMatch(form, /lpMode: 1|burn/i, "burn is never offered or sent");
  assert.match(form, /logoFromFile\(file, ZK_LOGO_CAP\)/);
  // the probe drives this same builder against mainnet and requires the figure to equal the chain's
  const probe = src("scripts/zksync-flows-probe.mjs");
  assert.match(probe, /zkLaunchCommon\(f, limits\)/);
  assert.match(probe, /simulateBundle\(\[t\.buyWei\], Number\(tradeFeeBps\), 0, t\.virtualBase\)\.totalTokens/);
  assert.match(probe, /model === got/);
});
