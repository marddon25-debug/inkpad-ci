// THE COIN TEMPLATE PATCHER, BROWSER SIDE (release 2).
//
// The creator panel patches contracts/sui/pad_coin_template in the browser with
// @mysten/move-bytecode-template, exactly as contracts/sui/tools/template.ts does. These tests pin:
//   - the embedded template to the launchpad the app trades on and to its default metadata constant
//     (4 fields: symbol, name, description, icon_url; the supply is a package constant);
//   - the web patcher's output for ARCT2's metadata to the module the e2e run really PUBLISHED on
//     testnet (tx Ffjur…, recorded), which needs no tools install at all;
//   - the wasm's BROWSER build (the web/ entry, initialised from bytes) to the Node build;
//   - byte-for-byte equality with tools/template.ts, and the metadata rules with new_token's, while
//     tools/ builds the template for the same launchpad package (skipped visibly otherwise).
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Transaction } from "@mysten/sui/transactions";
import { fromBase64, toBase64 } from "@mysten/sui/utils";
import * as nodeTemplate from "@mysten/move-bytecode-template";
import { ARCT2, CFG, SENDER, lib as L, readFixture } from "./helpers/sui-launchpad-fixture.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SUI = path.resolve(here, "..", "..", "contracts", "sui");
const TOOLS = path.join(SUI, "tools");
const history = readFixture("e2e-history.json");
const templateBytes = () => fromBase64(L.SUI_COIN_TEMPLATE.moduleBase64);

const meta = (over = {}) => ({ ...L.TEMPLATE_DEFAULTS, symbol: "PEPE", name: "Pepe", ...over });
const ARCT2_META = { symbol: ARCT2.symbol, name: ARCT2.name, description: ARCT2.description, iconUrl: ARCT2.iconUrl };
const CASES = [
  meta(),
  meta({ name: "PEPE", description: "" }), // equal values that would collide as separate constants
  meta({ symbol: "MOVE" }), // a Move keyword
  meta({ symbol: "2X" }), // leading digit
  meta({ symbol: "TEMPLATE" }), // maps onto the template's own names: an identity rename
  meta({ symbol: "Template", name: "template" }),
  meta({ symbol: "BCS" }), // collides with the template's own identifier pool
  meta({ symbol: "ABCDEFGHIJ", name: "N".repeat(32), description: `${"d".repeat(499)}\n${"e".repeat(500)}`, iconUrl: `https://e.com/${"a".repeat(498)}` }), // every limit
  meta({ symbol: "ipfs1", iconUrl: "ipfs://bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi" }),
  meta({ symbol: "AR", iconUrl: "ar://abc" }),
  ARCT2_META,
];

// contracts/sui/tools moves ahead of a deployment (a revised package is built and published before
// the app switches to it). Byte comparisons with tools/ therefore run only while tools/ still builds
// the template for the launchpad package the app trades on; otherwise they are SKIPPED, visibly.
const toolsBuild = existsSync(path.join(TOOLS, "template-bytecode.json")) ? JSON.parse(readFileSync(path.join(TOOLS, "template-bytecode.json"), "utf8")) : null;
const toolsTarget = toolsBuild?.launchpadPackage ?? null;
const moved = toolsTarget === L.SUI_COIN_TEMPLATE.launchpadPackage ? false
  : `contracts/sui/tools now builds the template for launchpad ${toolsTarget ?? "(none)"}; the web still targets ${L.SUI_COIN_TEMPLATE.launchpadPackage}. Re-embed SUI_COIN_TEMPLATE when the app switches.`;
const toolsReady = existsSync(path.join(TOOLS, "node_modules", "@mysten", "move-bytecode-template")) && existsSync(path.join(TOOLS, "node_modules", "@mysten", "sui"));
const toolsSkip = moved || (toolsReady ? false : "contracts/sui/tools has no node_modules (npm install there to run this cross-check)");

test("the embedded template links the launchpad the app trades on, and carries the default metadata constant", () => {
  const bytes = templateBytes();
  assert.equal(L.SUI_COIN_TEMPLATE.launchpadPackage, CFG.packageId);
  assert.deepEqual([...L.SUI_COIN_TEMPLATE.dependencies], [`0x${"0".repeat(63)}1`, `0x${"0".repeat(63)}2`, CFG.packageId]);
  const ids = nodeTemplate.deserialize(bytes).identifiers;
  assert.ok(ids.includes("template") && ids.includes("TEMPLATE") && ids.includes("new_token") && ids.includes("launchpad"));
  const vectors = nodeTemplate.get_constants(bytes).filter((c) => c.type_ === "Vector(U8)");
  assert.equal(vectors.length, 1, "all metadata lives in ONE constant");
  const blob = Uint8Array.from(vectors[0].value_bcs);
  assert.equal(toBase64(blob.slice(1)), toBase64(L.encodeMetadata(L.TEMPLATE_DEFAULTS)), "the constant is BCS(symbol, name, description, icon_url) of the defaults");
});

test("the embedded template is tools/template-bytecode.json and template.move's METADATA", { skip: moved }, () => {
  assert.equal(L.SUI_COIN_TEMPLATE.moduleBase64, toolsBuild.modules[0]);
  assert.deepEqual([...L.SUI_COIN_TEMPLATE.dependencies], toolsBuild.dependencies);
  const source = readFileSync(path.join(SUI, "pad_coin_template", "sources", "template.move"), "utf8");
  const hex = /const METADATA: vector<u8> =\s*x"([0-9a-f]+)"/.exec(source)[1];
  assert.equal(Buffer.from(L.encodeMetadata(L.TEMPLATE_DEFAULTS)).toString("hex"), hex);
  const frontend = JSON.parse(readFileSync(path.join(SUI, "pad_launch", "frontend.json"), "utf8"));
  assert.equal(hex, frontend.templateInfo.metadataConstant.defaultHex);
  assert.deepEqual([...L.SUI_COIN_TEMPLATE.dependencies], frontend.templateInfo.dependencies);
});

test("identifiers derive from the symbol exactly like tools/template.ts", () => {
  assert.deepEqual(L.deriveIdentifiers("PEPE"), { moduleName: "pepe", otwName: "PEPE" });
  assert.equal(L.deriveIdentifiers("2X").moduleName, "coin_2x");
  assert.equal(L.deriveIdentifiers("MOVE").moduleName, "move_coin");
  assert.equal(L.deriveIdentifiers("BCS", ["bcs", "BCS"]).moduleName, "bcs_coin");
  assert.equal(L.deriveIdentifiers("X", ["x", "x_coin"]).moduleName, "x_coin2");
  // Release 2: the symbol TEMPLATE maps onto the template's own names (identity rename).
  const token = L.patchTemplate(nodeTemplate, templateBytes(), meta({ symbol: "TEMPLATE" }));
  assert.deepEqual([token.moduleName, token.otwName], ["template", "TEMPLATE"]);
});

test("metadata rules mirror new_token (release 2): symbol, name, description, icon URL", () => {
  assert.equal(L.suiMetadataProblem(meta()), null);
  assert.equal(L.suiMetadataProblem(ARCT2_META), null);
  const bad = [
    [{ symbol: "" }, /symbol/], [{ symbol: "ABCDEFGHIJK" }, /symbol/], [{ symbol: "PE PE" }, /symbol/], [{ symbol: "$WIF" }, /symbol/], [{ symbol: "PÉPÉ" }, /symbol/],
    [{ name: "" }, /name/], [{ name: "x".repeat(33) }, /name/], [{ name: " Pepe" }, /name/], [{ name: "Pepe " }, /name/], [{ name: "Pe  pe" }, /name/], [{ name: "Pépé" }, /name/], [{ name: "Pe\tpe" }, /name/],
    [{ description: "d".repeat(1001) }, /description/], [{ description: "unicode ✓" }, /description/], [{ description: "tab\there" }, /description/],
    [{ iconUrl: "" }, /image link/], [{ iconUrl: "http://e.com/a.png" }, /image link/], [{ iconUrl: "javascript:alert(1)" }, /image link/], [{ iconUrl: "data:image/png;base64,AA" }, /image link/],
    [{ iconUrl: "https://" }, /image link/], [{ iconUrl: "https://user@evil.com/a.png" }, /image link/], [{ iconUrl: "https://e.com/a b.png" }, /image link/],
    [{ iconUrl: `https://e.com/${"a".repeat(499)}` }, /image link/], [{ iconUrl: 'https://e.com/"a"' }, /image link/], [{ iconUrl: "https://e.com/{x}" }, /image link/],
  ];
  for (const [over, re] of bad) assert.match(L.suiMetadataProblem(meta(over)) ?? "", re, JSON.stringify(over));
  assert.equal(L.suiMetadataProblem(meta({ description: "line one\nline two" })), null, "newlines are allowed in descriptions");
  assert.equal(L.suiMetadataProblem(meta({ name: "A b c" })), null, "single inner spaces are fine");
  assert.throws(() => L.validateTokenMetadata(meta({ symbol: "" })), /symbol/);
});

test("patching renames the module and witness, and replaces the single metadata constant", () => {
  const token = L.patchTemplate(nodeTemplate, templateBytes(), meta());
  const ids = nodeTemplate.deserialize(token.bytes).identifiers;
  assert.ok(ids.includes("pepe") && ids.includes("PEPE"));
  assert.ok(!ids.includes("template") && !ids.includes("TEMPLATE"));
  const vectors = nodeTemplate.get_constants(token.bytes).filter((c) => c.type_ === "Vector(U8)");
  assert.equal(vectors.length, 1);
  assert.throws(() => L.patchTemplate(nodeTemplate, token.bytes, meta({ symbol: "DOGE" })), /not the UniPad template/);
  assert.throws(() => L.patchTemplate(nodeTemplate, templateBytes(), meta({ symbol: "" })), /symbol/);
});

test("for ARCT2's metadata the web patcher yields the exact module the e2e run published on testnet", () => {
  const data = Transaction.from(history.transactions.publishToken.transactionBcs).getData();
  const publish = data.commands.find((c) => c.$kind === "Publish").Publish;
  const token = L.patchTemplate(nodeTemplate, templateBytes(), ARCT2_META);
  assert.equal(toBase64(token.bytes), publish.modules[0]);
  assert.deepEqual(publish.dependencies, [...L.SUI_COIN_TEMPLATE.dependencies]);
  // And the whole publish PTB (Publish + make_immutable) is the one that executed.
  const { tx } = L.publishTokenTx(CFG, nodeTemplate, ARCT2_META, SENDER);
  const ours = tx.getData();
  assert.deepEqual(JSON.parse(JSON.stringify(ours.commands)), JSON.parse(JSON.stringify(data.commands)));
  assert.deepEqual(ours.inputs, data.inputs);
});

test("the wasm's browser build patches byte-for-byte like the Node build", async () => {
  const pkg = path.join(here, "..", "node_modules", "@mysten", "move-bytecode-template");
  const web = await import(pathToFileURL(path.join(pkg, "web", "move_bytecode_template.js")).href);
  web.initSync({ module: readFileSync(path.join(pkg, "web", "move_bytecode_template_bg.wasm")) });
  for (const m of CASES) {
    assert.equal(toBase64(L.patchTemplate(web, templateBytes(), m).bytes), toBase64(L.patchTemplate(nodeTemplate, templateBytes(), m).bytes), m.symbol);
  }
});

test("the web patcher and metadata rules equal tools/template.ts for every case", { skip: toolsSkip }, async () => {
  const tools = await import(pathToFileURL(path.join(TOOLS, "template.ts")).href);
  const built = tools.loadTemplate();
  for (const m of CASES) {
    const ours = L.patchTemplate(nodeTemplate, templateBytes(), m);
    const theirs = tools.patchTemplate(built.moduleBytes, m);
    assert.equal(toBase64(ours.bytes), toBase64(theirs.bytes), m.symbol);
    assert.deepEqual([ours.moduleName, ours.otwName], [theirs.moduleName, theirs.otwName]);
    assert.deepEqual(L.deriveIdentifiers(m.symbol), tools.deriveIdentifiers(m.symbol));
    assert.equal(Buffer.from(L.encodeMetadata(m)).toString("hex"), Buffer.from(tools.encodeMetadata(m)).toString("hex"));
  }
  const probes = ["", "A", "PEPE", "ABCDEFGHIJK", "PE PE", "$WIF", " x", "x ", "a  b", "Pépé", "line\nbreak", "https://a", "https://", "http://a", "ipfs://x", "ar://x",
    "https://u@h", "https://a b", 'https://a"b', "https://a{b}", "javascript:x", "d".repeat(1000), "d".repeat(1001), `https://${"a".repeat(504)}`, `https://${"a".repeat(505)}`];
  for (const v of probes) {
    assert.equal(L.validSymbol(v), tools.validSymbol(v), `symbol ${JSON.stringify(v)}`);
    assert.equal(L.validName(v), tools.validName(v), `name ${JSON.stringify(v)}`);
    assert.equal(L.validDescription(v), tools.validDescription(v), `description ${JSON.stringify(v)}`);
    assert.equal(L.validIconUrl(v), tools.validIconUrl(v), `icon ${JSON.stringify(v)}`);
  }
});

test("another launchpad package (mainnet, localnet) gets the template RELINKED to it, never the testnet link", () => {
  // Was: refused. Mainnet is the same source at another address, so the module is relinked
  // (lib/move/suiLaunchpad.ts relinkSuiTemplate; the deep checks live in sui-mainnet-relink.test.mjs).
  const other = `0x${"12".repeat(32)}`;
  const { tx, token } = L.publishTokenTx({ packageId: other }, nodeTemplate, meta(), SENDER);
  const publish = tx.getData().commands[0].Publish;
  assert.deepEqual(publish.dependencies, [`0x${"0".repeat(63)}1`, `0x${"0".repeat(63)}2`, other]);
  const pool = nodeTemplate.deserialize(token.bytes).address_identifiers;
  assert.ok(pool.includes("12".repeat(32)) && !pool.includes(L.SUI_COIN_TEMPLATE.launchpadPackage.slice(2)));
  assert.throws(() => L.publishTokenTx(CFG, nodeTemplate, meta(), "0xnope"), /not a Sui address/);
});

test("the wasm the creator page fetches is byte-identical to the installed package's", async () => {
  const { readFileSync: read } = await import("node:fs");
  const { fileURLToPath: toPath } = await import("node:url");
  const web = toPath(new URL("..", import.meta.url));
  const served = read(`${web}/public/wasm/move_bytecode_template_bg.wasm`);
  const shipped = read(`${web}/node_modules/@mysten/move-bytecode-template/web/move_bytecode_template_bg.wasm`);
  assert.ok(served.equals(shipped), "public/wasm is stale: copy node_modules/@mysten/move-bytecode-template/web/move_bytecode_template_bg.wasm again");
  const panel = read(`${web}/components/move/SuiCreate.tsx`, "utf8");
  assert.match(panel, /module_or_path: withBase\("\/wasm\/move_bytecode_template_bg\.wasm"\)/, "the wasm URL carries the basePath");
});
