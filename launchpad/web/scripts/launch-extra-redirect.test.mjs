#!/usr/bin/env node
// next.config.js's Arc-only redirect (/chain/<key> → /chain/arc-mainnet) must keep the chain page of every listed launch
// chain: Arc, Elysium once served, and NEXT_PUBLIC_LAUNCH_EXTRA's chains once served. v461 shipped the listing with this
// rule still Arc+Elysium only, so /chain/robinhood 307'd to Arc while the sitemap linked it. The redirects only exist with
// a basePath (production /launchpad), which is why a fork build without one never showed the bug.
import assert from "node:assert/strict";
import test from "node:test";
import { execFileSync } from "node:child_process";

const web = new URL("..", import.meta.url).pathname;
function chainRule(env) {
  const out = execFileSync(process.execPath, ["-e", `
    const c = require("./next.config.js");
    c.redirects().then((rs) => { const r = rs.find((x) => x.source.startsWith("/chain/:key") && x.destination === "/chain/arc-mainnet"); console.log(r ? r.source : ""); });
  `], { cwd: web, env: { PATH: process.env.PATH, NEXT_PUBLIC_BASE_PATH: "/launchpad", ...env } }).toString().trim();
  const m = /^\/chain\/:key\((.*)\)$/.exec(out);
  assert.ok(m, `no Arc-only chain redirect rule (${out})`);
  const re = new RegExp(`^${m[1]}$`);
  return (key) => re.test(key); // true = redirected to Arc
}
const SERVED = "arc-mainnet,elysium-mainnet,robinhood,bsc-mainnet";

test("switch on: Robinhood and BNB chain pages open, an unlisted chain still goes to Arc", () => {
  const redirected = chainRule({ NEXT_PUBLIC_LAUNCH_EXTRA: "1", NEXT_PUBLIC_CHAINS: SERVED });
  for (const k of ["arc-mainnet", "elysium-mainnet", "robinhood", "bsc-mainnet"]) assert.equal(redirected(k), false, k);
  for (const k of ["base-mainnet", "monad-mainnet", "robinhoodx", "arc-mainnetfoo"]) assert.equal(redirected(k), true, k);
});

test("switch off or chain not served: exactly today's Arc (+ Elysium)", () => {
  for (const env of [{ NEXT_PUBLIC_CHAINS: SERVED }, { NEXT_PUBLIC_LAUNCH_EXTRA: "0", NEXT_PUBLIC_CHAINS: SERVED }, { NEXT_PUBLIC_LAUNCH_EXTRA: "1", NEXT_PUBLIC_CHAINS: "arc-mainnet,elysium-mainnet" }]) {
    const redirected = chainRule(env);
    assert.equal(redirected("arc-mainnet"), false);
    assert.equal(redirected("elysium-mainnet"), false);
    assert.equal(redirected("robinhood"), true, JSON.stringify(env));
    assert.equal(redirected("bsc-mainnet"), true, JSON.stringify(env));
  }
});

test("a subset names only that chain", () => {
  const redirected = chainRule({ NEXT_PUBLIC_LAUNCH_EXTRA: "robinhood", NEXT_PUBLIC_CHAINS: SERVED });
  assert.equal(redirected("robinhood"), false);
  assert.equal(redirected("bsc-mainnet"), true);
});
