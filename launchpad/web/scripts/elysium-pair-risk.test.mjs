import assert from "node:assert/strict";
import { test } from "node:test";
import { KNTQ, KNTQ_WARNING, WNVDAX, WNVDAX_NOTE, pairRisk, quoteAssetOf } from "../lib/elysium/pairRisk.ts";

const HYPE = "0x0000000000000000000000000000000000000000";
const tok = "0x1111111111111111111111111111111111111111";

test("a token quoted in KNTQ gets the warning (Boxa's KNTQ pool empty, or not read yet)", () => {
  assert.equal(quoteAssetOf(tok, { t0: KNTQ, t1: tok }), KNTQ.toLowerCase());
  assert.deepEqual(pairRisk(tok, { t0: tok, t1: KNTQ }), { level: "warn", badge: "KNTQ pair", text: KNTQ_WARNING });
  assert.equal(pairRisk(tok, { t0: tok, t1: KNTQ }, false)?.level, "warn");
});

test("if Boxa's KNTQ pool regains liquidity (read live), the warning softens to a note", () => {
  assert.equal(pairRisk(tok, { t0: tok, t1: KNTQ }, true)?.level, "note");
});

test("wNVDAx itself, or a token quoted in it, gets the softer peg note", () => {
  assert.equal(pairRisk(WNVDAX, { t0: HYPE, t1: WNVDAX })?.text, WNVDAX_NOTE);
  assert.equal(pairRisk(tok, { t0: WNVDAX, t1: tok })?.level, "note");
});

test("KNTQ itself and ordinary HYPE pairs carry no warning", () => {
  assert.equal(pairRisk(KNTQ, { t0: HYPE, t1: KNTQ }), null);
  assert.equal(pairRisk(tok, { t0: HYPE, t1: tok }), null);
  assert.equal(pairRisk(tok, null), null);
});
