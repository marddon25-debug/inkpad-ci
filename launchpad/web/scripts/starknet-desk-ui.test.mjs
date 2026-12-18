// STARKPad bundle desk clean-up (owner 2026-12-06: "fix the bundle, it looks messed up"), checked on the dev port at
// 1440 and 375 with a local test wallet: one Connect in the page body, no stale 0.5 STRK text, a blocked trade reads as
// a note (not a bright button), no lone "-" lines, no other brand's name, balances on two clean lines, a failure's
// reason on its own line, row buttons beside the slider on phones. UI only: nothing about what is signed or sent.
import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const D = read("components/bundle/StarknetDesk.tsx");
const P = read("app/(site)/starknet/bundle/page.tsx");

test("one Connect in the page body (the header has its own)", () => {
  assert.doesNotMatch(P, /StarknetConnect/);
  assert.equal((D.match(/<StarknetConnect \/>/g) ?? []).length, 1);
  assert.doesNotMatch(D, /Connect a wallet first\./);
});

test("no stale or duplicate text: real reserve, no lone '-', no other brand, preview only with something to trade", () => {
  assert.doesNotMatch(D, /0\.5 gas reserve/);
  assert.match(D, /`Fund the checked wallets first: each keeps \$\{strkText\(BUY_RESERVE\)\} STRK for gas`/);
  assert.doesNotMatch(D, /UniPad/);
  assert.match(D, /\{each\.hi > 0n && n \? \(\n\s+<p className="font-mono text-\[12px\]" data-fund-result>/);
  assert.match(D, /\{legsIn\.length > 0 && <p className="text-\[11px\] text-mut" data-fee-preview=\{st\.side\}>/);
  assert.match(D, /reason \? "!bg-white\/\[0\.05\] !font-medium !text-mut"/);
});

test("rows: balances on two lines, the failure reason full width, buttons beside the slider on phones", () => {
  assert.match(D, /<span className="block truncate">\{fmt\(b\.quote, 18\)\} STRK<\/span><span className="block truncate text-mut">/);
  assert.match(D, /data-row-reason>\{l\.note\.charAt\(0\)\.toUpperCase\(\) \+ l\.note\.slice\(1\)\}<\/p>/);
  assert.match(D, /<div className="col-span-2 flex min-w-0 items-center gap-2 sm:col-span-1">/);
  assert.match(D, /<div className="flex justify-end gap-1\.5" data-row-trade>/);
  assert.match(D, /whitespace-nowrap text-\[11px\] text-acc hover:underline" title="Every checked row back to the master value">reset rows/);
});
