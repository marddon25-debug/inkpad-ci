// The Uni stock staking pool's web wiring: the address the app lists is the one the /owner deploy creates, and the
// deploy engine uses the same inputs. The contract itself: contracts/test/UniStockStaking.t.sol (+ ArcFork).
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stakingAddress, GUARDIAN, LOCKS_DAYS, WEIGHTS_BPS } from "./staking-plan.mjs";

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const json = (p) => JSON.parse(readFileSync(path.join(web, p), "utf8"));
const src = (p) => readFileSync(path.join(web, p), "utf8");

test("staking-mainnet.json holds the CREATE2 address of the committed artifact", () => {
  const app = json("lib/generated/staking-mainnet.json");
  const want = stakingAddress(json("lib/generated/stakingArtifact.json"));
  assert.equal(app.address, want.address);
  assert.deepEqual(app.locksDays, LOCKS_DAYS);
  assert.deepEqual(app.weightsBps, WEIGHTS_BPS);
  assert.equal(app.chainId, 5042);
});

test("the deploy engine uses the same salt, tiers and guardian as the address check", () => {
  const eng = src("lib/stakingDeploy.ts");
  assert.match(eng, /"unipad\.mirrors\.v1:staking\.v1"/);
  assert.match(eng, /locksDays: \[30, 90, 365\], weightsBps: \[10_000, 15_000, 25_000\]/);
  assert.match(eng, /\[USDC_ARC, OWNER, GUARDIAN,/);
  assert.match(src("lib/mirrorsDeploy.ts"), new RegExp(`GUARDIAN: Address = "${GUARDIAN}"`));
});

test("the artifact is the current contract build (no owner path to principal in the ABI)", () => {
  const names = json("lib/generated/stakingArtifact.json").abi.filter((x) => x.type === "function").map((x) => x.name);
  for (const f of ["stake", "withdraw", "claim", "emergencyExit", "notifyReward", "rescue", "rescuable", "release", "pause", "unpause"]) assert.ok(names.includes(f), f);
  assert.ok(!names.some((n) => /upgrade|sweep|drain|withdrawAll/i.test(n)));
});

test("the Stake card only shows once the pool is live (or in a preview build)", () => {
  const c = src("lib/client/staking.ts");
  assert.match(c, /!STAKING\.pending \|\| process\.env\.NEXT_PUBLIC_STAKING_PREVIEW === "1"/);
  assert.match(src("components/mirrors/MirrorStake.tsx"), /if \(!live\) return null;/);
});
