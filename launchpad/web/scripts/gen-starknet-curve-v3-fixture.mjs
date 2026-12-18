// Turns `snforge test test_v3_web_vectors` output (cairo/starkpad_curve/tests/test_v3_web_vectors.cairo)
// into scripts/fixtures/starknet-curve-v3-vectors.json: the CONTRACT's own numbers for a fixed script
// of v3 launches, buys, sells and quotes. scripts/starknet-curve-v3.test.mjs replays them in the web math.
//   cd cairo/starkpad_curve && snforge test test_v3_web_vectors 2>&1 | node ../../scripts/gen-starknet-curve-v3-fixture.mjs
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const input = fs.readFileSync(0, "utf8");
if (!/\[PASS\] [^\n]*test_v3_web_vectors::web_vectors/.test(input)) throw new Error("the snforge run did not pass: no fixture written");
const rows = input.split("\n").filter((l) => l.startsWith("VEC ")).map((l) => JSON.parse(l.slice(4)));
const launches = [];
for (const r of rows) {
  if (r.k === "launch") launches.push({ ...r, steps: [] });
  else if (r.k === "end") continue;
  else launches.at(-1).steps.push(r);
}
if (launches.length < 5) throw new Error(`expected 5 launches, got ${launches.length}`);
const out = {
  source: "cairo/starkpad_curve/tests/test_v3_web_vectors.cairo (StarkPadCurveV3 on the mock Ekubo core; snforge 0.64.1, scarb 2.15.2)",
  generated: new Date().toISOString().slice(0, 10),
  launches,
};
const dest = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "starknet-curve-v3-vectors.json");
fs.writeFileSync(dest, JSON.stringify(out, null, 1) + "\n");
console.log(`wrote ${dest}: ${launches.length} launches, ${launches.reduce((a, l) => a + l.steps.length, 0)} steps`);
