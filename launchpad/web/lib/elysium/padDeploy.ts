// The Elysium pad stack, deployed from the owner's own wallet (/owner/elyspad). The transactions are the fork
// rehearsal's, in order (lib/generated/elyspadDeploy.json, scripts/gen-elyspad-deploy.mjs): every address a step
// created is a placeholder filled from this wallet's own receipts, and the fee hook's CREATE2 salt is mined again for
// this venue. Pure (viem only) so scripts/*.test.mjs can check it against the rehearsal byte for byte.
import { concat, getContractAddress, keccak256, pad, toHex, type Address, type Hex } from "viem";

export type PlanStep = {
  id: number;
  label: string;
  kind: "create" | "create2" | "create2hook" | "call";
  /** create2 / create2hook: the CREATE2 deployer; call: an address, "@An" (step n's contract) or "@LOCKER" */
  to?: string;
  /** hex, with <<An>> / <<LOCKER>> / <<FEE>> placeholders (40 hex chars each once filled) */
  data: string;
  /** create2: the address the rehearsal got (deployer-independent) */
  expect?: string;
  /** create: the contract and its runtime size (how an earlier run's contract is found again on chain) */
  contract?: string;
  runtimeSize?: number;
};
export type Plan = {
  chainId: number; feeRecipient: string; whype: string; poolManager: string; create2: string; hookFlags: string;
  minCurveVirtualBase: string; steps: PlanStep[];
};
/** What the page knows: each created address by step id, the pad's locker, and the fee recipient. */
export type Known = { a: Record<number, string>; locker?: string; fee: string };

const strip = (a: string) => a.toLowerCase().replace(/^0x/, "");

/** The placeholders a template still needs (unknown ones throw in `fill`). */
export function needs(t: string): string[] {
  return [...new Set([...t.matchAll(/<<(A\d+|LOCKER|FEE)>>/g)].map((m) => m[1]))];
}

/** A template with every placeholder replaced; throws naming the first one not known yet. */
export function fill(t: string, k: Known): Hex {
  const out = t.replace(/<<(A(\d+)|LOCKER|FEE)>>/g, (_m, key: string, n?: string) => {
    const v = key === "FEE" ? k.fee : key === "LOCKER" ? k.locker : k.a[Number(n)];
    if (!v || !/^(0x)?[0-9a-fA-F]{40}$/.test(v)) throw new Error(`${key} is not known yet: run its step first`);
    return strip(v);
  });
  if (!/^0x[0-9a-f]*$/.test(out)) throw new Error("bad template");
  return out as Hex;
}

/** A call step's target. */
export function target(s: PlanStep, k: Known): Address {
  const t = s.to ?? "";
  if (t === "@LOCKER") { if (!k.locker) throw new Error("the pad's locker is not known yet"); return k.locker as Address; }
  const m = /^@A(\d+)$/.exec(t);
  if (m) { const v = k.a[Number(m[1])]; if (!v) throw new Error(`step ${m[1]} has not run yet`); return v as Address; }
  return t as Address;
}

/** The CREATE2 address for (deployer, salt, initcode). */
export function create2Address(deployer: Address, salt: Hex, initcode: Hex): Address {
  return getContractAddress({ opcode: "CREATE2", from: deployer, salt, bytecodeHash: keccak256(initcode) });
}

/** A salt whose CREATE2 address carries exactly `flags` in its low 14 bits (Uniswap v4 hook permissions). Expected
 *  ~16k tries for 14 bits; `start` lets a caller resume or split the search. */
export function mineHookSalt(deployer: Address, initcode: Hex, flags: number, start = 0, limit = 2_000_000): { salt: Hex; address: Address } {
  const h = keccak256(initcode);
  const pre = concat(["0xff", deployer]);
  for (let i = start; i < start + limit; i++) {
    const salt = pad(toHex(i), { size: 32 });
    const a = keccak256(concat([pre, salt, h]));
    // low 14 bits of the address = low 14 bits of the hash
    if ((parseInt(a.slice(-4), 16) & 0x3fff) === flags) return { salt, address: getContractAddress({ opcode: "CREATE2", from: deployer, salt, bytecodeHash: h }) };
  }
  throw new Error("no hook salt found in range");
}

/** The deploy record rewire-elysium.py reads (contracts/ops/pad-v3.2-elysium-2026-11-03/rewire-elysium.py). */
export function manifest(k: Known, x: { platformSupply: string; fromBlock: number; minCurveVirtualBase: string }): string {
  const U = "ELYSIUM_MAINNET";
  const a = (n: number) => k.a[n] ?? "";
  return [
    `PAD_${U}_launchpad=${a(3)}`, `PAD_${U}_router=${a(4)}`, `PAD_${U}_presaleVault=${a(5)}`, `PAD_${U}_communityPoolImpl=${a(6)}`,
    `PAD_${U}_locker=${k.locker ?? ""}`, `PAD_${U}_padFeeRouter=${a(9)}`, `PAD_${U}_platformSupply=${x.platformSupply}`,
    `PAD_${U}_fromBlock=${x.fromBlock}`, `PAD_${U}_minCurveVirtualBase=${x.minCurveVirtualBase}`,
    `V4VENUE_${U}=${a(10)}`, `V4HOOK_${U}=${a(12)}`, `BUNDLER_${U}=${a(17)}`,
    `QUOTER_${U}=${a(18)}`, `SWAPROUTER_${U}=${a(19)}`, `CAPPED_${U}=${a(20)}`,
  ].join("\n") + "\n";
}

/** Progress, per deploying wallet (the page keeps it in localStorage; the chain is the truth, see `runSteps`). */
export type DeployState = {
  a: Record<number, string>;
  hook?: { salt: Hex; address: string };
  fromBlock?: number;
  /** a transaction sent but not yet seen mined: recovered on the next run (a reload mid-step loses nothing) */
  pending?: { id: number; hash: Hex };
};
export type Receipt = { status: "success" | "reverted"; contractAddress?: string | null; blockNumber: bigint };
/** What `runSteps` needs from the chain and the wallet (the page: wagmi; the tests: a fake chain). */
export interface DeployIO {
  deployer: Address;
  hasCode(a: string): Promise<boolean>;
  /** the pad's locker and admin (step 3 must exist) */
  padInfo(pad: string): Promise<{ locker: string; admin: string }>;
  /** a CALL step's setting, read back (true = already in place) */
  callDone(s: PlanStep, st: DeployState, locker: string | undefined): Promise<boolean>;
  /** signs and broadcasts; returns the hash as soon as it is sent */
  send(req: { to?: Address; data: Hex }): Promise<Hex>;
  /** waits for the receipt (null = not found: dropped or still unknown) */
  receipt(hash: Hex): Promise<Receipt | null>;
  save(st: DeployState): void;
  onStep?(s: PlanStep): void;
}

async function isDone(plan: Plan, s: PlanStep, st: DeployState, io: DeployIO, locker?: string): Promise<boolean> {
  if (s.kind === "create" || s.kind === "create2hook") return !!st.a[s.id] && (await io.hasCode(st.a[s.id]));
  if (s.kind === "create2") return io.hasCode(s.expect!);
  return io.callDone(s, st, locker);
}

/**
 * Runs the plan's remaining steps IN ORDER from ONE live state (each step sees every address created before it, in this
 * run or an earlier page load), checking each step on chain first. A step's hash is saved before its receipt is awaited,
 * and a saved pending hash is resolved first, so a reload mid-step neither repeats nor loses it. `max` = steps to SEND
 * this call (1 = "Next step"). Returns the state.
 */
export async function runSteps(plan: Plan, io: DeployIO, start: DeployState, max = Infinity): Promise<DeployState> {
  const st: DeployState = { ...start, a: { ...start.a } };
  const put = () => io.save({ ...st, a: { ...st.a } });
  const record = (s: PlanStep, rc: Receipt) => {
    if (rc.status !== "success") throw new Error(`Step ${s.id + 1} (${s.label}) reverted on Elysium`);
    if (s.kind === "create") {
      if (!rc.contractAddress) throw new Error(`Step ${s.id + 1} created no contract`);
      st.a[s.id] = rc.contractAddress;
      if (s.id === 3) st.fromBlock = Number(rc.blockNumber);
    }
  };
  if (st.pending) {
    const s = plan.steps[st.pending.id];
    const rc = await io.receipt(st.pending.hash);
    if (rc) record(s, rc); // (reverted throws: the step is retried on the next press, the hash stays for the record)
    delete st.pending;
    put();
  }
  let sent = 0;
  let pad: { locker: string; admin: string } | undefined;
  for (const s of plan.steps) {
    if (!pad && st.a[3] && (await io.hasCode(st.a[3]))) pad = await io.padInfo(st.a[3]);
    if (await isDone(plan, s, st, io, pad?.locker)) continue;
    if (sent >= max) break;
    if (pad && pad.admin.toLowerCase() !== io.deployer.toLowerCase()) throw new Error(`This pad's admin is ${pad.admin}: connect that wallet to continue it.`);
    io.onStep?.(s);
    const k: Known = { a: st.a, locker: pad?.locker, fee: plan.feeRecipient };
    let req: { to?: Address; data: Hex };
    if (s.kind === "create") req = { data: fill(s.data, k) };
    else if (s.kind === "create2") req = { to: s.to as Address, data: fill(s.data, k) };
    else if (s.kind === "create2hook") {
      const init = fill(s.data, k);
      // the same salt on a retry (its address does not change while the venue does not)
      const m = st.hook ?? mineHookSalt(plan.create2 as Address, init, Number(plan.hookFlags));
      st.hook = m;
      st.a[s.id] = m.address;
      put();
      if (await io.hasCode(m.address)) continue;
      req = { to: plan.create2 as Address, data: (m.salt + init.slice(2)) as Hex };
    } else req = { to: target(s, k), data: fill(s.data, k) };
    const hash = await io.send(req);
    st.pending = { id: s.id, hash };
    put();
    const rc = await io.receipt(hash);
    if (!rc) throw new Error(`Step ${s.id + 1} was sent (${hash}) but not seen on Elysium yet: press again in a minute`);
    record(s, rc);
    delete st.pending;
    put();
    sent++;
    if (s.id === 3) pad = await io.padInfo(st.a[3]);
  }
  return st;
}

/** What `recoverState` reads from the chain. */
export interface RecoverIO {
  deployer: Address;
  /** the deployer's next nonce on Elysium (its creations are at nonces 0..n-1) */
  nonce(): Promise<number>;
  /** runtime size in bytes (0 = no code) */
  codeSize(a: string): Promise<number>;
  /** a no-argument getter returning an address, or undefined */
  readAddress(a: string, fn: "admin" | "router" | "graduator" | "locker" | "vaultFactory" | "feeRouter" | "hook" | "communityImpl" | "launchpad" | "pad"): Promise<string | undefined>;
}

/**
 * The deployer's stack as Elysium has it, from its OWN creations (CREATE address = f(deployer, nonce)) matched by
 * runtime size, and the pad's own wiring. Needed because a page that lost or overwrote its saved progress (v336's
 * Run all saved over itself and redeployed: 5 LaunchRouters, 4 PresaleVaults on the owner wallet, 2026-11-03) must
 * continue THE pad that is wired, not start another. Prefers what the pad points at; else the latest of that kind.
 * Returns only what it found (merge it over the saved state).
 */
export async function recoverState(plan: Plan, io: RecoverIO): Promise<Pick<DeployState, "a">> {
  const n = await io.nonce();
  const bySize = new Map<number, string[]>(); // runtime size -> addresses, oldest first
  for (let i = 0; i < n; i++) {
    const at = getContractAddress({ from: io.deployer, nonce: BigInt(i) });
    const sz = await io.codeSize(at);
    if (sz) bySize.set(sz, [...(bySize.get(sz) ?? []), at]);
  }
  const stepOf = (name: string) => plan.steps.find((s) => s.contract === name)!;
  const all = (name: string) => bySize.get(stepOf(name).runtimeSize!) ?? [];
  const eq = (x?: string, y?: string) => !!x && !!y && x.toLowerCase() === y.toLowerCase();
  const a: Record<number, string> = {};
  // the pad: one this wallet administers, the most wired first (router set), then the latest
  const pads = all("Launchpad");
  let pad: string | undefined;
  for (const p of [...pads].reverse()) {
    if (!eq(await io.readAddress(p, "admin"), io.deployer)) continue;
    const r = await io.readAddress(p, "router");
    if (r && !/^0x0{40}$/i.test(r)) { pad = p; break; }
    pad ??= p;
  }
  if (!pad) return { a };
  a[stepOf("Launchpad").id] = pad;
  const vf = await io.readAddress(pad, "vaultFactory");
  if (vf && all("VaultFactory").some((x) => eq(x, vf))) a[stepOf("VaultFactory").id] = vf;
  const venue = await io.readAddress(pad, "router");
  if (venue && all("PadV4Venue").some((x) => eq(x, venue))) {
    a[stepOf("PadV4Venue").id] = venue;
    const fr = await io.readAddress(venue, "feeRouter");
    if (fr && all("PadFeeRouter").some((x) => eq(x, fr))) a[stepOf("PadFeeRouter").id] = fr;
    const hook = await io.readAddress(venue, "hook");
    const hookStep = plan.steps.find((s) => s.kind === "create2hook")!;
    if (hook && !/^0x0{40}$/i.test(hook)) a[hookStep.id] = hook;
  }
  const locker = await io.readAddress(pad, "locker");
  const ci = locker ? await io.readAddress(locker, "communityImpl") : undefined;
  if (ci && all("CommunityPool").some((x) => eq(x, ci))) a[stepOf("CommunityPool").id] = ci;
  // not referenced by the pad: the latest one bound to it (PresaleVault.launchpad, LaunchBundler.pad), or the latest
  for (const [name, fn] of [["PresaleVault", "launchpad"], ["LaunchBundler", "pad"]] as const) {
    for (const x of [...all(name)].reverse()) if (eq(await io.readAddress(x, fn), pad)) { a[stepOf(name).id] = x; break; }
  }
  for (const name of ["LaunchRouter", "MiniQuoterV2", "ArcSwapRouter", "CappedSwapRouter"]) {
    const xs = all(name);
    if (xs.length) a[stepOf(name).id] = xs[xs.length - 1];
  }
  return { a };
}
