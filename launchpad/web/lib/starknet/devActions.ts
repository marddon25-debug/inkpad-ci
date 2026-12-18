// The developer panel's rules (components/starknet/DevPanel.tsx, app/api/starknet/dev): for one STARKPad token, who
// the creator is on chain, which creator actions its launch contract has, which of them the connected wallet may use
// right now, and the exact call each one sends. Pure (imports only ./encode): the browser builds the call itself and
// only accepts the server's dry-run when the server built the very same call (checkDevCalls), and node's test runner
// loads it directly (scripts/starknet-dev-actions.test.mjs).
//
// Entry points, read from the contracts in cairo/ (no contract is changed or assumed):
//  - STARKPad lockers v2-v4 (locker.cairo), v5 (locker_v5.cairo), the fee locker (fee_locker.cairo) and v7
//    (buyback_locker.cairo): set_creator(id, new_creator), caller must be the position's creator; v5 and the fee locker
//    also refuse while STARKPad has given the creator share to the holders (creator_community).
//  - v7 only: set_tax_receiver(id, receiver), caller must be the creator; 0x0 = the tax follows the creator wallet.
//  - Curve pads v1-v4: transfer_creator(token, new_creator), caller must be the launch's creator, refused while the
//    creator share is the community's.
// Nothing else a creator could change exists on these contracts: fee and tax rates, the anti-snipe window, the max buy,
// the allowlist and the premium-free list are fixed at launch (devFacts says so instead of offering a control).
import { hexFelt, sameAddress, snAddress, type SnCall } from "./encode";

export type LockerVersion = "locker" | "v5" | "fee" | "v7";
export type CurveVersion = "v1" | "v2" | "v3" | "v4";
export type DevLauncher =
  | { kind: "locker"; version: LockerVersion; locker: string; positionId: string; creator: string; creatorCommunity: boolean; taxBps: number; taxReceiver: string; taxCommunity: boolean }
  | { kind: "curve"; version: CurveVersion; pad: string; creator: string; creatorCommunity: boolean; lockBeneficiary: string; lpCommunity: boolean; migrated: boolean };
export interface DevState { token: string; launcher: DevLauncher }
export type DevActionId = "handOn" | "taxTo";
export interface DevAction { id: DevActionId; label: string; available: boolean; reason: string }
export interface DevFact { label: string; value: string }

/** What the launch contract is called on screen (no other launchpad named; "-" never needed: every kind has a name). */
export function launcherLabel(l: DevLauncher): string {
  if (l.kind === "curve") return `Bonding curve ${l.version}`;
  return l.version === "fee" ? "Fee locker" : l.version === "v7" ? "Buyback locker (v7)" : l.version === "v5" ? "Locker v5" : "Locker v2-v4";
}

/** The connected wallet is this launch's creator on chain (the address its contract checks). */
export const isCreator = (s: DevState | null | undefined, account: string | null | undefined): boolean =>
  !!s && !!account && !!snAddress(account) && sameAddress(s.launcher.creator, account);

/** The creator share was given to the holders by STARKPad: the contract refuses set_creator / transfer_creator. */
const communityLocked = (l: DevLauncher) => (l.kind === "curve" ? l.creatorCommunity : (l.version === "v5" || l.version === "fee") && l.creatorCommunity);

/** Every creator action of this launch's contract, each with whether `account` may use it now and why not. */
export function devActions(s: DevState, account: string | null | undefined): DevAction[] {
  const l = s.launcher;
  const mine = isCreator(s, account);
  const notMine = "Only the creator wallet can do this. Connect it.";
  const out: DevAction[] = [];
  const handOn = l.kind === "curve" ? "Hand on creator rights (fees and LP share)" : "Hand on creator rights (fee share)";
  out.push(
    !mine ? { id: "handOn", label: handOn, available: false, reason: notMine }
      : communityLocked(l) ? { id: "handOn", label: handOn, available: false, reason: "STARKPad gave the creator share to the holders. The contract refuses a hand-on until STARKPad moves it back." }
        : { id: "handOn", label: handOn, available: true, reason: "" },
  );
  if (l.kind === "locker" && l.version === "v7") {
    const label = "Change the tax receiver";
    out.push(
      !mine ? { id: "taxTo", label, available: false, reason: notMine }
        : l.taxBps <= 0 ? { id: "taxTo", label, available: false, reason: "This launch has no tax." }
          : { id: "taxTo", label, available: true, reason: "" },
    );
  }
  return out;
}

/** The new address an action may take: a Starknet address that changes something ("" = refused, with `why`).
 *  taxTo also takes 0x0 (the tax then follows the creator wallet). */
export function devTarget(s: DevState, id: DevActionId, raw: string): { to: string; why: string } {
  const t = raw.trim();
  if (!t) return { to: "", why: "" };
  const l = s.launcher;
  if (id === "taxTo" && /^0x0*$/i.test(t)) {
    return l.kind === "locker" && !sameAddress(l.taxReceiver, l.creator) ? { to: "0x0", why: "" } : { to: "", why: "The tax already goes to the creator wallet." };
  }
  const to = snAddress(t);
  if (!to) return { to: "", why: "That isn't a Starknet address." };
  if (id === "handOn" && sameAddress(to, l.creator)) return { to: "", why: "That is already the creator wallet." };
  if (id === "taxTo" && l.kind === "locker" && sameAddress(to, l.taxReceiver)) return { to: "", why: "The tax already goes there." };
  return { to, why: "" };
}

/** The ONE call an action sends, or null when the action is not this contract's. */
export function devActionCall(s: DevState, id: DevActionId, to: string): SnCall | null {
  const l = s.launcher;
  const dest = to === "0x0" ? "0x0" : snAddress(to);
  if (!dest) return null;
  if (id === "handOn") {
    if (dest === "0x0") return null;
    return l.kind === "curve"
      ? { contract_address: hexFelt(BigInt(l.pad)), entry_point: "transfer_creator", calldata: [hexFelt(BigInt(s.token)), hexFelt(BigInt(dest))] }
      : { contract_address: hexFelt(BigInt(l.locker)), entry_point: "set_creator", calldata: [hexFelt(BigInt(l.positionId)), hexFelt(BigInt(dest))] };
  }
  if (id === "taxTo" && l.kind === "locker" && l.version === "v7") {
    return { contract_address: hexFelt(BigInt(l.locker)), entry_point: "set_tax_receiver", calldata: [hexFelt(BigInt(l.positionId)), hexFelt(BigInt(dest))] };
  }
  return null;
}

/** The browser's check on what the server dry-ran: exactly the call this page built itself, nothing more. null = same. */
export function checkDevCalls(expected: SnCall | null, got: unknown): string | null {
  if (!expected) return "This action isn't available on this launch.";
  if (!Array.isArray(got) || got.length !== 1) return "The server returned a different transaction. Nothing was sent.";
  const c = got[0] as Partial<SnCall> | null;
  const same = (a: unknown, b: string) => { try { return BigInt(String(a)) === BigInt(b); } catch { return false; } };
  const ok = !!c && same(c.contract_address, expected.contract_address) && c.entry_point === expected.entry_point
    && Array.isArray(c.calldata) && c.calldata.length === expected.calldata.length && c.calldata.every((x, i) => same(x, expected.calldata[i]));
  return ok ? null : "The server returned a different transaction. Nothing was sent.";
}

/** What the contract fixes for good, said plainly (no control is offered for these). */
export function devFacts(s: DevState): DevFact[] {
  const l = s.launcher;
  if (l.kind === "curve") {
    return [
      { label: "Creator fee", value: l.creatorCommunity ? "Goes to the holders (set by STARKPad)" : "Paid to the creator wallet in every trade, nothing to claim" },
      { label: "LP fees", value: !l.migrated ? "Start after graduation" : l.lpCommunity ? "Creator side goes to the holders" : "Collect any time (Creator fees card or the creator page)" },
      { label: "Fee rates, anti-snipe, max buy, allowlist", value: "Fixed at launch. This contract has no function to change them." },
      { label: "Liquidity", value: l.migrated ? "Full-range Ekubo position held by the pad. Nobody can withdraw it." : "Moves into a locked Ekubo position at graduation" },
    ];
  }
  return [
    { label: "Creator fees", value: "Paid at each collect (anyone can run it). Claim from the Creator fees card or the creator page." },
    { label: "Fee and tax rates", value: l.version === "fee" || l.version === "v7" ? "Fixed at launch. STARKPad can only lower its platform fee, never raise it." : "Fixed at launch. This locker has no function to change them." },
    { label: "Tax receiver", value: l.taxBps <= 0 ? "No tax on this launch" : l.version === "v7" ? "The creator can change it here" : l.version === "v5" || l.version === "fee" ? "Only STARKPad can reassign it (community takeover)" : "Follows the creator wallet" },
    { label: "Liquidity", value: "Locked in the locker for good. No function can move it." },
  ];
}

/** A pending dev action kept across reloads (the hash only: nothing secret). */
export interface DevPending { hash: string; action: DevActionId; to: string; at: number }
export const DEV_PENDING_TTL_MS = 30 * 60_000;
export const devPendingKey = (token: string, account: string) => `starkpad:dev:${snAddress(token)}:${snAddress(account)}`;
/** A stored pending action, or null when missing, malformed or older than the TTL. */
export function parseDevPending(raw: string | null, now: number): DevPending | null {
  if (!raw) return null;
  try {
    const p = JSON.parse(raw) as DevPending;
    if (!/^0x[0-9a-fA-F]{1,64}$/.test(p.hash) || (p.action !== "handOn" && p.action !== "taxTo") || typeof p.at !== "number" || now - p.at > DEV_PENDING_TTL_MS) return null;
    return { hash: p.hash, action: p.action, to: String(p.to ?? ""), at: p.at };
  } catch {
    return null;
  }
}
