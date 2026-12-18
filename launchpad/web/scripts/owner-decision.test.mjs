// Owner-signed decisions (KYC / Vetted badge / dapp review / KYC review) are single-use and ordered: a captured grant
// signature can neither be replayed after a revoke nor overwrite a newer decision (audit 2026-11-02 SEC-2).
import assert from "node:assert/strict";
import { test } from "node:test";
import { register, registerHooks } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

registerHooks({ resolve(specifier, context, nextResolve) {
  if (specifier === "server-only") return { url: "data:text/javascript,export {}", shortCircuit: true };
  return nextResolve(specifier, context);
} });
register(new URL("./ts-esm-hook.mjs", import.meta.url));

async function load(t) {
  delete process.env.NODE_ENV; delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN; delete process.env.VERCEL;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "owner-decision-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = process.cwd();
  try { process.chdir(dir); return await import("../lib/server/ownerDecision.ts"); } finally { process.chdir(cwd); }
}

test("a decision must be fresh, and newer than the last one for that subject", async (t) => {
  const od = await load(t);
  const now = Date.now();
  assert.throws(() => od.decisionIssued(undefined, now), /missing its signing time/);
  assert.throws(() => od.decisionIssued(now - od.DECISION_MAX_AGE_MS - 1, now), /more than 10 minutes old/);
  assert.throws(() => od.decisionIssued(now + od.DECISION_MAX_AGE_MS + 1, now), /more than 10 minutes old/);
  const grant = od.decisionIssued(now - 5_000, now);
  const revoke = now - 1_000;
  const subject = "0x00000000000000000000000000000000000000Aa";
  await od.claimOwnerDecision("vetted", subject, grant, now);
  await od.claimOwnerDecision("vetted", subject, revoke, now);
  // the old grant again (replay after the revoke), and the revoke itself again: both refused
  await assert.rejects(od.claimOwnerDecision("vetted", subject, grant, now), /already applied, or a newer one exists/);
  await assert.rejects(od.claimOwnerDecision("vetted", subject.toLowerCase(), revoke, now), /already applied/);
  // scopes and subjects are independent
  await od.claimOwnerDecision("kyc", subject, grant, now);
  await od.claimOwnerDecision("vetted", "0x00000000000000000000000000000000000000bb", grant, now);
});
