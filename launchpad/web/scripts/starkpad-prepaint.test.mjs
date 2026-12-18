// Owner 2026-12-08: "when i hard refresh, it shows me unipad.club branding, it shouldn't be anywhere like that".
// The root <html> is served as UniPad's (data-site="unipad"); STARKPad's palette is html[data-snpad]. That marker was
// set by a script inside <main> on /starknet (after the nav had been sent) and only by client code on a token page, so
// a hard refresh wore UniPad's colours until the app's scripts ran. Now: a script first in <body> sets it before any
// paint on a STARKPad host or page, and on a STARKPad host it is never taken off between pages.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { register } from "node:module";

register(new URL("./ts-esm-hook.mjs", import.meta.url));
const { starkpadPrepaint, isStarkpadHost } = await import("../lib/site.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const T = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";

function run(js, hostname, pathname, search = "") {
  const attrs = {};
  new Function("location", "document", js)({ hostname, pathname, search }, { documentElement: { setAttribute: (k, v) => { attrs[k] = v; } } });
  return attrs;
}

test("every page of a STARKPad host is STARKPad's from the first paint", () => {
  const js = starkpadPrepaint("/launchpad");
  for (const host of ["starkpad.fun", "www.starkpad.fun", "STARKPAD.FUN", "starkpad.unipad.club"]) {
    for (const path of ["/launchpad", "/launchpad/starknet", `/launchpad/terminal/${T}`, "/launchpad/anything/else", "/"]) {
      assert.deepEqual(run(js, host, path), { "data-snpad": "" }, `${host}${path}`);
      assert.ok(isStarkpadHost(host) || host === "STARKPAD.FUN");
    }
  }
});

test("on other hosts: only the /starknet section and a Starknet token's terminal page; never a look-alike host", () => {
  const js = starkpadPrepaint("/launchpad");
  const on = (path, search) => "data-snpad" in run(js, "unipad.club", path, search);
  assert.equal(on("/launchpad/starknet"), true); assert.equal(on("/launchpad/starknet/docs"), true);
  assert.equal(on(`/launchpad/terminal/${T}`, "?chain=starknet"), true); assert.equal(on(`/launchpad/terminal/${T}/`, "?ref=a&chain=starknet&x=1"), true);
  // an Aptos object address is the same shape: the chain decides, and no chain is not Starknet
  assert.equal(on(`/launchpad/terminal/${T}`, "?chain=aptos"), false); assert.equal(on(`/launchpad/terminal/${T}`, ""), false);
  assert.equal(on(`/launchpad/terminal/${T}`, "?chain=starknetx"), false); assert.equal(on(`/launchpad/terminal/${T}`, "?xchain=starknet"), false);
  assert.equal(on("/launchpad/terminal/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "?chain=starknet"), false, "an EVM address is not a Starknet token");
  for (const p of ["/launchpad", "/launchpad/arc", "/launchpad/starknetx", "/launchpad/bridge", "/launchpad/zk"]) assert.equal(on(p), false, p);
  for (const h of ["evilstarkpad.fun", "starkpad.fun.evil.com", "starkpad.fun.", "notstarkpad.unipad.club", "unipad.club"]) assert.deepEqual(run(js, h, "/launchpad"), {}, h);
});

test("the base path is stripped, an empty one works, and a broken environment never throws", () => {
  assert.deepEqual(run(starkpadPrepaint(""), "localhost", "/starknet"), { "data-snpad": "" });
  assert.deepEqual(run(starkpadPrepaint(""), "localhost", "/launchpad/starknet"), {}, "no base path: /launchpad is just a path");
  assert.deepEqual(run(starkpadPrepaint("/launchpad"), "localhost", "/starknet"), { "data-snpad": "" }, "a path without the base is read as it is");
  assert.doesNotThrow(() => new Function("location", "document", starkpadPrepaint("/launchpad"))(undefined, undefined));
  assert.doesNotMatch(starkpadPrepaint('/a"b</script>'), /<\/script>(?!")|[^\\]"b/, "the base is JSON-quoted");
  assert.ok(starkpadPrepaint("/launchpad").length < 600, "tiny: it runs inline on every page");
});

test("it runs first in <body>, before the chrome; the theme is not dropped between pages on a STARKPad host", () => {
  const layout = read("app/layout.tsx");
  assert.match(layout, /<body className="min-h-screen">\s*\{\/\*[^\n]*\*\/\}\s*<script dangerouslySetInnerHTML=\{\{ __html: UNIPAD_PREPAINT \}\} \/>\s*\{\/\*[^\n]*\*\/\}\s*<script dangerouslySetInnerHTML=\{\{ __html: starkpadPrepaint\(BASE_PATH\) \}\} \/>/);
  assert.ok(layout.indexOf("starkpadPrepaint(BASE_PATH)") < layout.indexOf("<UnipadSite />"), "ahead of everything that renders");
  assert.match(layout, /<html lang="en" data-site="unipad"[^\n]*suppressHydrationWarning>/, "the marker is set by script: <html>'s own attributes are not hydration-checked");
  const theme = read("components/starknet/StarkpadTheme.tsx");
  assert.match(theme, /if \(!isStarkpadHost\(window\.location\.hostname\)\) root\.removeAttribute\("data-snpad"\);/);
  assert.equal((theme.match(/removeAttribute\("data-snpad"\)/g) ?? []).length, 1, "the only place it is taken off");
});
