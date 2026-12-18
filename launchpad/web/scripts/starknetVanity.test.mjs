// StarkTools vanity address (lib/starknet/vanity): the fast engine (windowed pedersen tables, batched inversion, own
// poseidon) must give exactly starknet.js's address for every salt kind, the pattern matcher and odds must be right,
// and the launch salt the server accepts is bounded.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { hash } from "starknet";

const E = await import("../lib/starknet/vanity/engine.ts");
const S = await import("../lib/starknet/vanity/salt.ts");
const read = (p) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

test("reference pedersen and poseidon match starknet.js", () => {
  for (const [a, b] of [[0n, 0n], [1n, 2n], [2n ** 251n, 7n], [E.P - 1n, 5n], [2n ** 248n - 1n, 2n ** 248n]]) {
    assert.equal(E.pedersenRef(a, b), BigInt(hash.computePedersenHash(a, b)));
  }
  for (const [a, b] of [[0n, 0n], [123n, 456n], [2n ** 250n, 9n], [E.P - 1n, E.P - 2n]]) {
    assert.equal(E.poseidon2(a, b), BigInt(hash.computePoseidonHashOnElements([a, b])));
  }
});

test("every grind kind gives starknet.js's address", () => {
  const cls = 0x0540d7f5ec7ecf317e68d48564934cb99259781b1ee3cedbbc37ec5337f8e688n, caller = 0x0123456789abcdefn;
  const ctor = ["0x1", "0x99", "0x" + (2n ** 250n).toString(16)];
  const ctorHash = BigInt(hash.computeHashOnElements(ctor));
  const cases = [
    ["raw", 0n], ["pedersen", BigInt("0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125")], ["poseidon", 0x047736b8n],
  ];
  for (const [kind, deployer] of cases) {
    const g = E.grinder({ kind, caller, deployer, classHash: cls, ctorHash, prefix: "", suffix: "7" }, 32);
    const r = g.run(1000n + BigInt(kind.length), 2048);
    assert.ok(r, kind);
    const s2 = kind === "raw" ? r.salt : kind === "pedersen" ? hash.computePedersenHash(caller, r.salt) : hash.computePoseidonHashOnElements([caller, r.salt]);
    const ref = BigInt(hash.calculateContractAddressFromHash(s2, cls, ctor, deployer));
    assert.equal(r.address, ref, kind);
    assert.ok(ref.toString(16).endsWith("7"), kind);
  }
});

test("matcher and odds", () => {
  const m = E.matcher("7a", "cafe");
  const a = (0x7an << 244n) | 0x1234cafen;
  assert.equal(m.test(a), true);
  assert.equal(m.test(a ^ 1n), false);
  assert.equal(m.test(a ^ (1n << 247n)), false);
  assert.equal(E.matcher("", "").test(5n), true);
  assert.equal(E.expectedTries("", "cafe"), 65536);
  assert.equal(E.expectedTries("7", ""), 8);
  assert.equal(E.expectedTries("7a", "ff"), 8 * 16 * 256);
});

test("launch salt: optional, hex, below 2^248", () => {
  assert.deepEqual(S.checkVanitySalt(undefined), { salt: null });
  assert.deepEqual(S.checkVanitySalt(""), { salt: null });
  assert.deepEqual(S.checkVanitySalt("0x00Ab"), { salt: "0xab" });
  assert.ok(S.checkVanitySalt("0x" + "f".repeat(62)).salt);
  assert.ok(S.checkVanitySalt("0x1" + "0".repeat(62)).error);
  assert.ok(S.checkVanitySalt("123").error);
  assert.ok(S.checkVanitySalt("0xzz").error);
});

test("no salt = the launch exactly as before; the vanity params pick the launch's pad and class", () => {
  const curve = read("lib/server/starknet/curve.ts");
  // the random fallback is the old line's expression, byte for byte; an absent salt takes it
  assert.match(curve, /\n  const salt = vanitySalt\(b\.salt\) \?\? "0x" \+ crypto\.randomBytes\(30\)\.toString\("hex"\);\n/);
  assert.equal((curve.match(/crypto\.randomBytes\(30\)/g) ?? []).length, 1);
  for (const v of [undefined, null, ""]) assert.equal(S.checkVanitySalt(v).salt, null);
  // the pad and class lines in curveVanityParams are a verbatim copy of planCurveLaunch's
  const body = (name) => { const i = curve.indexOf(`export async function ${name}(`); assert.ok(i > 0, name); return curve.slice(i, curve.indexOf("\n}\n", i)); };
  const padLines = (src) => {
    const a = src.indexOf("  const useV3 = !useV4 && (await curveV3Live());"), b = src.indexOf("\n", src.indexOf("  const tokenClass = useV4 ?"));
    assert.ok(a > 0 && b > a); return src.slice(a, b);
  };
  const plan = body("planCurveLaunch"), vanity = body("curveVanityParams");
  assert.equal(padLines(vanity), padLines(plan));
  assert.match(plan, /const useV4 = await curveV4Live\(\);/);
  assert.match(vanity, /const useV4 = await curveV4Live\(\);/);
  // same token constructor (name and ticker cleaned the same way, same uri)
  for (const src of [plan, vanity]) {
    assert.match(src, /const name = cleanName\(b\.name, 32, "name"\);/);
    assert.match(src, /const symbol = cleanName\(b\.symbol, 11, "ticker"\)\.toUpperCase\(\);/);
    assert.match(src, /const uri = "https:\/\/starkpad\.fun";/);
    assert.match(src, /tokenCtorCalldata\(name, symbol, uri, pad, creator\)/);
  }
  assert.match(read("app/api/starknet/curve/route.ts"), /case "vanity": return json\(await curveVanityParams\(body\)\)/);
  // the client sends a salt only when one was ground for this launch (opt-in)
  assert.match(read("lib/starknet/launcherFlow.ts"), /\.\.\.\(i\.salt \? \{ salt: i\.salt \} : \{\}\)/);
  assert.match(read("components/starknet/starktools/PadLaunchTool.tsx"), /salt: vanityOn \? vanity!\.salt : null/);
});

test("the vanity tool is behind NEXT_PUBLIC_STARKTOOLS_LAUNCH", () => {
  const cat = read("lib/starknet/starktools/catalog.ts");
  const launchList = cat.slice(cat.indexOf("export const LAUNCH_TOOLS"), cat.indexOf("export const STARK_TOOLS"));
  const mainList = cat.slice(cat.indexOf("export const STARK_TOOLS"));
  assert.match(launchList, /id: "vanity", tool: "vanity"/);
  assert.doesNotMatch(mainList, /id: "vanity"/);
  assert.match(mainList, /\.\.\.\(STARKTOOLS_LAUNCH \? LAUNCH_TOOLS : \[\]\)/);
  assert.match(read("components/starknet/starktools/StarkToolsHub.tsx"), /STARKTOOLS_LAUNCH && active\.tool === "vanity" && <VanityTool \/>/);
});

test("the tool never handles keys and stays STARKPad", () => {
  for (const f of ["components/starknet/starktools/VanityTool.tsx", "lib/starknet/vanity/vanity.worker.ts", "lib/starknet/vanity/engine.ts"]) {
    const visible = read(f).replace(/\/\/.*$/gm, "").replace(/\/\*[\s\S]*?\*\//g, "");
    assert.doesNotMatch(visible, /privateKey|mnemonic|secretKey|getStarkKey/, f);
    assert.doesNotMatch(visible, /UniPad|Launchy|Elysium/, f);
    assert.doesNotMatch(visible, /\p{Extended_Pictographic}|[–—]/u, f);
  }
});
