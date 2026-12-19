// STARKPad staged launch access (2026-12-16, owner): a new launch starts "dev" (hidden, only its creator buys), the creator
// opens it to "holders" ($STARKPAD holders only), then to "public" (everyone, on the main page). One way only. One stage
// record per launch, and the only key that moves it is that launch's creator wallet (SNIP-12 signature). Pure: shared by
// the server (lib/server/starknet/launchStage.ts), the API and the page. Flag: NEXT_PUBLIC_STARKPAD_STAGED=1; off = every
// launch is public, exactly as before.
// A server/UI gate only: the Ekubo pool is public once the launch lands, so a direct contract call can still buy.

export type LaunchStage = "dev" | "holders" | "public";
export const STAGES: readonly LaunchStage[] = ["dev", "holders", "public"];

export const stagedOn = (raw: string | undefined = process.env.NEXT_PUBLIC_STARKPAD_STAGED): boolean => raw === "1";

export const isStage = (v: unknown): v is LaunchStage => typeof v === "string" && (STAGES as readonly string[]).includes(v);

/** The stage a launch is in: its record, else "public" (no record = listed before staging, or the flag was off). */
export const stageOf = (rec: { stage?: unknown } | null | undefined): LaunchStage => (rec && isStage(rec.stage) ? rec.stage : "public");

/** "" when `from` may move to `to`, else why not. Strict order, one step at a time, never back. */
export function stepProblem(from: LaunchStage, to: unknown): string {
  if (!isStage(to)) return "unknown stage";
  const a = STAGES.indexOf(from), b = STAGES.indexOf(to);
  if (b === a) return "";
  if (b < a) return "a launch can't be closed again";
  if (b !== a + 1) return from === "dev" ? "open it to $STARKPAD holders first" : "unknown step";
  return "";
}

/** The next stage, or null at public. */
export const nextStage = (s: LaunchStage): LaunchStage | null => STAGES[STAGES.indexOf(s) + 1] ?? null;

/** Shown on the shared board, trending, search, token list and sitemap. */
export const isListed = (s: LaunchStage): boolean => s === "public";

const norm = (a: unknown): bigint | null => {
  try {
    const v = typeof a === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(a.trim()) ? BigInt(a.trim()) : null;
    return v && v > 0n ? v : null;
  } catch {
    return null;
  }
};
export const sameWallet = (a: unknown, b: unknown): boolean => {
  const x = norm(a), y = norm(b);
  return x !== null && x === y;
};

/**
 * May `wallet` buy in this stage? `holder`: does it hold the $STARKPAD minimum (null = unknown: refused, fail closed).
 * Selling is never gated (nobody gets stuck).
 */
export function canBuy(stage: LaunchStage, wallet: unknown, creator: unknown, holder: boolean | null): boolean {
  if (stage === "public") return true;
  if (sameWallet(wallet, creator)) return true;
  return stage === "holders" && holder === true;
}

/** Why a buy is refused (for the API and the page), "" when allowed. */
export function buyRefusal(stage: LaunchStage, wallet: unknown, creator: unknown, holder: boolean | null): string {
  if (canBuy(stage, wallet, creator, holder)) return "";
  if (stage === "dev") return "This launch isn't open yet: only its creator can buy for now.";
  if (!norm(wallet)) return "Connect a wallet: this launch is open to $STARKPAD holders only for now.";
  return holder === null
    ? "Couldn't check your $STARKPAD balance - try again."
    : "This launch is open to $STARKPAD holders only for now (5,000,000 $STARKPAD or more).";
}

/** Holders stage minimum (owner 2026-12-16): 5,000,000 $STARKPAD (18 decimals), its own rule (not the 0.1% fee tier). */
export const STAGE_HOLDER_MIN_TOKENS = 5_000_000;
export const STAGE_HOLDER_MIN_RAW: bigint = BigInt(STAGE_HOLDER_MIN_TOKENS) * 10n ** 18n;
export const meetsStageMin = (balanceRaw: bigint): boolean => balanceRaw >= STAGE_HOLDER_MIN_RAW;

export const STAGE_LABEL: Record<LaunchStage, string> = { dev: "Creator only", holders: "Holders only", public: "Open to everyone" };
export const STAGE_ACTION: Record<LaunchStage, string> = { dev: "", holders: "Open to $STARKPAD holders", public: "Open to everyone" };

/** How far apart the signed time and the server clock may be (ms), as profile edits. */
export const STAGE_CLOCK_SKEW = 10 * 60_000;

/** The SNIP-12 (revision 1) message the creator signs to move a launch to `stage` at `at` (ms). */
export function stageTypedData(token: string, stage: LaunchStage, at: number) {
  return {
    types: {
      StarknetDomain: [
        { name: "name", type: "shortstring" },
        { name: "version", type: "shortstring" },
        { name: "chainId", type: "shortstring" },
        { name: "revision", type: "shortstring" },
      ],
      LaunchStage: [
        { name: "token", type: "ContractAddress" },
        { name: "stage", type: "shortstring" },
        { name: "at", type: "u128" },
      ],
    },
    primaryType: "LaunchStage",
    domain: { name: "STARKPad", version: "1", chainId: "SN_MAIN", revision: "1" },
    message: { token, stage, at: String(at) },
  } as const;
}

/** Keep only listed launches (by token) from a list, given the hidden set (lowercase BigInt hex keys). */
export const stageKey = (token: unknown): string => {
  const v = norm(token);
  return v === null ? "" : "0x" + v.toString(16);
};
export function onlyListed<T extends { token: string }>(list: T[], hidden: ReadonlySet<string>): T[] {
  return hidden.size ? list.filter((l) => !hidden.has(stageKey(l.token))) : list;
}

/** Bonding-curve launches are staged only from STARKPAD_CURVE_STAGED_FROM (unix seconds, set at release; server env):
 *  the first launch time that starts "dev". Unset / junk = null = curve launches are never staged. */
export function curveStagedFrom(raw: string | undefined = process.env.STARKPAD_CURVE_STAGED_FROM): number | null {
  const v = (raw ?? "").trim();
  const n = Number(v);
  return v && /^\d+$/.test(v) && Number.isSafeInteger(n) && n > 1_600_000_000 ? n : null;
}
/** Is a curve launch created at `createdAt` (seconds, or ms) staged under cutoff `from`? */
export const curveStagedAt = (createdAt: number, from: number | null): boolean => {
  if (from === null || !Number.isFinite(createdAt) || createdAt <= 0) return false;
  return (createdAt > 1e12 ? Math.floor(createdAt / 1000) : createdAt) >= from;
};

