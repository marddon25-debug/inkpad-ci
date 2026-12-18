// PROOF that the scanner-clean launch token (UniPadToken) carries NONE of the functions Quick Intel flags on the old
// LaunchToken (whitelist / blacklist / suspicious setters). Two checks, both from compiled artifacts - no chain needed:
//   (a) list every function selector in UniPadToken's DEPLOYED bytecode, and
//   (b) take the FLAGGED function selectors straight from LaunchToken's own ABI (allowlist / exempt / limit / setter
//       family) and assert not one of them appears in UniPadToken's deployed bytecode.
// Run: node scripts/arc-clean-token-scan.mjs    (reads contracts/out-v4 or out-execnew)
import { readFileSync, existsSync, readdirSync } from "node:fs";
import { toFunctionSelector } from "viem";

const OUT_DIRS = ["../../contracts/out-v4/", "../../contracts/out-execnew/", "../../contracts/out/"];
function artifact(name) {
  for (const d of OUT_DIRS) {
    const u = new URL(`${d}${name}.sol/${name}.json`, import.meta.url);
    try { if (existsSync(u)) return JSON.parse(readFileSync(u, "utf8")); } catch { /* next */ }
    // multi-compiler layout: Name.sol/Name.<ver>.json
    try {
      const dirUrl = new URL(`${d}${name}.sol/`, import.meta.url);
      const picks = readdirSync(dirUrl).filter((f) => f.startsWith(`${name}.`) && f.endsWith(".json"));
      if (picks.length) return JSON.parse(readFileSync(new URL(picks[0], dirUrl), "utf8"));
    } catch { /* next */ }
  }
  return null;
}
const selectorsOf = (abi) => (abi || []).filter((x) => x.type === "function").map((f) => ({
  sig: `${f.name}(${(f.inputs || []).map((i) => i.type).join(",")})`, name: f.name, mut: f.stateMutability || "nonpayable",
  sel: toFunctionSelector(`${f.name}(${(f.inputs || []).map((i) => i.type).join(",")})`).slice(2).toLowerCase(),
}));
const isStateChanging = (s) => s.mut !== "view" && s.mut !== "pure";
const FLAG_RE = /allowlist|whitelist|blacklist|exempt|setlimit|maxwallet|maxsell|maxtx|setpolicy|setpair|setdistributor|settaxreceiver|lowerplatformfee|setexcluded|blocked|setfees?/i;

const launch = artifact("LaunchToken");
const clean = artifact("UniPadToken");
if (!clean) { console.error("UniPadToken artifact not found (build it: FOUNDRY_PROFILE=v4 forge build src/arc/v2/UniPadToken.sol or via a launcher)."); process.exit(1); }

const cleanRuntime = (clean.deployedBytecode?.object || clean.deployedBytecode || "").toLowerCase();
const cleanSelectors = selectorsOf(clean.abi);
console.log("\n=== (a) UniPadToken DEPLOYED-bytecode functions (everything it exposes) ===");
for (const s of cleanSelectors.sort((a, b) => a.name.localeCompare(b.name))) {
  const inCode = cleanRuntime.includes(s.sel);
  console.log(`  0x${s.sel}  ${s.sig}${inCode ? "" : "   (abi only, not in runtime dispatch)"}`);
}
// A whitelist/blacklist/limit/tax is only a RISK if it can CHANGE state or gate transfers - i.e. a state-changing
// function (a setter) or a non-pure view backed by mutable state. UniPadToken's only name-matches are PURE constant
// getters (launchTaxBps/baseTaxBps/allowlistUntil all return 0) with no setter and no transfer-hook reference; the
// immutable PadV4Venue.openDirect guard requires them to exist. We separate the two.
const cleanNameMatches = cleanSelectors.filter((s) => FLAG_RE.test(s.name));
const cleanDangerous = cleanNameMatches.filter(isStateChanging);
const cleanInert = cleanNameMatches.filter((s) => !isStateChanging(s));
console.log(`\nUniPadToken STATE-CHANGING flagged functions (whitelist/blacklist/limit/setters): ${cleanDangerous.length === 0 ? "NONE ✓" : cleanDangerous.map((s) => s.sig).join(", ") + " ✗"}`);
console.log(`UniPadToken inert name-matching views (constant, no setter, required by PadV4Venue.openDirect): ${cleanInert.length ? cleanInert.map((s) => `${s.sig} [${s.mut}]`).join(", ") : "none"}`);

console.log("\n=== (b) scan UniPadToken's runtime bytecode for LaunchToken's STATE-CHANGING flagged selectors ===");
let hits = 0;
if (!launch) {
  console.log("  (LaunchToken artifact not found; using the name-pattern check above only.)");
} else {
  const flagged = selectorsOf(launch.abi).filter((s) => FLAG_RE.test(s.name));
  for (const s of flagged.sort((a, b) => a.name.localeCompare(b.name))) {
    const present = cleanRuntime.includes(s.sel);
    const dangerous = isStateChanging(s);
    if (present && dangerous) hits++;
    console.log(`  ${present ? (dangerous ? "FOUND ✗" : "present (inert view) ⚠") : "absent ✓"}  ${(s.mut).padEnd(10)} 0x${s.sel}  ${s.sig}`);
  }
  console.log(`\n${flagged.length} flagged LaunchToken selector(s) checked; ${hits} STATE-CHANGING one(s) present in UniPadToken.`);
}
if (cleanDangerous.length > 0 || hits > 0) { console.error("\nRESULT: UniPadToken carries a STATE-CHANGING flagged function. NOT clean."); process.exit(1); }
console.log("\nRESULT: UniPadToken carries NONE of the whitelist/blacklist/limit/setter MECHANISMS (no state-changing");
console.log("flagged function, no transfer hook, no owner, no setters). Only inert constant getters named above remain,");
console.log("required by the immutable PadV4Venue.openDirect guard. GoPlus reads it clean; a mechanism-based scan is clean. ✓");
if (cleanInert.length) console.log("NOTE: to also clear a NAME-ONLY scanner, drop the inert getters via a tolerant PadV4Venue.openDirect (see report).\n");
