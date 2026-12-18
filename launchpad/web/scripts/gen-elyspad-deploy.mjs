// Builds lib/generated/elyspadDeploy.json: the Elysium pad v3.2 stack (pad, v4 venue + PadFeeHook, WHYPE quote, LaunchBundler,
// swap layer) as the ORDERED transactions the fork rehearsal broadcast (contracts/ops/pad-v3.2-elysium-2026-11-03/
// rehearsal-2026-11-03, 8/8 smokes), templated so /owner/elyspad can replay them from the owner's own wallet:
//   - every address a step CREATED is written <<An>> (n = that step), the pad's constructor-made locker <<LOCKER>>, and
//     the fee recipient <<FEE>>; the page fills them from its own receipts (and pad.locker()) before each signature.
//   - the hook's CREATE2 salt is dropped (step kind "create2hook"): it depends on the venue's address, so the page
//     mines a salt whose address carries PadFeeHook.REQUIRED_FLAGS (0x2044 in the low 14 bits).
//   - the swap layer's fee recipient was the rehearsal deployer (0xC80f…, an ops-copy bug, fixed there): it is <<FEE>> too.
// `node scripts/gen-elyspad-deploy.mjs` rewrites the JSON; `--check` exits 1 if it is stale.
import { readFileSync, writeFileSync } from "node:fs";

const R = new URL("../../contracts/ops/pad-v3.2-elysium-2026-11-03/rehearsal-2026-11-03/", import.meta.url);
const OUT = new URL("../lib/generated/elyspadDeploy.json", import.meta.url);
const read = (f) => JSON.parse(readFileSync(new URL(f, R), "utf8"));

const FEE = "a6274c9b22c127143b201294eddc51c344444444";
const OPS_DEPLOYER_AS_FEE = "c80f546912cb17f3c3bcdb4da0dc6358e498fc72";
const REHEARSAL_SENDER = "f39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const CREATE2 = "0x4e59b44847b379578588920ca78fbf26c0b4956c";
const WHYPE = "0xba876237b0f021a6c6d852d6c26e107997cc5e81";

const raw = [];
for (const f of ["padv3", "v4venue", "quotes", "bundler", "swap"]) {
  if (f === "quotes") {
    const t = read("quotes-elysium-mainnet.tx.json");
    raw.push({ type: "CALL", name: "setQuotes(address[],bool,uint256[])", to: t.to, data: t.input, created: null });
    continue;
  }
  for (const t of read(`${f}-elysium-mainnet.json`).transactions) {
    const tx = t.transaction;
    raw.push({ type: t.transactionType, name: t.transactionType === "CALL" ? t.function : t.contractName, to: tx.to ?? null, data: tx.input ?? tx.data, created: t.contractAddress ?? null });
  }
}
// the pad's locker (built in its constructor) from the rehearsal plan
const plan = read("plan-elysium-mainnet.json");
// each CREATE's runtime size (immutables do not change it): /owner/elyspad finds an earlier run's contracts on chain by
// it, among the deploying wallet's own creations (lib/elysium/padDeploy.ts recoverState). All distinct (checked below).
// (frozen with the rehearsal: rehearsal-2026-11-03/runtime-sizes.json, measured from its build and on the live deploy)
const SIZES = read("runtime-sizes.json");
const runtimeSize = (name) => { if (!SIZES[name]) throw new Error(`no runtime size for ${name}`); return SIZES[name]; };
const locker = String(plan.contracts.locker).toLowerCase().slice(2);

const addrs = new Map(); // rehearsal address (no 0x, lower) -> placeholder
raw.forEach((r, i) => { if (r.created && r.type === "CREATE") addrs.set(r.created.toLowerCase().slice(2), `<<A${i}>>`); });
// CREATE2 library steps keep their real (deployer-independent) address; the hook's is mined again
raw.forEach((r, i) => { if (r.created && r.type === "CREATE2" && /PadFeeHook/.test(r.name)) addrs.set(r.created.toLowerCase().slice(2), `<<A${i}>>`); });
addrs.set(locker, "<<LOCKER>>");
addrs.set(FEE, "<<FEE>>");
addrs.set(OPS_DEPLOYER_AS_FEE, "<<FEE>>");

const template = (hex) => { let s = hex.toLowerCase(); for (const [a, p] of addrs) s = s.split(a).join(p); return s; };
const toOf = (to) => {
  if (!to) return null;
  const a = to.toLowerCase();
  if (a === CREATE2) return CREATE2;
  if (a.slice(2) === locker) return "@LOCKER";
  for (const [r, p] of addrs) if (a.slice(2) === r) return "@" + p.slice(2, -2);
  return a;
};
const LABEL = {
  "LaunchTokenDeployer.0.8.35": "Token deployer library (CREATE2, shared address)", PadLaunchArm: "Launch arm library (CREATE2, shared address)",
  VaultFactory: "Vault factory", Launchpad: "Launchpad (pad v3.2)", LaunchRouter: "Launch router (v3; unwired on v3.2)", PresaleVault: "Presale vault",
  CommunityPool: "Community pool implementation", PadFeeRouter: "App fee router (30 bps)", PadV4Venue: "v4 venue",
  PadFeeHook: "v4 fee hook (CREATE2, salt mined here)", LaunchBundler: "Opening-buy bundler", MiniQuoterV2: "Swap quoter",
  ArcSwapRouter: "Swap router", CappedSwapRouter: "Capped swap router",
  "setCommunityImpl(address)": "Locker: community implementation", "setV3lpOff()": "Pad: V3LP off (v3.2)",
  "setFeeRouter(address)": "Venue: app fee router", "setHook(address)": "Venue: fee hook", "setRouter(address)": "Pad: router = venue",
  "setGraduator(address)": "Pad: graduator = venue", "setQuotes(address[],bool,uint256[])": "Pad: WHYPE pairing + cap unit",
};
const steps = raw.map((r, i) => {
  const label = LABEL[r.name] ?? r.name;
  const base = { id: i, label, data: template(r.data) };
  if (r.type === "CREATE") return { ...base, kind: "create", contract: r.name, runtimeSize: runtimeSize(r.name) };
  if (r.type === "CREATE2" && /PadFeeHook/.test(r.name)) return { ...base, kind: "create2hook", to: CREATE2, data: "0x" + template(r.data).slice(2 + 64) };
  if (r.type === "CREATE2") return { ...base, kind: "create2", to: CREATE2, expect: r.created.toLowerCase() };
  return { ...base, kind: "call", to: toOf(r.to) };
});
{ const sz = steps.filter((x) => x.kind === "create").map((x) => x.runtimeSize); if (new Set(sz).size !== sz.length) throw new Error("two CREATE steps share a runtime size"); }
// nothing of the rehearsal's own deployer may survive into a step (the pad's admin is whoever signs)
for (const s of steps) if (s.data.includes(REHEARSAL_SENDER)) throw new Error(`step ${s.id} embeds the rehearsal sender`);
for (const s of steps) if (!/^0x([0-9a-f]|<<(A\d+|LOCKER|FEE)>>)*$/.test(s.data)) throw new Error(`step ${s.id}: unexpected bytes in template`);

const out = {
  source: "contracts/ops/pad-v3.2-elysium-2026-11-03/rehearsal-2026-11-03 (fork of 99901, 8/8 smokes)",
  chainId: 99901,
  feeRecipient: "0x" + FEE,
  whype: WHYPE,
  poolManager: "0x06c63714fbf1f5753017123e2fcfdede4540b2c4",
  create2: CREATE2,
  hookFlags: "0x2044",
  minCurveVirtualBase: String(plan.minCurveVirtualBase),
  steps,
};
const text = JSON.stringify(out, null, 1) + "\n";
if (process.argv.includes("--check")) {
  const cur = readFileSync(OUT, "utf8");
  if (cur !== text) { console.error("lib/generated/elyspadDeploy.json is stale: run node scripts/gen-elyspad-deploy.mjs"); process.exit(1); }
  console.log("elyspadDeploy.json up to date");
} else {
  writeFileSync(OUT, text);
  console.log(`wrote ${steps.length} steps, ${(text.length / 1024).toFixed(0)} KB`);
}
