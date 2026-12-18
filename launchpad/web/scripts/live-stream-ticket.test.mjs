// The order stream's URL carries a 10-minute read-only ticket, never the wallet's credential (audit 2026-11-02 BSO-2).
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

test("a ticket opens only its own wallet's stream, and only until it expires", async (t) => {
  delete process.env.NODE_ENV; delete process.env.KV_REST_API_URL; delete process.env.KV_REST_API_TOKEN; delete process.env.VERCEL;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "stream-ticket-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = process.cwd();
  let st;
  try { process.chdir(dir); st = await import("../lib/server/live/streamTicket.ts"); } finally { process.chdir(cwd); }
  const maker = "0x00000000000000000000000000000000000000Aa";
  const now = Date.now();
  const ticket = await st.mintStreamTicket(maker, now);
  assert.match(ticket, /^[A-Za-z0-9_-]{24}$/);
  assert.equal(await st.streamTicketMaker(ticket, now + 1000), maker.toLowerCase());
  assert.equal(await st.streamTicketMaker(ticket, now + st.STREAM_TICKET_TTL_MS + 1), null); // expired
  assert.equal(await st.streamTicketMaker("A".repeat(24), now), null); // never minted
  assert.equal(await st.streamTicketMaker("../../etc/passwd", now), null); // malformed
  assert.notEqual(await st.mintStreamTicket(maker, now), ticket); // random per mint
});
