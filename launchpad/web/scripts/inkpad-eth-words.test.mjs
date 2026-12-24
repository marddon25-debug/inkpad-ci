// ETH is called ETH, and nothing else, wherever somebody reads it (owner, 2026-12-23: "wrapped eth should never be there"). Every
// file that a page of INK Launcher or one of its own API routes loads is taken apart, and the texts in it are read: strings,
// the fixed parts of templates, and the words between tags. A contract still pays ETH out in its token form; what the page says
// of that is "ETH to collect".
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
const WEB = process.env.INK_WEB || path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), K = ts.SyntaxKind;
/** `WETH`, "wrapped", "unwrap": but not a style ("flex-wrap", "break-words"), nor the name of a coin that is really called so. */
const SAYS = /(?<![\w-])(?:WETH|weth|(?:un)?wrap(?:s|ped|ping|per)?)(?![\w-])/i, STYLE = /(?:flex-wrap|text-wrap|whitespace|break-words|\bwrap\b.*\b(?:px|gap|flex|items)-|\b(?:gap|flex|items|px)-.*\bwrap\b)/;

/** No words for a person: a step's name in the code, the address of a picture or a node, a program for the graphics chip. */
const CODE = /^(?:un)?wrap$|^https?:\/\/\S+$|\bvec[234]\b/;
/** Texts that nobody reads on INK Launcher, by file: what they are. */
const UNSEEN = {
  // a coin's own name on the chain. The pages say it through inkCoinName(), and the lists leave the coin itself out
  "lib/chains.ts": ["WETH", "wrap.testnet", "wrap.near"],
  "lib/server/prices.ts": ["WETH"], // (whose price is Ethereum's)
  "lib/client/launchGuard.ts": ["WETH"], // (the name of a function of a router)
  "lib/relayBuy.ts": ["WETH"], // (Metis' coin: INK_ORIGINS has ETH and USDC alone)
  // for the console of the browser, and why an answer of a bridge is not used
  "lib/client/bundle/evmAdapter.ts": ["[bundle] unwrap failed:", "wrapping"], // ("wrapping": the other networks. Ink has "getting ready")
  "lib/inkpad/bridge/across.ts": ["arrives unwrapped", "not all of it is unwrapped"],
  // parts of the shared code that INK Launcher never draws: another network's bridge, orders and wallets
  "components/ArcBridge.tsx": [/^· no custody, nothing wrapped/],
  "components/orders/LimitOrderTicket.tsx": ["WETH"],
  "lib/assets.ts": ["WETH"],
  "lib/live/kyberCheck.ts": ["WRAPPED"],
  "lib/near/padNear.ts": [/wNEAR/],
  "lib/server/arcV4Events.ts": [/^Candidate supports only/],
  "lib/starknet/constants.ts": ["Wrapped BTC", "Wrapped Staked Ether"],
  "lib/stellar/wallet.ts": [/fee bump/],
  "lib/tron/abi/sunswapV2.ts": ["WETH"],
  "lib/zksync/profile.ts": ["WETH"],
};

const loaded = () => {
  const seen = new Set(), is = (f) => existsSync(f) && statSync(f).isFile();
  const file = (from, spec) => { const at = spec.startsWith("@/") ? path.join(WEB, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null; return at && [".ts", ".tsx", "/index.ts", "/index.tsx", ""].map((e) => at + e).find(is); };
  const walk = (f) => { if (!f || seen.has(f) || !/\.tsx?$/.test(f)) return; seen.add(f); for (const m of readFileSync(f, "utf8").matchAll(/(?:from\s*|import\s*\(\s*|import\s+)["']([^"']+)["']/g)) walk(file(f, m[1])); };
  const all = (d) => { for (const n of readdirSync(d)) { const p = path.join(d, n); if (statSync(p).isDirectory()) all(p); else walk(p); } };
  all(path.join(WEB, "app/(inkpad)")); for (const d of readdirSync(path.join(WEB, "app/api"))) if (d.startsWith("ink-")) all(path.join(WEB, "app/api", d));
  return [...seen].sort();
};
/** The texts of a file, with the line each begins in. A name that is compared, a key, an import and a contract's own words are no texts. */
function texts(f) {
  const src = ts.createSourceFile(f, readFileSync(f, "utf8"), ts.ScriptTarget.Latest, true, f.endsWith("x") ? ts.ScriptKind.TSX : ts.ScriptKind.TS), out = [];
  const silent = (n) => {
    const p = n.parent;
    if (ts.isImportDeclaration(p) || ts.isExportDeclaration(p) || ts.isLiteralTypeNode(p) || ts.isCaseClause(p)) return true;
    if (ts.isBinaryExpression(p) && [K.EqualsEqualsEqualsToken, K.ExclamationEqualsEqualsToken, K.InKeyword].includes(p.operatorToken.kind)) return true;
    if ((ts.isPropertyAssignment(p) || ts.isElementAccessExpression(p)) && (p.name === n || p.argumentExpression === n)) return true;
    if (ts.isJsxAttribute(p) && /^(?:className|key|id|href|src|data-.*)$/.test(p.name.getText())) return true;
    return /^(?:function|event|error|struct|constructor|receive|fallback)\b/.test(n.text ?? ""); // (an ABI in words)
  };
  const visit = (n) => {
    if ((ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && !silent(n)) out.push([n, n.text]);
    else if (ts.isTemplateHead(n) || ts.isTemplateMiddle(n) || ts.isTemplateTail(n) || ts.isJsxText(n)) out.push([n, n.text]);
    ts.forEachChild(n, visit);
  };
  visit(src);
  return out.map(([n, text]) => ({ line: src.getLineAndCharacterOfPosition(n.getStart()).line + 1, text: text.replace(/\s+/g, " ").trim() }));
}

test("no page and no answer of INK Launcher speaks of ETH's token form", () => {
  const files = loaded(), found = [], used = new Set(); assert.ok(files.length > 400, `only ${files.length} files`);
  for (const f of files) {
    const at = path.relative(WEB, f);
    if (!/weth|wrap/i.test(readFileSync(f, "utf8"))) continue;
    for (const { line, text } of texts(f)) if (SAYS.test(text) && !STYLE.test(text) && !CODE.test(text)) { if (UNSEEN[at]?.some((x) => (x instanceof RegExp ? x.test(text) : x === text))) used.add(at); else found.push(`${at}:${line}: ${text.slice(0, 160)}`); }
  }
  assert.deepEqual(found, []); assert.deepEqual(Object.keys(UNSEEN).filter((f) => !used.has(f)), [], "the list of exceptions is no longer than it has to be");
});
