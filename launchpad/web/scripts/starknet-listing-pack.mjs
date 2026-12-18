#!/usr/bin/env node
// STARKPad listing pack (docs/STARKPAD_PUMPFUN_METADATA_PLAN.md step 2): prints, for one STARKPad token, ready-to-paste
// fields for the GeckoTerminal token-info form, DexScreener token info, AVNU community verification and the Ekubo token
// list request, from the same source of truth as the token list (GET /api/starknet/token-meta/{address}). It only
// READS that endpoint (or a saved copy) and prints: nothing is submitted, posted or sent anywhere.
//
//   node scripts/starknet-listing-pack.mjs 0x039d...c779                    from https://starkpad.fun/launchpad
//   node scripts/starknet-listing-pack.mjs 0x... --base http://localhost:3100/launchpad
//   node scripts/starknet-listing-pack.mjs --file meta.json                  a saved token-meta answer (no network)
//   add --json for the pack as JSON
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// the pure lib is TypeScript: re-run under --experimental-strip-types when this node doesn't strip types already
if (!process.features?.typescript && !process.execArgv.includes("--experimental-strip-types")) {
  const r = spawnSync(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", fileURLToPath(import.meta.url), ...process.argv.slice(2)], { stdio: "inherit" });
  process.exit(r.status ?? 1);
}
const { formatPack, submissionPack } = await import(new URL("../lib/starknet/listingMeta.ts", import.meta.url).href);

const args = process.argv.slice(2);
const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args[i + 1] : undefined; };
const asJson = args.includes("--json");
const file = opt("--file");
const base = (opt("--base") ?? "https://starkpad.fun/launchpad").replace(/\/$/, "");
const address = args.find((a, i) => /^0x[0-9a-fA-F]{1,64}$/.test(a) && !["--base", "--file"].includes(args[i - 1]));
const die = (m) => { console.error(m); process.exit(1); };

let meta;
if (file) {
  try { meta = JSON.parse(readFileSync(file, "utf8")); } catch (e) { die(`can't read ${file}: ${e.message}`); }
} else {
  if (!address) die("usage: node scripts/starknet-listing-pack.mjs <token address> [--base URL] [--json] | --file meta.json");
  let u;
  try { u = new URL(`${base}/api/starknet/token-meta/${address.toLowerCase()}`); } catch { die("bad --base URL"); }
  if (u.protocol !== "https:" && !/^(localhost|127\.0\.0\.1|\[::1\])$/.test(u.hostname)) die("--base must be https (or localhost)");
  const r = await fetch(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(15_000) }).catch((e) => die(`couldn't reach ${u.origin}: ${e.message}`));
  if (r.status === 404) die("not a STARKPad token (or not on the token list yet: it refreshes every 5 minutes)");
  if (r.status === 400) die("not a Starknet token address");
  if (!r.ok) die(`${u.origin} answered ${r.status}: try again shortly`);
  meta = await r.json();
}
if (meta?.schema !== "starkpad-token-meta/1") die("that is not a STARKPad token-meta answer");
console.log(asJson ? JSON.stringify({ address: meta.address, ready: meta.ready, missing: meta.missing, sections: submissionPack(meta) }, null, 2) : formatPack(meta));
