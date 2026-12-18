// The revoke app in the browser: scan one chain for a wallet's live approvals, and take them back with the visitor's
// own wallet. The rules live in lib/revoke (pure, unit-tested); this file only does the talking to chains and wallets.
//   scan     logs (lib/revoke/logs.ts) → candidates → live reads → rows. A chain that cannot be scanned from logs gets
//            the quick check (popular tokens × well-known spenders) and is labelled as such, never as clean.
//   revoke   approve(spender, 0) / setApprovalForAll(false) / Permit2 lockdown, one transaction each or one
//            wallet_sendCalls batch (EIP-5792) where the wallet offers it. NO UniPad fee: network fee only.
//   truth    a row leaves the list only after its transaction's success receipt AND a fresh live read saying it is gone.
import { BaseError, ContractFunctionRevertedError, ContractFunctionZeroDataError, type Address, type Hex } from "viem";
import { withBase } from "@/lib/basePath";
import type { BulkChain } from "@/lib/bulk/chains";
import { CHAINS } from "@/lib/chains";
import { evmClient, evmConfirm, switchEvm, type EvmWalletInfo } from "@/lib/client/bulk";
import { toolSend } from "@/lib/client/tools/actions";
import { UNI_AIRDROP_ADDRESS, UNI_LOCKER_ADDRESS } from "@/lib/generated/uniTools";
import { SWEEPER_DELEGATES } from "@/lib/recipientSafety";
import {
  PERMIT2, PERMIT2_ABI, READ_ABI, candidatesFromLogs, confirmCandidates, editCalls, planBatch, settled, valueAtRisk,
  type Approval, type BatchPlan, type Call, type Candidate, type Read, type ReadOut, type Reader,
} from "@/lib/revoke/discover";
import { QUICK_TOKENS, knownSpenders, spenderLabel, type SpenderLabel } from "@/lib/revoke/labels";
import { chainLogs } from "@/lib/revoke/logs";

export type Coverage =
  /** every approval log in the chain's history was read */
  | { kind: "full" }
  /** only logs from `fromBlock` on were read (the chain's RPC caps how far back one visit can go) */
  | { kind: "partial"; fromBlock: number; fromTime: number | null }
  /** NOT scanned from logs: only `tokens` popular tokens against `spenders` well-known spenders were checked */
  | { kind: "quick"; tokens: number; spenders: number; why: "needs-key" | "no-source" | "failed"; error?: string };

export interface Row extends Approval {
  chainKey: string;
  label: SpenderLabel | null;
  /** true: the spender is a plain wallet, not a contract (a common drainer pattern). null: could not be read. */
  spenderIsWallet: boolean | null;
  /** the token's dollar price when a source has one */
  price: number | null;
  /** dollars the spender could take today; null = unknown (shown as "-") */
  risk: number | null;
  origin: "scan" | "quick" | "manual";
}
export interface ChainScan {
  key: string;
  coverage: Coverage;
  rows: Row[];
  /** candidates whose live read could not be made: they may be active */
  unchecked: number;
  /** pairs found in the logs before the live reads */
  candidates: number;
  /** more candidates than one visit checks: only the newest `MAX_CANDIDATES` were read */
  truncated: boolean;
  source?: string;
}

export const MAX_CANDIDATES = 2_500;
const NO_MULTICALL = new Set(["zksync", "abstract"]);

const isRevert = (e: unknown) =>
  (e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError))
  || /execution reverted|returned no data|invalid opcode|out of gas/i.test(e instanceof Error ? e.message : String(e));
const callOf = (r: Read) => (r.fn === "permit2Allowance"
  ? { address: r.to, abi: PERMIT2_ABI, functionName: "allowance", args: r.args }
  : { address: r.to, abi: READ_ABI, functionName: r.fn, args: r.args });

/** Live reads on `c`: Multicall3 in batches where the chain has it, else one call each. A read the chain refused is
 *  `reverted: true`; one we could not make (the RPC failed) is `reverted: false`, so it is counted, not guessed. */
export function chainReader(c: BulkChain): Reader {
  const client = evmClient(c);
  const single = async (r: Read): Promise<ReadOut> => {
    try { return { ok: true, value: await client.readContract(callOf(r) as never) }; }
    catch (e) { return { ok: false, reverted: isRevert(e) }; }
  };
  const singles = async (reads: readonly Read[]) => {
    const out: ReadOut[] = [];
    for (let i = 0; i < reads.length; i += 8) out.push(...await Promise.all(reads.slice(i, i + 8).map(single)));
    return out;
  };
  const many = (part: readonly Read[]): Promise<Array<{ status: string; result?: unknown }> | null> =>
    (client.multicall({ contracts: part.map(callOf) as never, allowFailure: true }) as Promise<Array<{ status: string; result?: unknown }>>).catch(() => null);
  return async (reads) => {
    if (NO_MULTICALL.has(c.key)) return singles(reads);
    const out: ReadOut[] = [];
    for (let i = 0; i < reads.length; i += 100) {
      const part = reads.slice(i, i + 100);
      const res = await many(part) ?? await new Promise((r) => setTimeout(r, 400)).then(() => many(part));
      if (!res) { out.push(...await singles(part)); continue; } // no Multicall3 on this chain, or it refused: ask one by one
      // A read that failed INSIDE the multicall is not yet a "no": the batch can run out of gas (Arc caps a call at
      // 2^24 gas; one endpoint answered 288 of 1,971 live allowances as failed, measured 2026-11-11). Each failed read
      // is asked again on its own, and only the chain's own refusal there counts as "nothing approved".
      const again = await singles(part.filter((_, k) => res[k].status !== "success"));
      let a = 0;
      out.push(...res.map((x): ReadOut => (x.status === "success" ? { ok: true, value: x.result } : again[a++])));
    }
    return out;
  };
}

// ── labels ──
const OWN_KEYS: Record<string, string> = {
  router: "UniPad router", launchpad: "UniPad launchpad", locker: "UniPad LP locker", presaleVault: "UniPad presale vault", bundler: "UniPad bundler",
  swapRouter: "UniPad swap router", cappedSwapRouter: "UniPad swap router", dlmmRouter: "UniPad pool router", dlmmLaunchpad: "UniPad launchpad",
  v4Launcher: "UniPad launcher", arcV3Launcher: "UniPad launcher", arcV3Router: "UniPad router", arcV4Launcher: "UniPad launcher", v2Launcher: "UniPad launcher",
  v2DividendRouter: "UniPad router", padFeeRouter: "UniPad fee router", curveGraduator: "UniPad launchpad",
};
const own = new Map<number, Map<string, string>>();
/** UniPad's own contracts on a chain: revoking one is safe, trading here just asks for a new approval. */
export function ownSpenders(chainId: number): Map<string, string> {
  let m = own.get(chainId);
  if (!m) {
    m = new Map([[UNI_LOCKER_ADDRESS.toLowerCase(), "UniPad locker"], [UNI_AIRDROP_ADDRESS.toLowerCase(), "UniPad airdrop pool"]]);
    for (const c of CHAINS) {
      if (c.chainId !== chainId || !c.contracts) continue;
      for (const [k, v] of Object.entries(c.contracts)) if (OWN_KEYS[k] && typeof v === "string" && /^0x[0-9a-fA-F]{40}$/.test(v) && !/^0x0{40}$/.test(v)) m.set(v.toLowerCase(), OWN_KEYS[k]);
    }
    own.set(chainId, m);
  }
  return m;
}
const DANGER = new Map(Object.entries(SWEEPER_DELEGATES).map(([a, n]) => [a.toLowerCase(), `Known sweeper: ${n}`]));
export const labelOf = (c: BulkChain, spender: string) => spenderLabel(c.chainId!, spender, { own: ownSpenders(c.chainId!), danger: DANGER });

// ── prices ──
/** DefiLlama's name for each chain (keyless price API). A chain not listed has no price source: values show "-". */
const LLAMA: Record<string, string> = {
  eth: "ethereum", bas: "base", arb: "arbitrum", opt: "optimism", pol: "polygon", ava: "avax", uni: "unichain", cro: "cronos", hyp: "hyperliquid",
  ink: "ink", lna: "linea", mon: "monad", mantle: "mantle", scroll: "scroll", celo: "celo", mode: "mode", bera: "berachain", abstract: "abstract",
  zksync: "era", son: "sonic", sei: "sei", wcc: "wc", pla: "plasma", bsc: "bsc", xdc: "xdc", mop: "morph", plu: "plume_mainnet",
};
/** USD price per token (lower-case address). Only confident prices; a token without one is simply absent. */
export async function tokenPrices(c: BulkChain, tokens: readonly string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  if (c.usdc) out.set(c.usdc.toLowerCase(), 1); // the chain's own USDC (lib/bulk/chains.ts): a dollar
  const slug = LLAMA[c.key];
  if (!slug) return out;
  const want = tokens.filter((t) => !out.has(t));
  for (let i = 0; i < want.length; i += 80) {
    try {
      const r = await fetch(`https://coins.llama.fi/prices/current/${want.slice(i, i + 80).map((t) => `${slug}:${t}`).join(",")}`, { signal: AbortSignal.timeout(12_000) });
      const j = (await r.json()) as { coins?: Record<string, { price?: number; confidence?: number }> };
      for (const [id, v] of Object.entries(j.coins ?? {})) if (typeof v.price === "number" && (v.confidence ?? 0) >= 0.9) out.set(id.slice(slug.length + 1).toLowerCase(), v.price);
    } catch { /* no price: the value shows "-" */ }
  }
  return out;
}

const riskRank = (r: Row) => (r.label?.tone === "danger" ? 4 : 0) + (r.spenderIsWallet ? 2 : 0) + (r.unlimited ? 1 : 0);
export const sortRows = (rows: Row[]) => [...rows].sort((a, b) => riskRank(b) - riskRank(a) || (b.risk ?? -1) - (a.risk ?? -1) || b.block - a.block);

/** A row after its allowance changed on chain: the new amount, and the value at risk worked out again. */
export function withAmount(r: Row, now: Approval): Row {
  const next = { ...r, amount: now.amount, unlimited: now.unlimited, expiration: now.expiration ?? r.expiration };
  return { ...next, risk: valueAtRisk(next, r.price) };
}

async function enrich(c: BulkChain, list: Approval[], origin: Row["origin"]): Promise<Row[]> {
  const client = evmClient(c);
  // when it was granted: the log's own time, else its block's (only for rows that are shown)
  const blocks = [...new Set(list.filter((a) => a.tx && a.time == null && a.block > 0).map((a) => a.block))].slice(0, 80);
  const times = new Map<number, number>();
  for (let i = 0; i < blocks.length; i += 6) await Promise.all(blocks.slice(i, i + 6).map(async (b) => {
    const blk = await client.getBlock({ blockNumber: BigInt(b) }).catch(() => null);
    if (blk) times.set(b, Number(blk.timestamp));
  }));
  // is the spender a contract? A plain wallet as spender is how most drainers take tokens.
  const spenders = [...new Set(list.map((a) => a.spender))].slice(0, 120);
  const isWallet = new Map<string, boolean>();
  for (let i = 0; i < spenders.length; i += 8) await Promise.all(spenders.slice(i, i + 8).map(async (s) => {
    try { const code = await client.getCode({ address: s }); isWallet.set(s, !code || code === "0x" || code.toLowerCase().startsWith("0xef0100")); } catch { /* unknown stays unknown */ }
  }));
  const prices = await tokenPrices(c, [...new Set(list.filter((a) => a.kind === "erc20" || a.kind === "permit2").map((a) => a.token))]);
  return sortRows(list.map((a): Row => ({
    ...a, time: a.time ?? times.get(a.block), chainKey: c.key, origin, label: labelOf(c, a.spender),
    spenderIsWallet: isWallet.get(a.spender) ?? null, price: prices.get(a.token) ?? null, risk: valueAtRisk(a, prices.get(a.token) ?? null),
  })));
}

/** The quick check's candidates: each popular token against each well-known spender, directly and through Permit2. */
export function quickCandidates(c: BulkChain, extraTokens: readonly string[] = []): { cands: Candidate[]; tokens: number; spenders: number } {
  const tokens = [...new Set([...(QUICK_TOKENS[c.chainId!] ?? []), ...(c.usdc ? [c.usdc.toLowerCase()] : []), ...extraTokens.map((t) => t.toLowerCase())])] as Address[];
  const spenders = knownSpenders(c.chainId!, ownSpenders(c.chainId!)) as Address[];
  const cands: Candidate[] = [];
  for (const token of tokens) for (const spender of spenders) {
    cands.push({ kind: "erc20", token, spender, block: 0, tx: "" });
    if (spender !== PERMIT2.toLowerCase()) cands.push({ kind: "permit2", token, spender, block: 0, tx: "" });
  }
  return { cands, tokens: tokens.length, spenders: spenders.length };
}

/** Scan one chain for `owner`'s live approvals. Never throws: what could not be done is in the result. */
export async function scanChain(c: BulkChain, owner: Address, onProgress?: (text: string) => void): Promise<ChainScan> {
  const now = Math.floor(Date.now() / 1000);
  const read = chainReader(c);
  onProgress?.("reading history");
  const logs = await chainLogs(c.key, c.chainId!, owner, { proxy: withBase("/api/revoke/logs"), sameOriginBase: withBase("/").replace(/\/$/, ""), onProgress: (d, n) => onProgress?.(n > 1 ? `reading history ${Math.min(99, Math.round((d * 100) / n))}%` : "reading history") });
  if (logs.status === "ok") {
    const all = candidatesFromLogs(owner, logs.logs);
    const cands = all.slice(0, MAX_CANDIDATES);
    onProgress?.(`checking ${cands.length} approvals`);
    const { approvals, unchecked } = await confirmCandidates(owner, cands, read, now);
    const rows = await enrich(c, approvals, "scan");
    let coverage: Coverage = { kind: "full" };
    if (!logs.full) {
      const blk = await evmClient(c).getBlock({ blockNumber: BigInt(logs.fromBlock) }).catch(() => null);
      coverage = { kind: "partial", fromBlock: logs.fromBlock, fromTime: blk ? Number(blk.timestamp) : null };
    }
    return { key: c.key, coverage, rows, unchecked, candidates: all.length, truncated: all.length > cands.length, source: logs.source };
  }
  // no log source answered: the quick check, labelled as what it is
  const q = quickCandidates(c);
  onProgress?.("quick check");
  const { approvals, unchecked } = q.cands.length ? await confirmCandidates(owner, q.cands, read, now) : { approvals: [], unchecked: 0 };
  const rows = await enrich(c, approvals, "quick");
  return {
    key: c.key, rows, unchecked, candidates: q.cands.length, truncated: false,
    coverage: { kind: "quick", tokens: q.tokens, spenders: q.spenders, why: logs.status, ...(logs.status === "failed" ? { error: logs.error } : {}) },
  };
}

/** Check one token + spender pair by hand, on any chain (also the ones that cannot be scanned): the token allowance,
 *  an NFT "approve all", and a Permit2 allowance. With no spender, the token is checked against the well-known ones. */
export async function manualCheck(c: BulkChain, owner: Address, token: Address, spender: Address | null): Promise<{ rows: Row[]; unchecked: number; checked: number }> {
  const t = token.toLowerCase() as Address;
  const cands: Candidate[] = spender
    ? (["erc20", "nft-all", "permit2"] as const).map((kind) => ({ kind, token: t, spender: spender.toLowerCase() as Address, block: 0, tx: "" }))
    : quickCandidates({ ...c, usdc: null }, [t]).cands.filter((x) => x.token === t);
  const { approvals, unchecked } = await confirmCandidates(owner, cands, chainReader(c), Math.floor(Date.now() / 1000));
  return { rows: await enrich(c, approvals, "manual"), unchecked, checked: cands.length };
}

// ── sending ──
/** Does this wallet batch calls on this chain (EIP-5792)? Inbox chains (Elysium) never: each tx is posted by hand. */
export async function walletBatches(w: EvmWalletInfo, from: Address, c: BulkChain): Promise<boolean> {
  if (c.inbox || !c.chainId) return false;
  const id = `0x${c.chainId.toString(16)}`;
  try {
    const caps = (await w.provider.request({ method: "wallet_getCapabilities", params: [from, [id]] } as never)) as Record<string, { atomic?: { status?: string }; atomicBatch?: { supported?: boolean } }> | null;
    const cap = caps?.[id] ?? caps?.[id.toLowerCase()];
    return cap?.atomic?.status === "supported" || cap?.atomic?.status === "ready" || cap?.atomicBatch?.supported === true;
  } catch { return false; }
}

export interface SendResult { ids: string[]; ok: boolean; hash?: string; error?: string }
const rejected = (e: unknown) => (e as { code?: number })?.code === 4001 || /user rejected|denied|rejected the request/i.test(e instanceof Error ? e.message : String(e));
const firstLine = (e: unknown) => (rejected(e) ? "You cancelled it in your wallet." : (e instanceof Error ? e.message : String(e)).split("\n")[0].slice(0, 200));

async function sendOne(w: EvmWalletInfo, from: Address, c: BulkChain, call: Call, onStep?: (t: string) => void): Promise<SendResult> {
  let hash: Hex | undefined;
  try {
    hash = await toolSend(w, from, c, { to: call.to, data: call.data }, onStep);
    onStep?.("waiting for the receipt");
    await evmConfirm(c, hash, 180_000); // throws on a revert, or when no receipt came: neither counts as revoked
    return { ids: call.ids, ok: true, hash };
  } catch (e) { return { ids: call.ids, ok: false, hash, error: firstLine(e) }; }
}

/** One wallet_sendCalls batch; resolves when the wallet reports the calls mined. Throws "unsupported" when the wallet
 *  turns out not to speak EIP-5792 (the caller then sends one by one). */
async function sendBatch(w: EvmWalletInfo, from: Address, c: BulkChain, calls: Call[], onStep?: (t: string) => void): Promise<SendResult> {
  const ids = calls.flatMap((x) => x.ids);
  await switchEvm(w, c);
  let id: string;
  try {
    const r = await w.provider.request({ method: "wallet_sendCalls", params: [{ version: "2.0.0", chainId: `0x${c.chainId!.toString(16)}`, from, atomicRequired: false, calls: calls.map((x) => ({ to: x.to, data: x.data, value: "0x0" })) }] } as never);
    id = typeof r === "string" ? r : (r as { id: string }).id;
  } catch (e) {
    if (rejected(e)) return { ids, ok: false, error: firstLine(e) };
    const code = (e as { code?: number })?.code;
    if (code === 4200 || code === -32601 || /not supported|does not exist|unsupported|not available/i.test(e instanceof Error ? e.message : String(e))) throw new Error("unsupported");
    return { ids, ok: false, error: firstLine(e) };
  }
  onStep?.("waiting for the receipt");
  const until = Date.now() + 240_000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1_500));
    const st = (await Promise.resolve().then(() => w.provider.request({ method: "wallet_getCallsStatus", params: [id] } as never)).catch(() => null)) as { status?: number | string; receipts?: Array<{ transactionHash?: Hex; status?: string }> } | null;
    if (!st) continue;
    const code = typeof st.status === "number" ? st.status : st.status === "CONFIRMED" ? 200 : st.status === "PENDING" ? 100 : 0;
    if (code === 100 || code === 0) continue;
    const hash = st.receipts?.[0]?.transactionHash;
    const mined = code === 200 && (st.receipts ?? []).every((x) => x.status === undefined || x.status === "0x1" || x.status === "success");
    return mined ? { ids, ok: true, hash } : { ids, ok: false, hash, error: code === 600 ? "Only part of the batch went through." : "The batch failed on chain." };
  }
  return { ids, ok: false, error: "Sent, not confirmed yet: the wallet has not reported a receipt. Scan again in a minute." };
}

/** Send a plan's transactions. Stops asking after a cancel. A result is `ok` only with a success receipt. */
export async function sendPlan(w: EvmWalletInfo, from: Address, c: BulkChain, plan: BatchPlan, onStep?: (t: string) => void): Promise<SendResult[]> {
  const out: SendResult[] = [];
  let i = 0;
  const total = plan.signatures;
  for (const group of plan.groups) {
    const say = (t: string) => onStep?.(total > 1 ? `${++i > total ? total : i} of ${total}: ${t}` : t);
    let r: SendResult[];
    if (plan.mode === "wallet-batch" && group.length > 1) {
      say("confirm the batch in your wallet");
      try { r = [await sendBatch(w, from, c, group, onStep)]; }
      catch { r = []; for (const call of group) { const x = await sendOne(w, from, c, call, onStep); r.push(x); if (!x.ok && x.error?.startsWith("You cancelled")) break; } }
    } else {
      say("confirm in your wallet");
      r = [await sendOne(w, from, c, group[0], onStep)];
    }
    out.push(...r);
    if (r.some((x) => !x.ok && x.error?.startsWith("You cancelled"))) break;
  }
  return out;
}

/** After receipts: read the touched approvals again (a public RPC can lag a block or two behind the receipt, so a
 *  still-active answer is asked again twice). Only what the chain now says is gone is reported as gone. */
export async function recheck(c: BulkChain, owner: Address, touched: readonly Approval[]): Promise<ReturnType<typeof settled>> {
  let res = settled(touched, { approvals: [...touched], unchecked: 0 });
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt) await new Promise((r) => setTimeout(r, 2_000));
    const after = await confirmCandidates(owner, touched, chainReader(c), Math.floor(Date.now() / 1000));
    res = settled(touched, after);
    if (res.gone.length + res.changed.length === touched.length) break;
  }
  return res;
}

export interface RevokeOutcome { results: SendResult[]; gone: string[]; changed: Approval[]; /** receipts in, but the re-read could not be made */ unchecked: number; plan: BatchPlan }
/** Revoke these approvals (all on `c`). */
export async function revokeRows(w: EvmWalletInfo, from: Address, c: BulkChain, rows: readonly Row[], onStep?: (t: string) => void): Promise<RevokeOutcome> {
  const plan = planBatch(rows, { batch: rows.length > 1 && await walletBatches(w, from, c) });
  const results = await sendPlan(w, from, c, plan, onStep);
  const okIds = new Set(results.filter((r) => r.ok).flatMap((r) => r.ids));
  const touched = rows.filter((r) => okIds.has(r.id));
  if (!touched.length) return { results, gone: [], changed: [], unchecked: 0, plan };
  onStep?.("checking the chain");
  return { results, plan, ...(await recheck(c, from, touched)) };
}

/** Lower one allowance to `next` (smallest units). Tokens that refuse to change a non-zero allowance (USDT on
 *  Ethereum) get an approve(0) first: the simulation tells which. */
export async function editRow(w: EvmWalletInfo, from: Address, c: BulkChain, row: Row, next: bigint, onStep?: (t: string) => void): Promise<RevokeOutcome> {
  let calls = editCalls(row, next);
  if (row.kind === "erc20") {
    const direct = await evmClient(c).call({ account: from, to: calls[0].to, data: calls[0].data }).then(() => true, (e) => !isRevert(e));
    if (!direct) calls = editCalls(row, next, true);
  }
  const batch = calls.length > 1 && await walletBatches(w, from, c);
  const plan: BatchPlan = batch ? { mode: "wallet-batch", groups: [calls], signatures: 1 } : { mode: "sequential", groups: calls.map((x) => [x]), signatures: calls.length };
  const results = await sendPlan(w, from, c, plan, onStep);
  if (!results.length || results.some((r) => !r.ok)) {
    // a reset that landed without the new amount leaves the allowance at zero: the re-read below shows what is true
    if (!results.some((r) => r.ok)) return { results, gone: [], changed: [], unchecked: 0, plan };
  }
  onStep?.("checking the chain");
  return { results, plan, ...(await recheck(c, from, [row])) };
}
