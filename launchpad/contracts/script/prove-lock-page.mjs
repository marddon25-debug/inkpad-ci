#!/usr/bin/env node
/**
 * WHAT `/lock?token=0x…` SAYS ABOUT A LAUNCH, READ OFF A REAL FORK.
 *
 *   pkill -f "anvil --fork-url" ; ~/.foundry/bin/anvil --fork-url https://bsc-rpc.publicnode.com --port 8558 --silent &
 *   sleep 20
 *   MIN_CURVE_VIRTUAL_BASE=1350000000000000000 ~/.foundry/bin/forge script script/BscLockProof.s.sol --tc BscLockProof --rpc-url http://127.0.0.1:8558 \
 *       --broadcast --private-key 0xac09…ff80 --skip-simulation
 *   node script/prove-lock-page.mjs
 *
 * WHY IT IS NOT A SOLIDITY TEST. The claim under test is not about the chain, it is about
 * what a HUMAN IS TOLD - so the thing that has to run is the app's own reader, not a Solidity
 * re-statement of it. `web/lib/client/lockRead.ts` is compiled here by the app's own tsc and
 * called directly, with a viem client standing in for wagmi's. If that module never asks the
 * v2 locker, this script prints the sentence the creator's buyer would have read.
 *
 * ── WHY THIS FILE WAS AS MUCH OF THE DEFECT AS THE CODE WAS ────────────────────────────
 * Round 4 found `/lock` printing the BURNED PROOF CARD - "Burned, not locked / Sent to
 * 0x…dEaD / Can withdraw it: nobody" - over a curve that was still bonding and had never had
 * an LP position. This script reported 26/26 green on that code. It could not have done
 * anything else: its only un-graduated fixture was a LOCK launch, and `lpMode` is exactly
 * what selects the burn branch, so the broken path had no fixture that could reach it. A
 * proof harness that is green on broken code is a defect in the harness.
 *
 * So the cases below now cover BOTH values of `lpMode` against BOTH graduation states on BOTH
 * venues, plus the two things that make the bug worse than a wrong label:
 *   • THE FORGERY. A v2 pair is claimed at LAUNCH and `mint` on it is permissionless, so a
 *     stranger can put LP at 0x…dEaD in a bonding launch's pair. The old page read that
 *     balance and printed it as the launch's burned position - an attacker-chosen number on
 *     a page whose entire purpose is to be evidence. The trap is proven ARMED (the same read,
 *     with the guard's input flipped, really does print the stranger's figure) and then
 *     proven not to fire.
 *   • THE V3LP BURN CONTROL. A V3LP launch is `graduated: false` with a real pool for ever,
 *     exactly like a bonding curve, and it HAS burned its position. It is what stops the fix
 *     from being a regression, and it is why the guard has to read `mode` rather than infer.
 *
 * LOCAL ONLY. It refuses any RPC that is not a local anvil holding anvil's own default
 * account, and it only ever reads.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const CONTRACTS = resolve(here, "..");
const WEB = resolve(here, "../../web");
const RPC = process.env.FORK_RPC ?? "http://127.0.0.1:8558";
const ANVIL_0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const DEAD = "0x000000000000000000000000000000000000dEaD";

const problems = [];
const check = (ok, what) => {
  if (!ok) problems.push(what);
  console.log(`${ok ? "  ok  " : " FAIL "} ${what}`);
};
const die = (m) => {
  console.error(`FAIL: ${m}`);
  process.exit(1);
};

// ── 1. compile the app's module with the app's own compiler, and load it ──────────────
// Emitted INSIDE web/ so node resolves `viem` from the app's own node_modules, and as
// CommonJS so the relative `../generated/…` imports need no extension rewriting. Neither
// choice touches the source: what runs below is the file the browser gets.
const outDir = resolve(WEB, ".lockproof-build");
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
execFileSync(
  "npx",
  [
    "tsc", "lib/client/lockRead.ts",
    "--outDir", outDir,
    "--module", "commonjs", "--target", "es2020", "--moduleResolution", "node",
    "--esModuleInterop", "--skipLibCheck", "--strict",
  ],
  { cwd: WEB, stdio: "inherit" },
);
process.on("exit", () => rmSync(outDir, { recursive: true, force: true }));
const req = createRequire(import.meta.url);
const emitted = join(outDir, "client/lockRead.js");
if (!existsSync(emitted)) die(`tsc did not emit ${emitted}`);
const app = req(emitted);
if (typeof app.readLaunchLock !== "function") die("web/lib/client/lockRead.ts did not export readLaunchLock");
if (typeof app.fmtAmount !== "function") die("web/lib/client/lockRead.ts did not export fmtAmount");

// ── 2. the staged fork state ─────────────────────────────────────────────────────────
const fxPath = resolve(CONTRACTS, "deployments/bsc-fork-lockproof.json");
if (!existsSync(fxPath)) die(`${fxPath} is missing - run script/BscLockProof.s.sol first`);
const fx = JSON.parse(readFileSync(fxPath, "utf8"));
for (const k of ["burnYoungV2", "forgedV2", "forgedLpAtDead", "burnYoungV3", "burnV3Lp", "underLocker"]) {
  if (!fx[k]) die(`${fxPath} predates the round-4 fixtures (no "${k}") - re-run script/BscLockProof.s.sol`);
}
for (const k of ["platformLocker", "forgedLocker", "plLp", "plPosition", "burnV2OwnLp", "burnV2StrangerLp"]) {
  if (!fx[k]) die(`${fxPath} predates the round-5 fixtures (no "${k}") - re-run script/BscLockProof.s.sol`);
}

const { createPublicClient, http, decodeAbiParameters, parseAbiParameters, encodeFunctionData } = await import(
  `file://${join(WEB, "node_modules/viem/_esm/index.js")}`
);
const chain = { id: 56, name: "bsc-fork", nativeCurrency: { name: "BNB", symbol: "BNB", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const pub = createPublicClient({ chain, transport: http(RPC) });

const bal = await pub.getBalance({ address: ANVIL_0 });
if (bal < 1000n * 10n ** 18n) die(`${RPC} is not a local anvil fork (anvil #0 holds ${bal} wei) - refusing to run`);

// The reader the panel gets from wagmi, as viem. `chainId` is asserted rather than ignored:
// a module that read the right contract on the wrong network would otherwise pass here and
// fail in front of a user.
let reads = 0;
const read = async (a) => {
  if (a.chainId !== 56) die(`the app asked for chainId ${a.chainId}, not the chain it was handed`);
  reads += 1;
  return pub.readContract({ address: a.address, abi: a.abi, functionName: a.functionName, args: a.args ?? [] });
};

/** The chain config as a v2 deployment really carries it. */
const cfgFull = {
  chainId: 56,
  label: "BNB Chain (fork)",
  contracts: { locker: fx.v3Locker, curveGraduator: fx.graduator, curveV2Locker: fx.v2Locker },
};
/** The BNB-Chain-today shape: `DeployMainnet` writes the JSON before `DeployBSC` deploys the
 *  graduator, so the locker address is not in it and only the env-var graduator is. */
const cfgGradOnly = { chainId: 56, label: "BNB Chain (fork)", contracts: { locker: fx.v3Locker, curveGraduator: fx.graduator } };
/** And the mirror: a deploy that recorded the locker but not the graduator. */
const cfgLockerOnly = { chainId: 56, label: "BNB Chain (fork)", contracts: { locker: fx.v3Locker, curveV2Locker: fx.v2Locker } };
/** Points the same reader at the locker whose books no longer balance. */
const cfgUnder = { chainId: 56, label: "BNB Chain (fork)", contracts: { locker: fx.v3Locker, curveV2Locker: fx.underLocker } };
/** THE STANDALONE LOCKER, RECOGNISED: `lpLocker` is what this platform's deployment record
 *  says, and it is the entire allow-list behind the unverified stamp. */
const cfgPublic = {
  chainId: 56, label: "BNB Chain (fork)",
  contracts: { locker: fx.v3Locker, curveGraduator: fx.graduator, curveV2Locker: fx.v2Locker, lpLocker: fx.platformLocker },
};
/** The same chain with NO standalone locker recorded, which is every chain today. Any `?id=`
 *  here necessarily resolves against whatever the link said. */
const cfgNoPublic = {
  chainId: 56, label: "BNB Chain (fork)",
  contracts: { locker: fx.v3Locker, curveGraduator: fx.graduator, curveV2Locker: fx.v2Locker },
};

const showPublic = async (title, cfg, locker, id) => {
  console.log(`\n──────── ${title}`);
  console.log(`  /lock?id=${id}${cfg.contracts.lpLocker ? "" : `&locker=${locker}`}`);
  try {
    const v = await app.readPublicLock(read, cfg, locker, id);
    console.log("  CARD:");
    console.log(
      `    banner      : ${v.unverified ? "Unverified locker: not a contract this platform deployed" : v.custodial ? "Custodial lock" : v.extendable ? "(non-custodial, extendable)" : "Non-custodial lock"}`,
    );
    console.log(`    note        : ${v.custodyNote}`);
    console.log(`    pair        : ${v.pair || "(LP position)"}`);
    console.log(`    held        : ${v.held}`);
    console.log(`    amount      : ${v.amount || "(unread)"} ${v.amountUnit}`);
    console.log(`    unlock      : ${v.unlockTime ? new Date(v.unlockTime * 1000).toISOString().slice(0, 10) : "never"}`);
    console.log(`    to          : ${v.beneficiary || "(unknown)"}`);
    console.log(`    can withdraw: ${v.unverified ? "not established" : v.custodial && v.custodian ? v.custodian : "only the beneficiary"}`);
    console.log(`    locker      : ${v.locker}`);
    console.log(`    share link  : /lock?${v.ref}&chain=bsc`);
    if (v.warning) console.log(`    WARNING     : ${v.warning}`);
    return { v, err: "" };
  } catch (e) {
    const msg = e?.shortMessage || e?.message || String(e);
    console.log("  ERROR PAGE - 'Nothing to prove here':");
    console.log(`    ${msg}`);
    return { v: null, err: msg };
  }
};

const show = async (title, cfg, meta) => {
  console.log(`\n──────── ${title}`);
  console.log(`  /lock?token=${meta.token}`);
  console.log(`    (mode=${meta.mode || "-"} lpMode=${meta.lpMode || "-"} gradV2=${meta.gradV2} graduated=${meta.graduated})`);
  try {
    const v = await app.readLaunchLock(read, cfg, meta);
    console.log("  CARD:");
    console.log(`    banner   : ${v.kind === "burned" ? "Burned, not locked" : v.custodial ? "Custodial lock" : v.extendable ? "(non-custodial, extendable)" : "Non-custodial lock"}`);
    console.log(`    note     : ${v.custodyNote}`);
    console.log(`    pair     : ${v.pair || "(LP position)"}`);
    console.log(`    held     : ${v.held}`);
    console.log(`    amount   : ${v.amount || (v.kind === "burned" ? "(whole position)" : "(unread)")} ${v.amountUnit}`);
    console.log(`    unlock   : ${v.unlockTime ? new Date(v.unlockTime * 1000).toISOString().slice(0, 10) : "never"}`);
    console.log(`    to       : ${v.beneficiary}`);
    console.log(`    locker   : ${v.locker || "(none)"}`);
    console.log(`    custodian: ${v.custodian || "(none)"}`);
    if (v.warning) console.log(`    WARNING  : ${v.warning}`);
    return { v, err: "" };
  } catch (e) {
    const msg = e?.shortMessage || e?.message || String(e);
    console.log("  ERROR PAGE - 'Nothing to prove here':");
    console.log(`    ${msg}`);
    return { v: null, err: msg };
  }
};

console.log(`fork ${RPC}   pad ${fx.launchpad}`);
console.log(`v3 locker ${fx.v3Locker}   v2 locker ${fx.v2Locker}   graduator ${fx.graduator}`);
console.log(`platform owner ${fx.platformOwner}   creator ${fx.creator}   stranger ${fx.stranger}`);

// ── 3. THE GRADUATED PAIR ────────────────────────────────────────────────────────────
const lockV2 = await show("A GRADUATED v2 CURVE, LOCKED - the case round 3 was blind to", cfgFull, {
  token: fx.lockV2, lpMode: "lock", poolHint: fx.lockV2Pair, symbol: "LOCKV2", mode: "CURVE", gradV2: true, graduated: true,
});
const burnV2 = await show("A GRADUATED v2 CURVE, BURNED", cfgFull, {
  token: fx.burnV2, lpMode: "burn", poolHint: fx.burnV2Pair, symbol: "BURNV2", mode: "CURVE", gradV2: true, graduated: true,
});

// ── 4. STILL BONDING: no LP exists, on either venue, in either mode ───────────────────
const youngV2 = await show("A v2 CURVE THAT HAS NOT GRADUATED, LOCKED - there is no LP yet", cfgFull, {
  token: fx.youngV2, lpMode: "lock", poolHint: fx.youngV2Pair, symbol: "YOUNG", mode: "CURVE", gradV2: true, graduated: false,
});
const burnYoungV2 = await show("A v2 CURVE THAT HAS NOT GRADUATED, BURNED - THE ROUND-4 SHAPE", cfgFull, {
  token: fx.burnYoungV2, lpMode: "burn", poolHint: fx.burnYoungV2Pair, symbol: "BYOUNG", mode: "CURVE", gradV2: true, graduated: false,
});
const burnYoungV3 = await show("A v3 CURVE THAT HAS NOT GRADUATED, BURNED - same shape, other venue", cfgFull, {
  token: fx.burnYoungV3, lpMode: "burn", poolHint: fx.burnYoungV3Pool, symbol: "BYV3", mode: "CURVE", gradV2: false, graduated: false,
});

// ── 5. THE FORGERY ───────────────────────────────────────────────────────────────────
// A stranger's LP really is sitting at 0x…dEaD in this bonding launch's claimed pair. Read
// it here, off the chain, with the app's own formatter: this is the exact string the card
// used to print in "Amount locked", and none of it is the launch's.
const forgedRaw = await pub.readContract({
  address: fx.forgedV2Pair,
  abi: app.erc20Abi,
  functionName: "balanceOf",
  args: [DEAD],
});
const forgedPretty = app.fmtAmount(forgedRaw, 18);
console.log(`\nthe stranger (${fx.stranger}) minted LP into ${fx.forgedV2Pair} and sent it to 0x…dEaD:`);
console.log(`  ${forgedRaw} wei  ->  the card would render "${forgedPretty} LP"`);

const forged = await show("THE FORGED BONDING CURVE - a stranger's LP sits at 0x…dEaD in its pair", cfgFull, {
  token: fx.forgedV2, lpMode: "burn", poolHint: fx.forgedV2Pair, symbol: "FORGED", mode: "CURVE", gradV2: true, graduated: false,
});
// THE TRAP, PROVEN ARMED. Same token, same pair, same stranger's LP - with the ONE input the
// guard reads flipped. A fixture that cannot demonstrate the bad outcome is not evidence that
// the guard prevents it, and this is what a green run on the broken code looked like. The
// `graduated: true` below is a deliberate lie about this launch and is not a claim about it.
const armed = await show("PROOF THE TRAP IS ARMED - the same forged pair, read as if it HAD graduated", cfgFull, {
  token: fx.forgedV2, lpMode: "burn", poolHint: fx.forgedV2Pair, symbol: "FORGED", mode: "CURVE", gradV2: true, graduated: true,
});

// ── 6. THE CONTROLS ──────────────────────────────────────────────────────────────────
const lockV3 = await show("CONTROL: a V3LP launch, LOCKED, in the pad's own TimelockLocker", cfgFull, {
  token: fx.lockV3, lpMode: "lock", poolHint: fx.lockV3Pool, symbol: "LOCKV3", mode: "V3LP", gradV2: false, graduated: false,
});
// The control the pre-LP guard would break if it inferred instead of reading `mode`: this
// launch is `graduated: false` with a real pool, exactly like every fixture in section 4, and
// it has genuinely burned its position.
const burnV3Lp = await show("CONTROL: a V3LP launch, BURNED - not graduated, real pool, LP really gone", cfgFull, {
  token: fx.burnV3Lp, lpMode: "burn", poolHint: fx.burnV3LpPool, symbol: "BV3LP", mode: "V3LP", gradV2: false, graduated: false,
});

const gradOnly = await show("the same v2 lock, with ONLY the graduator configured", cfgGradOnly, {
  token: fx.lockV2, lpMode: "lock", poolHint: fx.lockV2Pair, symbol: "LOCKV2", mode: "CURVE", gradV2: true, graduated: true,
});
const lockerOnly = await show("the same v2 lock, with ONLY curveV2Locker configured", cfgLockerOnly, {
  token: fx.lockV2, lpMode: "lock", poolHint: fx.lockV2Pair, symbol: "LOCKV2", mode: "CURVE", gradV2: true, graduated: true,
});
// The feed said nothing. `/lock` fetches the launch's metadata from an API, and a failed call
// leaves every one of these fields at its zero value - which is the state in which the page
// most needs to still be able to name who holds the money.
const noMeta = await show("the same v2 lock, with the metadata API dead (empty meta)", cfgFull, {
  token: fx.lockV2, lpMode: "", poolHint: "", symbol: "", mode: "", gradV2: false, graduated: false,
});
// The same dead feed against the V3LP BURN control, which is the one case `mode` cannot be
// inferred for. Pinned rather than argued: with nothing to go on the page refuses to state a
// disposition, which is the safe direction and the behaviour that shipped.
const noMetaBurn = await show("the V3LP BURN control, with the metadata API dead (empty meta)", cfgFull, {
  token: fx.burnV3Lp, lpMode: "", poolHint: "", symbol: "", mode: "", gradV2: false, graduated: false,
});

// ── 7. AN UNBACKED LOCK ──────────────────────────────────────────────────────────────
// The `!secured` alarm had never once been observed firing: a mutant that deleted it survived
// the shipped proof, because no fixture could produce a lock the locker did not cover. This
// one does - see `SeizableLp` in BscLockProof.s.sol for what is real and what is staged.
const under = await show("A LOCK THE LOCKER NO LONGER COVERS - the alarm nobody had seen fire", cfgUnder, {
  token: fx.lockV2, lpMode: "lock", poolHint: fx.lockV2Pair, symbol: "LOCKV2", mode: "CURVE", gradV2: true, graduated: true,
});

// ── 9. THE STANDALONE LOCKER, WHICH THIS PAGE HAD NEVER READ CORRECTLY ────────────────
// `PUBLIC_LOCKER_ABI` described a five-field `lockInfo(uint256)` plus a contract-level
// `custodial()`, and `contracts/src/PlatformLocker.sol` has neither. Decode the REAL return
// data with the OLD shape, off the real contract, to show what the card was printing.
const PL_REAL = parseAbiParameters(
  "(bool,bool,bool,bool,uint8,address,address,uint256,uint256,uint64,address,uint64,uint64)",
);
const PL_OLD = parseAbiParameters("address lp, address beneficiary, uint256 amount, uint64 unlockTime, bool withdrawn");
// Encoded with the app's OWN abi, so the call under test is the call the page makes.
const rawInfo = await pub.call({
  to: fx.platformLocker,
  data: encodeFunctionData({ abi: app.PUBLIC_LOCKER_ABI, functionName: "lockInfo", args: [1n] }),
});
const realTuple = decodeAbiParameters(PL_REAL, rawInfo.data)[0];
const oldRead = decodeAbiParameters(PL_OLD, rawInfo.data);
console.log("\n──────── THE ABI THE PAGE USED TO SPEAK, against the real PlatformLocker");
console.log(`  lock #1 really is: asset ${realTuple[5]}  amount ${realTuple[7]}  unlock ${new Date(Number(realTuple[9]) * 1000).toISOString().slice(0, 10)}  custodial ${realTuple[1]}  secured ${realTuple[2]}`);
console.log("  the old five-field lockInfo decoded that same return data as:");
console.log(`    lp ${oldRead[0]}   beneficiary ${oldRead[1]}   amount ${oldRead[2]}   unlockTime ${oldRead[3]}   withdrawn ${oldRead[4]}`);
console.log(`    -> the card printed "Unlock date: never" (in green) over a lock maturing ${new Date(Number(realTuple[9]) * 1000).toISOString().slice(0, 10)}`);

const pubOk = await showPublic("THE REAL LOCKER, NON-CUSTODIAL - lock #1, recognised", cfgPublic, fx.platformLocker, "1");
const pubCust = await showPublic("THE REAL LOCKER, CUSTODIAL, WITH A RETRIEVAL ANNOUNCED - lock #2", cfgPublic, fx.platformLocker, "2");
const pubNft = await showPublic("THE REAL LOCKER, AN ERC-721 POSITION - lock #3", cfgPublic, fx.platformLocker, "3");
const pubUnder = await showPublic("THE REAL LOCKER, A LOCK IT NO LONGER BACKS - lock #4", cfgPublic, fx.platformLocker, "4");
const pubGone = await showPublic("a lock id that does not exist", cfgPublic, fx.platformLocker, "99");

// ── 10. R5-3: THE FORGED PROOF CARD ──────────────────────────────────────────────────
// `?locker=` names the contract, and no chain records an `lpLocker`, so this is what EVERY
// `?id=` link on BNB Chain resolves against today. The contract is forty lines and answers
// every question a locker answers.
const forgedCard = await showPublic(
  "R5-3: A FORGED PROOF CARD - ?locker= points at a contract a stranger wrote",
  cfgNoPublic, fx.forgedLocker, "7",
);
// The control that isolates the predicate: the SAME real, honest PlatformLocker, read on a
// chain whose config does not record it. Nothing about the contract changed, only whether this
// platform says it deployed it - which is the only thing that can separate the two.
const realButUnlisted = await showPublic(
  "the SAME real locker, on a chain whose config does not record it",
  cfgNoPublic, fx.platformLocker, "1",
);
// And the mirror: the forged contract read on a chain that DOES record it as ours. If it came
// back verified, the allow-list would be doing its job.
const forgedIfListed = await showPublic(
  "PROOF THE STAMP IS THE CONFIG: the forged contract, listed as though we had deployed it",
  { chainId: 56, label: "BNB Chain (fork)", contracts: { locker: fx.v3Locker, lpLocker: fx.forgedLocker } },
  fx.forgedLocker, "7",
);

// ── 11. R5-4: A GRADUATED BURN'S HEADLINE FIGURE, INFLATED BY A STRANGER ─────────────
const ownLp = BigInt(fx.burnV2OwnLp);
const strangerLp = BigInt(fx.burnV2StrangerLp);
const deadNow = await pub.readContract({ address: fx.burnV2Pair, abi: app.erc20Abi, functionName: "balanceOf", args: [DEAD] });
console.log("\n──────── R5-4: what the burned card's headline number is made of");
console.log(`  this launch burned      : ${app.fmtAmount(ownLp, 18)} LP`);
console.log(`  a stranger then burned  : ${app.fmtAmount(strangerLp, 18)} LP`);
console.log(`  balanceOf(0x…dEaD) now  : ${app.fmtAmount(deadNow, 18)} LP   (${((Number(deadNow) / Number(ownLp)) * 100).toFixed(1)}% of what this launch burned)`);
const burnInflated = await show("R5-4: THE BURNED CARD, after a stranger burned LP into the same pair", cfgFull, {
  token: fx.burnV2, lpMode: "burn", poolHint: fx.burnV2Pair, symbol: "BURNV2", mode: "CURVE", gradV2: true, graduated: true,
});

// ── 12. WHAT HAS TO BE TRUE ──────────────────────────────────────────────────────────
console.log("\n──────── assertions");

check(!lockV2.err, "a graduated v2 LOCK resolves at all (no error page)");
if (lockV2.v) {
  const v = lockV2.v;
  check(v.locker.toLowerCase() === fx.v2Locker.toLowerCase(), "it names the V2LpLocker, not the v3 TimelockLocker");
  check(v.beneficiary.toLowerCase() === fx.creator.toLowerCase(), "it is released to the creator");
  check(v.unlockTime > Math.floor(Date.now() / 1000), "the unlock date is in the future");
  check(/LP/.test(v.amountUnit) && !/liquidity units/.test(v.amountUnit), "the amount is LP TOKENS, not v3 liquidity units");
  check(!/v3/i.test(v.held), `"held" does not claim a v3 position (it says "${v.held}")`);
  check(v.amount !== "", "the LP amount is actually reported");
  check(v.custodian.toLowerCase() === fx.platformOwner.toLowerCase(), "it names the locker's owner");
  check(v.custodial === false, "it does NOT claim the platform can take this LP (V2LpLocker.unlock pays the beneficiary)");
  check(v.extendable === true, "it DOES say the date can be pushed out (V2LpLocker.extend is onlyOwner)");
  check(!v.warning, "the locker's own custody check passes");
}

check(!burnV2.err, "a graduated v2 BURN resolves");
if (burnV2.v) {
  check(burnV2.v.kind === "burned", "it renders as burned, not as a missing lock");
  check(!/v3/i.test(burnV2.v.held), `burned v2 "held" does not claim a v3 position (it says "${burnV2.v.held}")`);
  check(burnV2.v.pair !== "", "the burned card still labels the pair from the pool hint");
}

// ── the pre-LP guard, on every branch that reaches it ────────────────────────────────
const bonding = [
  ["a v2 LOCK curve", youngV2],
  ["a v2 BURN curve", burnYoungV2],
  ["a v3 BURN curve", burnYoungV3],
  ["the forged v2 BURN curve", forged],
];
for (const [what, c] of bonding) {
  check(!!c.err, `${what} that has not graduated renders NO card`);
  check(!!c.err && /still on its bonding curve/.test(c.err), `${what} is told plainly that its LP does not exist yet`);
  check(
    !!c.err && !/not held by the launchpad's locker/.test(c.err),
    `${what} is not accused of hiding its liquidity`,
  );
}
// The specific sentence the round-4 finding was about, denied in both directions.
check(
  !!burnYoungV2.err && /nothing is locked and nothing is burned/.test(burnYoungV2.err),
  "a bonding BURN curve is told NEITHER 'locked' NOR 'burned' - it used to get the burned proof card",
);
check(
  !!burnYoungV2.err && !/Sent to/.test(burnYoungV2.err) && !/0x0*dead/i.test(burnYoungV2.err),
  "and 0x…dEaD is named nowhere on it",
);

// ── the forgery ──────────────────────────────────────────────────────────────────────
check(forgedRaw > 0n, "the fixture really did put a stranger's LP at 0x…dEaD in a bonding launch's pair");
check(
  !!armed.v && armed.v.kind === "burned" && armed.v.amount === forgedPretty,
  `THE TRAP IS ARMED: with the guard's input flipped, the card really does print the stranger's "${forgedPretty} LP" as this launch's burned position`,
);
check(!forged.v, "and with the real inputs the page renders no card at all");
check(
  !!forged.err && !forged.err.includes(forgedPretty) && !forged.err.includes(String(forgedRaw)),
  "the stranger's figure appears nowhere in what the page says",
);
check(
  !!forged.err && /put there by somebody else/.test(forged.err),
  "and the page says outright that whatever the claimed pair holds today is not this launch's",
);

// ── the controls ─────────────────────────────────────────────────────────────────────
check(!lockV3.err, "THE V3LP LOCK CONTROL still resolves");
if (lockV3.v) {
  check(lockV3.v.held === "Uniswap v3 position", "the control still says 'Uniswap v3 position'");
  check(lockV3.v.amountUnit === "liquidity units", "the control still counts liquidity units");
  check(lockV3.v.custodial === true, "the control is still custodial");
  check(lockV3.v.locker.toLowerCase() === fx.v3Locker.toLowerCase(), "the control still names the v3 locker");
}

check(!burnV3Lp.err, "THE V3LP BURN CONTROL still resolves - it is not graduated and it HAS burned its LP");
if (burnV3Lp.v) {
  check(burnV3Lp.v.kind === "burned", "the V3LP burn control still renders the burned card");
  check(burnV3Lp.v.held === "Uniswap v3 position", "it still says 'Uniswap v3 position'");
  check(burnV3Lp.v.amount === "", "it still shows 'whole position' rather than a countable balance");
  check(burnV3Lp.v.beneficiary.toLowerCase() === DEAD.toLowerCase(), "it still says the position went to 0x…dEaD");
  check(burnV3Lp.v.locker === "", "and it still names no locker");
}

check(!gradOnly.err, "the graduator alone is enough to find the locker");
check(!lockerOnly.err, "curveV2Locker alone is enough to find the locker");
check(!noMeta.err, "the lock is still found with no metadata at all");
check(
  !!noMeta.v && noMeta.v.locker.toLowerCase() === fx.v2Locker.toLowerCase() && noMeta.v.custodial === false,
  "and the custody answer with no metadata is the same one",
);
// `mode` cannot be inferred, so with a dead feed the page states nothing rather than guessing.
check(!noMetaBurn.v, "with a dead feed the V3LP BURN control states no disposition instead of guessing one");

// ── the unbacked lock ────────────────────────────────────────────────────────────────
check(!under.err, "a lock in an under-collateralised locker still resolves");
if (under.v) {
  check(under.v.locker.toLowerCase() === fx.underLocker.toLowerCase(), "it names the locker that answered");
  check(!!under.v.warning, "THE ALARM FIRES: the page says the locker no longer holds what it recorded");
  check(/not backed/.test(under.v.warning), "and it says so in words, not as a missing tick");
  check(under.v.withdrawn === false, "the lock is still live, so the alarm is not just 'already withdrawn'");
  check(under.v.amount !== "", "the promised amount is still shown, under the alarm");
  // The share sentence, which no fixture had ever driven past 100%. A lock recording more LP
  // than the pair has issued is not a lock with a large share of it, and the reassuring half
  // of that sentence is false about exactly the lock that most needs the truth.
  check(
    !/the rest was minted by other people/.test(under.v.custodyNote),
    "and it does not reassure the reader that 'the rest was minted by other people' when the lock records more LP than exists",
  );
  check(
    /more than the pair has ever issued/.test(under.v.custodyNote),
    "it says instead that the lock records more LP than the pair has ever issued",
  );
}
// The same sentence's other branch, on the healthy lock: the share note is not simply gone.
if (lockV2.v) {
  check(
    /% of the pair's LP; the rest was minted by other people/.test(lockV2.v.custodyNote),
    "a BACKED lock still gets the ordinary share sentence",
  );
}

// ── the standalone locker, read as the contract really is ────────────────────────────
check(oldRead[3] === 0n && Number(realTuple[9]) > 0, "THE OLD ABI IS PROVEN WRONG: the five-field lockInfo read a real 200-day lock as unlockTime 0, which the card printed as 'never'");
check(oldRead[2] === 1n && realTuple[7] !== 1n, `and it read the amount as ${oldRead[2]} wei when the lock holds ${realTuple[7]}`);

check(!pubOk.err, "a real PlatformLocker lock resolves at all");
if (pubOk.v) {
  const v = pubOk.v;
  check(v.unverified === false, "a locker this platform's config records is NOT stamped unverified");
  check(v.unlockTime > Math.floor(Date.now() / 1000), "the unlock date is the real one, in the future, not 'never'");
  check(v.amount === app.fmtAmount(BigInt(fx.plLocked), 18), `the amount is the ${v.amount} LP really locked, not one wei`);
  check(v.beneficiary.toLowerCase() === fx.creator.toLowerCase(), "the depositor is named");
  check(v.custodial === false, "a NON-custodial lock reads as non-custodial");
  check(v.extendable === false, "and nobody else can push its date out (PlatformLocker.extend is the depositor's alone)");
  check(!v.warning, "a healthy lock raises no alarm");
  check(/cannot be changed by anyone afterwards/.test(v.custodyNote), "the card says the choice is immutable, which is the whole value of it");
}

check(!!pubCust.v && pubCust.v.custodial === true, "a CUSTODIAL lock in the same locker reads as custodial");
if (pubCust.v) {
  // The state the old shape could not represent at all.
  check(!!pubCust.v.warning, "AN ANNOUNCED PLATFORM RETRIEVAL RAISES AN ALARM - the old card could not see this state");
  check(/announced a retrieval/.test(pubCust.v.warning), "and it says so in words");
  check(pubCust.v.warning.includes(fx.platformOwner2.slice(0, 6)), "naming the address that would be paid");
  check(pubCust.v.custodian.toLowerCase() === fx.platformOwner2.toLowerCase(), "and the card names the locker's owner under 'can withdraw it'");
}

check(!!pubNft.v && pubNft.v.held === "Uniswap v3 position", "an ERC-721 lock is not described as LP tokens");
check(!!pubNft.v && pubNft.v.amountUnit.includes(fx.plTokenId), "it is identified by its position id rather than by an amount");
check(!!pubUnder.v && /not backed/.test(pubUnder.v.warning), "a lock the locker no longer covers raises the not-backed alarm on the public path too");
check(!!pubGone.err && /does not exist/.test(pubGone.err), "an id with no lock behind it says so instead of rendering a zeroed card");

// ── R5-3 ─────────────────────────────────────────────────────────────────────────────
check(!!forgedCard.v, "THE FORGED CARD STILL RENDERS - the lookup is not removed, it is qualified");
if (forgedCard.v) {
  const v = forgedCard.v;
  check(v.unverified === true, "R5-3: a locker this platform did not deploy is STAMPED UNVERIFIED");
  check(v.custodial === true, "its own 'custodial: false' does not earn it the safe answer - unverified fails closed");
  check(!/^Not custodial/.test(v.custodyNote), "the card no longer opens with 'Not custodial. This locker can only ever pay the beneficiary'");
  check(/not the standalone locker this platform deployed/.test(v.custodyNote), "it says outright that this is not our contract");
  check(/the link you followed is what chose it/.test(v.custodyNote), "and that the link chose the address, which is the part a reader cannot see");
  check(/can be written to return anything/.test(v.custodyNote), "and that every value on the card is that contract's own claim");
  check(v.pair !== "", `the forgery's convincing details still show (pair "${v.pair}"), because hiding them would not help the reader check it`);
  check(v.ref.includes(`locker=${fx.forgedLocker}`), "the share link carries the unverified locker, so the copy travels with the card");
}
check(!!realButUnlisted.v && realButUnlisted.v.unverified === true, "the SAME honest contract is unverified when the config does not record it - the stamp is about provenance, not behaviour");
check(!!forgedIfListed.v && forgedIfListed.v.unverified === false, "PROOF THE STAMP IS THE ALLOW-LIST: listed as ours, the forged contract comes back verified");
check(
  typeof app.isKnownLocker === "function" && app.isKnownLocker(cfgPublic, fx.platformLocker.toLowerCase()) && !app.isKnownLocker(cfgNoPublic, fx.platformLocker),
  "isKnownLocker compares checksums rather than raw strings, and answers false when nothing is configured",
);

// ── R5-4 ─────────────────────────────────────────────────────────────────────────────
check(strangerLp > 0n, "the fixture really did let a stranger burn LP into a GRADUATED launch's pair");
check(deadNow === ownLp + strangerLp, "and the card's headline figure is the sum of both burns, not this launch's");
check(deadNow > ownLp, `the printed figure (${app.fmtAmount(deadNow, 18)}) really does exceed this launch's own burn (${app.fmtAmount(ownLp, 18)})`);
if (burnInflated.v) {
  const v = burnInflated.v;
  check(v.amount === app.fmtAmount(deadNow, 18), "the card prints the dead-address balance, as it always did");
  check(/floor on what this launch burned/.test(v.custodyNote), "R5-4: but it now says that figure is a FLOOR rather than a measurement");
  check(/a stranger doing so raises the number/.test(v.custodyNote), "and names the mechanism, so the reader knows it is not our number alone");
  check(/% of the pair's whole LP supply/.test(v.custodyNote), "and gives the share of the pair, which is the question the figure was standing in for");
  check(v.kind === "burned" && v.beneficiary.toLowerCase() === DEAD.toLowerCase(), "the safety conclusion is unchanged: still burned, still to 0x…dEaD");
}
// The v3 burn control has no countable balance, so it must NOT grow a sentence about one.
if (burnV3Lp.v) {
  check(!/floor on what this launch burned/.test(burnV3Lp.v.custodyNote), "a v3 burn, which has no countable balance, gets no floor sentence");
}

// ── 13. AND WHAT A READER IS ACTUALLY SHOWN ──────────────────────────────────────────
// Everything above asserts the VIEW MODEL. A `LockView` carrying `unverified: true` is not yet
// a reader being told anything: the banner, the chip and the "can withdraw it" cell are three
// separate branches in `components/LockPanel.tsx`, and round 4's defect was a correct value
// rendered by the wrong one. So the real component is rendered here, with the exact view
// models read off the fork above, and the assertions are on the markup.
console.log("\n──────── the rendered card");
const { renderCard } = await (async () => {
  // Rooted at the app's package.json, so sucrase, react and the component all resolve out of
  // the app's own node_modules rather than this script's directory. Same reason section 1
  // emits into web/.
  const reqWeb = createRequire(join(WEB, "package.json"));
  const { transform } = reqWeb("sucrase");
  reqWeb("pirates").addHook(
    (code, filePath) =>
      transform(code, { transforms: ["typescript", "jsx", "imports"], jsxRuntime: "automatic", filePath }).code,
    { exts: [".ts", ".tsx"], ignoreNodeModules: true },
  );
  // Next resolves "@/…" from tsconfig and plain node does not. Teach the loader that one rule
  // rather than editing app source to suit this script.
  const Module = reqWeb("node:module");
  const tsconfig = reqWeb(join(WEB, "tsconfig.json"));
  const aliasRoot = resolve(WEB, (tsconfig.compilerOptions?.paths?.["@/*"]?.[0] ?? "./*").replace(/\/\*$/, ""));

  // THE WALLET LAYER, STUBBED, AND THE LINE UNDER IT IS WHERE THE PROOF WOULD STOP BEING ONE.
  // `wagmi` is ESM-only and builds a browser transport at import time, so the module cannot be
  // required at all here - but the card under test takes a finished `LockView` and renders it,
  // and reaches none of this. What is NOT stubbed is everything that decides what the reader
  // sees: the component, its branches, its copy, its classes, and the `LockView` itself, which
  // was read off the fork above rather than written here.
  const stubs = {
    wagmi: "module.exports = { useAccount: () => ({ address: undefined, isConnected: false }) };",
    "wagmi/actions":
      "module.exports = new Proxy({}, { get: () => () => { throw new Error('the rendered-card proof does not touch the wallet'); } });",
    "@/lib/wagmi": "module.exports = { wagmiConfig: {} };",
  };
  const stubbed = {};
  for (const [name, body] of Object.entries(stubs)) {
    const f = join(outDir, `${name.replace(/[^a-z0-9]/gi, "_")}.stub.js`);
    writeFileSync(f, `${body}\n`);
    stubbed[name] = f;
  }
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    if (stubbed[request]) return stubbed[request];
    return resolveFilename.call(this, request.startsWith("@/") ? join(aliasRoot, request.slice(2)) : request, ...rest);
  };
  const React = reqWeb("react");
  const { renderToStaticMarkup } = reqWeb("react-dom/server");
  const { ProofCard } = reqWeb(join(WEB, "components/LockPanel.tsx"));
  const cfgUi = { label: "BNB Chain (fork)", explorer: "https://bscscan.com" };
  return {
    renderCard: (v) => renderToStaticMarkup(React.createElement(ProofCard, { v, cfg: cfgUi, chainKey: "bsc" })),
  };
})();

const text = (html) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();

const forgedHtml = renderCard(forgedCard.v);
const forgedText = text(forgedHtml);
const goodHtml = renderCard(pubOk.v);
const goodText = text(goodHtml);
console.log(`  forged card, as words: ${forgedText.slice(0, 260)}…`);

check(/Unverified locker/.test(forgedText), "THE RENDERED forged card leads with 'Unverified locker'");
check(!/Non-custodial lock/.test(forgedText), "and the words 'Non-custodial lock' appear nowhere on it");
check(/not established/.test(forgedText), "'Can withdraw it' renders 'not established', not 'only the beneficiary'");
check(!/only the beneficiary/.test(forgedText), "and 'only the beneficiary' appears nowhere on it");
check(/unverified locker/.test(forgedText), "the chip next to the pair name says so too, for whoever screenshots that line");
check(/text-danger/.test(forgedHtml) && /border-danger/.test(forgedHtml), "it is rendered in the danger tone, not the green one");
check(!/border-up/.test(forgedHtml), "and the green banner class is not on it anywhere");
check(/its own claim about itself, not ours about it/.test(forgedText), "the owner line is marked as the contract's claim rather than stated as fact");
check(/Copy link/.test(forgedText) && !/Copy proof link/.test(forgedText), "the button offers to copy a LINK, not a 'proof link'");
check(/Read from the chain is not the same as true/.test(forgedText), "and the footnote no longer says the values are ours to vouch for");

check(/Non-custodial lock/.test(goodText), "THE RENDERED verified card still leads with 'Non-custodial lock'");
check(!/Unverified/.test(goodText), "and carries no unverified stamp");
check(/only the beneficiary/.test(goodText), "its 'Can withdraw it' still reads 'only the beneficiary'");
check(/border-up/.test(goodHtml), "it is still rendered in the green tone");
check(/Copy proof link/.test(goodText), "and it still offers a proof link");
check(/2027/.test(goodText), "the real unlock year is on the card, where 'never' used to be");

// The custodial lock with a retrieval announced: the alarm has to be ABOVE the numbers, or it
// is a footnote under a set of figures it invalidates.
const custHtml = renderCard(pubCust.v);
check(/announced a retrieval/.test(text(custHtml)), "THE RENDERED custodial card shows the announced retrieval");
check(
  custHtml.indexOf("announced a retrieval") < custHtml.indexOf("Amount locked"),
  "and shows it ABOVE the amount, because every figure under it is a promise rather than a holding",
);

// R5-4 on the rendered card.
const burnHtml = text(renderCard(burnInflated.v));
check(/floor on what this launch burned/.test(burnHtml), "THE RENDERED burned card carries the floor sentence");
check(/42,393.924686/.test(burnHtml), "next to the figure it qualifies");

console.log(`\n${reads} chain reads`);
if (problems.length) {
  console.error(`\n${problems.length} FAILED:`);
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}
console.log("\nall assertions hold");
