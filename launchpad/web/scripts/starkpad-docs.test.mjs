// STARKPad's public docs page (/starknet/docs): every address it shows is the repo's config, never a typed copy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { register } from "node:module";
import { readFileSync } from "node:fs";
register(new URL("./ts-esm-hook.mjs", import.meta.url));
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const D = await import("../lib/starknet/docsContracts.ts");
const curve = JSON.parse(read("lib/starknet/curvePad.json"));
const v2 = JSON.parse(read("lib/starknet/v2.json"));
const same = (a, b) => BigInt(a) === BigInt(b);
const byKey = (list) => Object.fromEntries(list.map((c) => [c.key, c]));

test("STARKPad contracts on the docs page are the config's", () => {
  const c = byKey(D.starkpadContracts());
  assert.equal(c.token.address, "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779");
  assert.ok(curve.pad, "curve pad deployed");
  assert.ok(same(c.curvePad.address, curve.pad));
  assert.ok(same(c.feeWallet.address, curve.feeRecipient));
  assert.ok(same(c.feeWallet.address, v2.platformRecipient), "the curve pad and the lockers pay the same fee wallet");
  assert.ok(same(c.lockerV4.address, v2.locker));
  assert.ok(same(c.taxPoolV4.address, v2.taxPool));
  assert.ok(same(c.vault.address, v2.vault));
  if (v2.lockerV5) { assert.ok(same(c.lockerV5.address, v2.lockerV5)); assert.ok(same(c.taxPoolV5.address, v2.taxPoolV5)); }
  if (v2.feeLocker) assert.ok(same(c.feeLocker.address, v2.feeLocker));
  for (const x of D.starkpadContracts()) if (x.address) assert.match(x.address, /^0x[0-9a-fA-F]{1,64}$/, x.key);
});

test("router comes only from the public build env; unset shows '-'", () => {
  const prev = process.env.NEXT_PUBLIC_STARKPAD_ROUTER;
  try {
    delete process.env.NEXT_PUBLIC_STARKPAD_ROUTER;
    assert.equal(byKey(D.starkpadContracts()).router.address, "");
    process.env.NEXT_PUBLIC_STARKPAD_ROUTER = " 0x0abc ";
    assert.equal(byKey(D.starkpadContracts()).router.address, "0x0abc");
  } finally {
    if (prev === undefined) delete process.env.NEXT_PUBLIC_STARKPAD_ROUTER; else process.env.NEXT_PUBLIC_STARKPAD_ROUTER = prev;
  }
  assert.ok(read("app/(site)/starknet/docs/page.tsx").includes('c.address || "-"'));
});

test("class hashes and third-party contracts are the config's", () => {
  const k = byKey(D.starkpadClasses());
  assert.ok(same(k.padClass.address, curve.padClass));
  assert.ok(same(k.tokenClass.address, curve.tokenClass));
  const t = byKey(D.thirdPartyContracts());
  assert.ok(same(t.strk.address, curve.quote));
  assert.ok(same(t.ekuboCore.address, v2.ekubo.core));
  assert.ok(same(t.ekuboRouter.address, v2.ekubo.router));
  assert.ok(same(t.avnu.address, v2.avnuExchange));
  assert.equal(D.voyagerContract("0x1"), "https://voyager.online/contract/0x1");
});

test("docs page: STARKPad brand only, in the sitemap and the /docs redirect", () => {
  const page = read("app/(site)/starknet/docs/page.tsx") + read("lib/starknet/docsContracts.ts");
  assert.doesNotMatch(page, /launchy/i);
  assert.doesNotMatch(page, /\p{Extended_Pictographic}/u);
  assert.match(read("app/sitemap.ts"), /\/starknet\/docs`/);
  const cfg = read("next.config.js");
  assert.match(cfg, /source: "\/docs", has: starkpad, destination: "\/starknet\/docs", permanent: true/);
  assert.match(cfg, /source: "\/docs", has: starkpad, destination: `\$\{basePath\}\/starknet\/docs`, basePath: false, permanent: true/);
});
