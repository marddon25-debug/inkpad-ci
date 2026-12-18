import "server-only";
import crypto from "node:crypto";
import { decodeEventLog, erc20Abi, getAddress, parseAbiItem } from "viem";
import { kvLoad, kvMutate } from "./kv";
import { PLATFORM_OWNER, verifySignature } from "./verify";
import { clientsFor } from "./client";
import { getToken } from "./read";
import { readStarknetPayment, recipientFor } from "./kycApplications";
import { approvedKol } from "./kol";
import { verifySolana, verifyStarknetTyped } from "./communityVerify";
import { getLaunch } from "./starknet/launches";
import { snCall } from "./starknet/rpc";
import { solanaChain, solanaLive } from "../chains";
import { OTC_FEE_WALLET_SOL } from "../otc/config";
import { TOKEN_2022_PROGRAM, decodeMarket, decodeMint, fromBase64, marketPda } from "../sol/padSol";
import {
  KOL_SUPPLY_ON, familyOfChain, isAddrFor, isTxFor, kolSupplyTypedData, sameAddr, showAddr, solanaMove, txKey, MAX_CAP_BPS, MAX_DEAL_BPS, amountFor, approveMessage, budgetIdOf, budgetMessage, dealActionMessage, dealGate, dealView,
  fitsCap, fresh, ledgerOf, moveOf, nextTranche, normBps, normReason, normHandleSupply, normTerms, normVesting, offerMessage, refundRecordMessage,
  refundRequestMessage, securedIds,
  type BudgetView, type DealAction, type Family, type Move, type SolTokenBalance, type Party, type SupplyBudget, type SupplyDeal, type Vesting,
} from "../kolSupply";

/**
 * KOL supply deals (pure rules: lib/kolSupply.ts).
 *
 * CUSTODY, STATED PLAINLY. There is no escrow contract: deposited supply sits in the platform fee
 * wallet (`recipientFor("evm")`, the same wallet KYC and listing fees go to) and this module keeps
 * the per-token ledger. A minimal on-chain escrow would remove the custody, but it is a new
 * contract per chain to audit and deploy, so v1 is custodial and says so on every surface.
 *
 * NOTHING HERE HOLDS A KEY. A release or a refund is SENT by the operator from the fee wallet and
 * only RECORDED here, after the server reads the transaction's receipt and finds the exact move
 * (right token, out of escrow, to the KOL's payout on file / the creator, the exact amount). A
 * deposit is recorded the same way: from the creator, into escrow. Every tx hash is used once.
 *
 * Who may do what is lib/kolSupply.ts dealGate(); signatures are checked against the token's
 * creator AS THE CHAIN RECORDS IT (deployer), the KOL's own wallet, or PLATFORM_OWNER.
 *
 * THREE FAMILIES. EVM launches, STARKPad launches (Starknet) and UniPad Solana markets. The
 * deployer signs with the token's own chain wallet: personal_sign (EVM), SNIP-12 typed data
 * wrapping the text (Starknet, checked by the account contract), ed25519 over the text (Solana).
 * KOLs (desk-approved EVM wallets) and the owner sign EVM messages; a KOL names a payout address
 * on the token's chain per offer. Escrow: the EVM fee wallet, STARKPad's Starknet fee wallet, the
 * Solana fee wallet. Moves are read from the chain per family: ERC-20 Transfer logs, Starknet
 * Transfer events, Solana token-balance changes.
 */

const KEY = "kol:supply:v1";
const MAX_BUDGETS = 2000;
const MAX_DEALS_PER_BUDGET = 200;
const MAX_LEDGER = 200;

type Store = { budgets: Record<string, SupplyBudget>; deals: Record<string, SupplyDeal>; seen: Record<string, string> };
const empty = (): Store => ({ budgets: {}, deals: {}, seen: {} });
const load = async (): Promise<Store> => {
  const s = await kvLoad<Store>(KEY, empty());
  return { budgets: s.budgets ?? {}, deals: s.deals ?? {}, seen: s.seen ?? {} };
};
const norm = (s: Store) => {
  s.budgets ??= {};
  s.deals ??= {};
  s.seen ??= {};
  return s;
};

const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status, expose: true });
const isAddr = (a: unknown): a is string => isAddrFor("evm", a);
const famOf = (b: SupplyBudget): Family => b.family ?? "evm";
/** The chain an EVM signature (KOL, owner) is checked on: it only picks the node for an ERC-1271
 *  call, and only an EVM chain key has one. */
const evmChain = (b: SupplyBudget) => (famOf(b) === "evm" ? b.chain : null);
const now = () => Math.floor(Date.now() / 1000);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const httpsUrl = (v: unknown) => {
  const s = String(v ?? "").trim().slice(0, 300);
  return /^https:\/\/[^\s<>"]{3,}$/i.test(s) ? s : "";
};

function requireOn() {
  if (!KOL_SUPPLY_ON) throw bad("KOL supply deals are not open yet.", 403);
}
const dealsOf = (s: Store, budgetId: string) => Object.values(s.deals).filter((d) => d.budgetId === budgetId);

function viewOf(s: Store, budgetId: string): BudgetView {
  const b = s.budgets[budgetId];
  if (!b) return { enabled: KOL_SUPPLY_ON, budget: null, deals: [], ledger: null };
  const deals = dealsOf(s, budgetId);
  const sec = securedIds(b, deals);
  return {
    enabled: KOL_SUPPLY_ON,
    budget: b,
    deals: deals.sort((x, y) => y.offeredAt - x.offeredAt).map((d) => dealView(b, d, sec)),
    ledger: ledgerOf(b, deals),
  };
}

// ─── reads ──────────────────────────────────────────────────────────────────────────────────

/** Public: the budget, every deal and the whole ledger. A paid-promotion list nobody can inspect
 *  is not disclosure. */
export async function budgetView(chain: string, token: string): Promise<BudgetView> {
  if (!isAddrFor(familyOfChain(chain), token)) throw bad("bad token address");
  return viewOf(await load(), budgetIdOf(chain, token));
}

/** Every budget with open work for the operator (posts to check, tranches due, refunds to pay). */
export async function operatorQueue(): Promise<BudgetView[]> {
  const s = await load();
  return Object.keys(s.budgets)
    .map((id) => viewOf(s, id))
    .filter((v) => v.deals.some((d) => d.status === "posted" || d.status === "verified") || v.budget!.refunds.some((r) => !r.paidAt))
    .slice(0, 200);
}

/** Budgets taking offers, for approved KOLs on /kol (newest first). */
export async function openBudgets(): Promise<BudgetView[]> {
  const s = await load();
  return Object.values(s.budgets)
    .filter((b) => b.open)
    .sort((x, y) => y.updatedAt - x.updatedAt)
    .slice(0, 100)
    .map((b) => viewOf(s, b.id));
}

// ─── chain reads ────────────────────────────────────────────────────────────────────────────

const TRANSFER = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

async function readEvmMoves(chain: string, txHash: string): Promise<Move[]> {
  const c = clientsFor(chain);
  const rc = await c.publicClient.getTransactionReceipt({ hash: txHash as `0x${string}` }).catch(() => null);
  if (!rc) throw bad("Transaction not found on this network (yet). Wait for it to confirm and retry.", 404);
  if (rc.status !== "success") throw bad("That transaction failed on chain.", 409);
  const out: Move[] = [];
  for (const log of rc.logs) {
    try {
      const ev = decodeEventLog({ abi: [TRANSFER], data: log.data, topics: log.topics });
      const x = ev.args as { from: string; to: string; value: bigint };
      out.push({ token: log.address, from: x.from, to: x.to, value: x.value });
    } catch { /* not a Transfer */ }
  }
  return out;
}

function solCfg(chain: string) {
  const cfg = solanaChain(chain);
  if (!cfg || !solanaLive(cfg)) throw bad("The UniPad Solana program is not live on that network.", 404);
  return cfg;
}

async function solRpc<T>(chain: string, method: string, params: unknown[]): Promise<T> {
  const r = await fetch(solCfg(chain).rpcUrl, {
    method: "POST", headers: { "content-type": "application/json" }, cache: "no-store",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }), signal: AbortSignal.timeout(10_000),
  }).catch(() => null);
  const j = r?.ok ? await r.json().catch(() => null) : null;
  if (!j || j.error) throw bad("Could not reach Solana. Try again in a minute.", 503);
  return j.result as T;
}

async function solAccount(chain: string, address: string): Promise<{ owner: string; data: Uint8Array } | null> {
  const v = await solRpc<{ value: { owner: string; data: [string, string] } | null }>(chain, "getAccountInfo", [address, { encoding: "base64", commitment: "confirmed" }]);
  return v?.value ? { owner: v.value.owner, data: fromBase64(v.value.data[0]) } : null;
}

/** What moved between two wallets in `b.token`, per family: `left` out of `from`, `received` by `to`. */
async function moved(b: SupplyBudget, txHash: string, from: string, to: string): Promise<{ left: bigint; received: bigint }> {
  const f = famOf(b);
  if (f === "evm") return moveOf(await readEvmMoves(b.chain, txHash), b.token, from, to, "evm");
  if (f === "starknet") {
    const p = await readStarknetPayment(txHash);
    if (!p.succeeded) throw bad("That transaction failed on chain.", 409);
    return moveOf(p.transfers.map((t) => ({ token: t.token, from: t.from, to: t.to, value: t.value })), b.token, from, to, "starknet");
  }
  type SolTx = { meta: { err: unknown; preTokenBalances?: SolTokenBalance[]; postTokenBalances?: SolTokenBalance[] } | null } | null;
  const tx = await solRpc<SolTx>(b.chain, "getTransaction", [txHash, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
  if (!tx?.meta) throw bad("Transaction not found on Solana (yet). Wait for it to confirm and retry.", 404);
  if (tx.meta.err) throw bad("That transaction failed on chain.", 409);
  return solanaMove(tx.meta.preTokenBalances ?? [], tx.meta.postTokenBalances ?? [], b.token, from, to);
}

type Facts = { token: string; creator: string; symbol: string; decimals: number; totalSupply: string };

async function tokenFacts(chain: string, f: Family, token: string): Promise<Facts> {
  const supplyErr = () => bad("Could not read the token's supply. Try again in a minute.", 503);
  let out: Facts;
  if (f === "starknet") {
    const l = await getLaunch(token);
    if (!l) throw bad("That token is not a STARKPad launch.", 404);
    const [dec, sup] = await Promise.all([
      snCall(l.token, "decimals"),
      snCall(l.token, "total_supply").catch(() => snCall(l.token, "totalSupply")),
    ]).catch(() => {
      throw supplyErr();
    });
    const supply = BigInt(sup[0]) + (sup.length > 1 ? BigInt(sup[1]) << 128n : 0n); // u256 = low, high
    out = { token: showAddr("starknet", l.token), creator: showAddr("starknet", l.creator), symbol: l.symbol.slice(0, 32), decimals: Number(BigInt(dec[0])), totalSupply: supply.toString() };
  } else if (f === "solana") {
    const cfg = solCfg(chain);
    const [m, mint] = await Promise.all([solAccount(chain, await marketPda(cfg.programId as never, token as never)), solAccount(chain, token)]).catch(() => {
      throw supplyErr();
    });
    // Same checks as the market page (lib/sol/padSol.ts readMarketView).
    if (!m || !mint || m.owner !== cfg.programId || mint.owner !== TOKEN_2022_PROGRAM) throw bad("That token is not a UniPad Solana launch.", 404);
    const market = decodeMarket(m.data);
    if (String(market.mint) !== token) throw bad("That market does not belong to this token.", 409);
    const mi = decodeMint(mint.data);
    out = { token, creator: String(market.creator), symbol: (mi.metadata?.symbol || "TOKEN").slice(0, 32), decimals: mi.decimals, totalSupply: mi.supply.toString() };
  } else {
    const t = await getToken(chain, token);
    if (!t) throw bad("That token is not a launch on this network.", 404);
    const c = clientsFor(chain);
    const addr = getAddress(t.address) as `0x${string}`;
    const [decimals, supply] = await Promise.all([
      c.publicClient.readContract({ address: addr, abi: erc20Abi, functionName: "decimals" }),
      c.publicClient.readContract({ address: addr, abi: erc20Abi, functionName: "totalSupply" }),
    ]).catch(() => {
      throw supplyErr();
    });
    out = { token: addr, creator: getAddress(t.creator), symbol: t.symbol.slice(0, 32), decimals: Number(decimals), totalSupply: supply.toString() };
  }
  if (!(BigInt(out.totalSupply) > 0n)) throw bad("The token reports no supply.", 409);
  return out;
}

/** The escrow wallet per family (missing = closed there). */
function escrowFor(f: Family): string {
  if (f === "solana") {
    const raw = (process.env.KOL_ESCROW_SOLANA || OTC_FEE_WALLET_SOL).trim();
    return isAddrFor("solana", raw) ? raw : "";
  }
  const w = recipientFor(f);
  return w && isAddrFor(f, w) ? showAddr(f, w) : "";
}

/** The deployer's signature over `text`, in the token's own wallet family. */
async function deployerSigned(b: { family: Family; chain: string; creator: string }, text: string, signature: unknown): Promise<boolean> {
  if (b.family === "evm") return verifySignature(b.creator, text, signature, b.chain);
  if (b.family === "solana") {
    try {
      return verifySolana(b.creator, text, signature);
    } catch {
      return false;
    }
  }
  const r = await verifyStarknetTyped(b.creator, kolSupplyTypedData(text), signature);
  if (r === "unreachable") throw bad("No Starknet node answered to check the signature. Try again in a minute.", 503);
  return r;
}

// ─── creator: the budget ────────────────────────────────────────────────────────────────────

/** Set or update the budget. Signed by the deployer; the signature carries every number. */
export async function setBudget(b: {
  chain: unknown; token: unknown; perDealBps: unknown; capBps: unknown; vesting: unknown; open: unknown; issuedAt: unknown; signature: unknown;
}) {
  requireOn();
  const chain = String(b.chain ?? "").slice(0, 40);
  const family = familyOfChain(chain);
  if (!isAddrFor(family, b.token)) throw bad("bad token address");
  const perDealBps = normBps(b.perDealBps, MAX_DEAL_BPS);
  const capBps = normBps(b.capBps, MAX_CAP_BPS);
  if (!perDealBps) throw bad(`per-deal share must be 0.01% to ${MAX_DEAL_BPS / 100}% of supply`);
  if (!capBps) throw bad(`the total cap must be 0.01% to ${MAX_CAP_BPS / 100}% of supply`);
  if (perDealBps > capBps) throw bad("one deal cannot be larger than the total cap");
  const vesting: Vesting = normVesting(b.vesting as Partial<Vesting>);
  const open = b.open !== false;
  const issuedAt = Math.floor(Number(b.issuedAt));
  if (!fresh(issuedAt, now())) throw bad("That signature has expired. Sign again.", 403);

  const t = await tokenFacts(chain, family, String(b.token));
  const ok = await deployerSigned({ family, chain, creator: t.creator }, budgetMessage({ chain, token: t.token, perDealBps, capBps, vesting, open, issuedAt }), b.signature);
  if (!ok) throw bad("The budget must be signed by the token's deployer wallet.", 403);
  const escrow = escrowFor(family);
  if (!escrow) throw bad("KOL supply deals are closed on this deployment: no platform wallet is configured.", 503);

  const id = budgetIdOf(chain, t.token);
  const at = now();
  return kvMutate<Store, BudgetView>(KEY, empty, (raw) => {
    const s = norm(raw);
    const cur = s.budgets[id];
    if (cur && issuedAt <= cur.issuedAt) throw bad("A newer budget signature is already on file.", 409);
    if (!cur && Object.keys(s.budgets).length >= MAX_BUDGETS) throw bad("The budget board is full. Try again later.", 507);
    if (cur) {
      const deals = dealsOf(s, id);
      if (BigInt(ledgerOf(cur, deals).committed) > amountFor(cur.totalSupply, capBps)) throw bad("The cap cannot go below what is already committed to KOLs.", 409);
      Object.assign(cur, { perDealBps, capBps, vesting, open, issuedAt, updatedAt: at });
    } else {
      s.budgets[id] = {
        id, chain, family, token: t.token, symbol: t.symbol, decimals: t.decimals, totalSupply: t.totalSupply, creator: t.creator, escrow,
        perDealBps, capBps, vesting, open, issuedAt, createdAt: at, updatedAt: at, deposits: [], refunds: [],
      };
    }
    return { next: s, result: viewOf(s, id) };
  });
}

/** Record a deposit: anyone may submit the hash, the chain decides. Only a transfer FROM the
 *  deployer INTO escrow of THIS token counts, and only what escrow received. */
export async function recordDeposit(b: { chain: unknown; token: unknown; txHash: unknown }) {
  requireOn();
  const chain = String(b.chain ?? "");
  const family = familyOfChain(chain);
  if (!isAddrFor(family, b.token)) throw bad("bad token address");
  if (!isTxFor(family, b.txHash)) throw bad("Bad transaction hash.");
  const id = budgetIdOf(chain, String(b.token));
  const budget = (await load()).budgets[id];
  if (!budget) throw bad("Set a budget before depositing.", 404);
  const { received } = await moved(budget, b.txHash, budget.creator, budget.escrow);
  if (!(received > 0n)) throw bad(`That transaction moves no ${budget.symbol} from the deployer wallet to the escrow wallet.`, 402);
  const tx = txKey(family, b.txHash);
  return kvMutate<Store, BudgetView>(KEY, empty, (raw) => {
    const s = norm(raw);
    const cur = s.budgets[id];
    if (!cur) throw bad("budget not found", 404);
    if (s.seen[tx]) throw bad("That transaction is already recorded.", 409);
    if (cur.deposits.length >= MAX_LEDGER) throw bad("Too many deposits on this budget.", 507);
    cur.deposits.push({ txHash: tx, amount: received.toString(), at: now() });
    s.seen[tx] = `deposit:${id}`;
    return { next: s, result: viewOf(s, id) };
  });
}

/** Ask for unspent escrow back. Deployer-signed; capped at what is refundable now. */
export async function requestRefund(b: { budgetId: unknown; amount: unknown; issuedAt: unknown; signature: unknown }) {
  requireOn();
  const id = String(b.budgetId ?? "");
  const amount = /^\d{1,78}$/.test(String(b.amount ?? "")) ? BigInt(String(b.amount)) : 0n;
  if (!(amount > 0n)) throw bad("amount must be above zero");
  const issuedAt = Math.floor(Number(b.issuedAt));
  if (!fresh(issuedAt, now())) throw bad("That signature has expired. Sign again.", 403);
  const known = (await load()).budgets[id];
  if (!known) throw bad("budget not found", 404);
  if (!(await deployerSigned({ family: famOf(known), chain: known.chain, creator: known.creator }, refundRequestMessage(id, amount.toString(), issuedAt), b.signature))) {
    throw bad("A refund must be requested by the deployer wallet.", 403);
  }
  const rid = `${id}:${issuedAt}`;
  return kvMutate<Store, BudgetView>(KEY, empty, (raw) => {
    const s = norm(raw);
    const cur = s.budgets[id];
    if (!cur) throw bad("budget not found", 404);
    if (cur.refunds.some((r) => r.id === rid)) throw bad("That request is already on file.", 409);
    if (amount > BigInt(ledgerOf(cur, dealsOf(s, id)).refundable)) throw bad("That is more than the unspent, uncommitted escrow.", 409);
    if (cur.refunds.length >= MAX_LEDGER) throw bad("Too many refunds on this budget.", 507);
    cur.refunds.push({ id: rid, amount: amount.toString(), requestedAt: now() });
    return { next: s, result: viewOf(s, id) };
  });
}

// ─── KOL: the offer ─────────────────────────────────────────────────────────────────────────

export async function offer(b: { budgetId: unknown; kol: unknown; payout?: unknown; handle: unknown; bps: unknown; terms: unknown; issuedAt: unknown; signature: unknown }) {
  requireOn();
  const id = String(b.budgetId ?? "");
  if (!isAddr(b.kol)) throw bad("bad wallet");
  const kol = getAddress(b.kol);
  const handle = normHandleSupply(b.handle);
  const terms = normTerms(b.terms);
  const issuedAt = Math.floor(Number(b.issuedAt));
  if (handle.length < 2) throw bad("handle required");
  if (terms.length < 10) throw bad("Say what you will post, where and when (terms).");
  if (!fresh(issuedAt, now())) throw bad("That signature has expired. Sign again.", 403);
  const known = (await load()).budgets[id];
  if (!known) throw bad("budget not found", 404);
  if (!known.open) throw bad("This budget is not taking offers.", 409);
  const bps = normBps(b.bps, known.perDealBps);
  if (!bps) throw bad(`Offer between 0.01% and ${known.perDealBps / 100}% of supply.`);
  const app = await approvedKol(kol);
  if (!app) throw bad("Only KOLs approved on the UniPad KOL desk can offer. Apply at /kol/apply.", 403);
  const f = famOf(known);
  // EVM: the payout on file at the desk. Starknet/Solana: the KOL names one on the token's chain.
  const payout = f === "evm" ? getAddress(app.payout) : isAddrFor(f, b.payout) ? showAddr(f, b.payout) : "";
  if (!payout) throw bad(`Give a ${f === "solana" ? "Solana" : "Starknet"} address to be paid at.`);
  if ((f === "evm" && same(kol, known.creator)) || sameAddr(f, payout, known.creator) || sameAddr(f, payout, known.escrow)) {
    throw bad("The deployer cannot pay themselves through this.", 409);
  }
  if (!(await verifySignature(kol, offerMessage({ budgetId: id, kol, payout, handle, bps, terms, issuedAt }), b.signature, evmChain(known)))) {
    throw bad("The offer must be signed by the KOL wallet.", 403);
  }
  const dealId = crypto.randomUUID();
  const sigKey = `offer:${id}:${kol.toLowerCase()}:${issuedAt}`;
  return kvMutate<Store, BudgetView>(KEY, empty, (raw) => {
    const s = norm(raw);
    const cur = s.budgets[id];
    if (!cur || !cur.open) throw bad("This budget is not taking offers.", 409);
    if (s.seen[sigKey]) throw bad("That offer is already on file.", 409);
    const deals = dealsOf(s, id);
    if (deals.length >= MAX_DEALS_PER_BUDGET) throw bad("This budget has too many deals.", 507);
    if (deals.some((d) => same(d.kol, kol) && (d.status === "offered" || d.status === "approved" || d.status === "posted"))) {
      throw bad("You already have an open deal on this token.", 409);
    }
    const amount = amountFor(cur.totalSupply, bps);
    if (!fitsCap(cur, deals, amount)) throw bad("That share no longer fits under the creator's total cap.", 409);
    s.deals[dealId] = {
      id: dealId, budgetId: id, kol, handle, payout, bps, amount: amount.toString(), terms,
      vesting: { ...cur.vesting }, status: "offered", offeredAt: now(), releases: [],
    };
    s.seen[sigKey] = dealId;
    return { next: s, result: viewOf(s, id) };
  });
}

// ─── deal actions (deployer / KOL / owner) ──────────────────────────────────────────────────

/**
 * Every deal transition. The signer's role is derived (deployer = budget creator, kol = deal
 * wallet, owner = PLATFORM_OWNER), the gate runs before the signature check and again inside the
 * atomic write, and the signed bytes bind the deal and the detail.
 */
export async function dealAct(b: { id: unknown; action: unknown; signer: unknown; signature: unknown; detail?: unknown }) {
  requireOn();
  const id = String(b.id ?? "").slice(0, 64);
  const action = String(b.action ?? "") as DealAction;
  if (typeof b.signer !== "string" || b.signer.length > 100) throw bad("bad signer");
  const signer = b.signer.trim();
  const s0 = await load();
  const deal = s0.deals[id];
  if (!deal) throw bad("deal not found", 404);
  const budget = s0.budgets[deal.budgetId];
  if (!budget) throw bad("budget not found", 404);

  // The role the action needs, if the signer holds it (one wallet can hold two, e.g. the owner
  // launching their own token).
  const f = famOf(budget);
  const evmSigner = isAddr(signer);
  const roles: Party[] = [
    ...(isAddrFor(f, signer) && sameAddr(f, signer, budget.creator) ? (["deployer"] as const) : []),
    ...(evmSigner && same(signer, deal.kol) ? (["kol"] as const) : []),
    ...(evmSigner && same(signer, PLATFORM_OWNER) ? (["owner"] as const) : []),
  ];
  const wants: Party[] = action === "approve" || action === "decline" ? ["deployer"] : action === "withdraw" || action === "post" ? ["kol"] : action === "cancel" ? ["deployer", "owner"] : ["owner"];
  const by: Party | null = wants.find((r) => roles.includes(r)) ?? roles[0] ?? null;
  if (!by) throw bad("not a party to this deal", 403);
  const pre = dealGate(deal, action, by);
  if (pre) throw bad(pre, 409);

  // What the signature must cover, per action.
  let detail = "";
  let move: { txHash: string; amount: bigint } | null = null;
  if (action === "post") {
    detail = httpsUrl(b.detail);
    if (!detail) throw bad("Paste the https link to your post.");
    if (!securedIds(budget, dealsOf(s0, budget.id)).has(id)) throw bad("Escrow does not cover this deal yet. Wait for the creator's deposit before posting.", 409);
  } else if (action === "reject" || action === "cancel" || action === "decline") {
    detail = normReason(b.detail);
    if (action === "reject" && detail.length < 3) throw bad("Give the KOL a reason.");
  } else if (action === "verify") {
    detail = deal.post?.url ?? "";
  } else if (action === "release") {
    if (!isTxFor(f, b.detail)) throw bad("Paste the release transaction hash.");
    detail = txKey(f, b.detail);
    const t = nextTranche(deal, now());
    if (t.error) throw bad(t.error, 409);
    const { left, received } = await moved(budget, b.detail, budget.escrow, deal.payout);
    if (left !== t.amount) throw bad(`That transaction moves ${left} raw out of escrow; tranche ${t.index + 1} is exactly ${t.amount}.`, 402);
    if (!(received > 0n)) throw bad("That transaction does not pay the KOL's payout address on file.", 402);
    move = { txHash: detail, amount: left };
  }

  const message = action === "approve" ? approveMessage(deal, budget.symbol) : dealActionMessage(action as Exclude<DealAction, "approve">, id, detail);
  const signed = by === "deployer"
    ? await deployerSigned({ family: f, chain: budget.chain, creator: budget.creator }, message, b.signature)
    : await verifySignature(getAddress(signer), message, b.signature, evmChain(budget));
  if (!signed) throw bad("That signature does not match the signer.", 403);

  const at = now();
  return kvMutate<Store, BudgetView>(KEY, empty, (raw) => {
    const s = norm(raw);
    const cur = s.deals[id];
    const bud = s.budgets[deal.budgetId];
    if (!cur || !bud) throw bad("deal not found", 404);
    const gate = dealGate(cur, action, by);
    if (gate) throw bad(gate, 409);
    switch (action) {
      case "approve":
        if (!fitsCap(bud, dealsOf(s, bud.id), BigInt(cur.amount))) throw bad("Approving this would exceed the total cap.", 409);
        cur.status = "approved";
        cur.approvedAt = at;
        cur.approvalSig = typeof b.signature === "string" ? b.signature : JSON.stringify(b.signature).slice(0, 2000);
        break;
      case "decline":
      case "withdraw":
        cur.status = action === "decline" ? "declined" : "withdrawn";
        cur.reason = detail || undefined;
        cur.closedAt = at;
        break;
      case "post":
        if (!securedIds(bud, dealsOf(s, bud.id)).has(id)) throw bad("Escrow does not cover this deal yet.", 409);
        cur.post = { url: detail, at };
        cur.status = "posted";
        break;
      case "verify":
        cur.status = "verified";
        cur.verifiedAt = at;
        break;
      case "reject":
      case "cancel":
        cur.status = action === "reject" ? "rejected" : "cancelled";
        cur.reason = detail || undefined;
        cur.closedAt = at;
        break;
      case "release": {
        if (s.seen[move!.txHash]) throw bad("That transaction is already recorded.", 409);
        const t = nextTranche(cur, at);
        if (t.error || t.amount !== move!.amount) throw bad(t.error || "tranche changed, retry", 409);
        if (BigInt(ledgerOf(bud, dealsOf(s, bud.id)).balance) < t.amount) throw bad("The ledger shows less in escrow than this tranche.", 409);
        cur.releases.push({ txHash: move!.txHash, amount: move!.amount.toString(), at });
        s.seen[move!.txHash] = `release:${id}`;
        if (cur.releases.length >= cur.vesting.tranches) {
          cur.status = "paid";
          cur.closedAt = at;
        }
        break;
      }
    }
    return { next: s, result: viewOf(s, bud.id) };
  });
}

/** Owner: record a refund the operator sent from escrow back to the deployer. */
export async function recordRefund(b: { budgetId: unknown; refundId: unknown; txHash: unknown; owner: unknown; signature: unknown }) {
  requireOn();
  const id = String(b.budgetId ?? "");
  const rid = String(b.refundId ?? "");
  if (!isAddr(b.owner) || !same(b.owner, PLATFORM_OWNER)) throw bad("Only the platform owner can do this.", 403);
  const known = (await load()).budgets[id];
  const req = known?.refunds.find((r) => r.id === rid);
  if (!known || !req) throw bad("refund request not found", 404);
  const f = famOf(known);
  if (!isTxFor(f, b.txHash)) throw bad("Bad transaction hash.");
  const tx = txKey(f, b.txHash);
  if (req.paidAt) throw bad("That refund is already paid.", 409);
  if (!(await verifySignature(PLATFORM_OWNER, refundRecordMessage(id, rid, tx), b.signature, evmChain(known)))) throw bad("That signature is not the platform owner's.", 403);
  const { left, received } = await moved(known, String(b.txHash), known.escrow, known.creator);
  if (left !== BigInt(req.amount)) throw bad(`That transaction moves ${left} raw out of escrow; the request is exactly ${req.amount}.`, 402);
  if (!(received > 0n)) throw bad("That transaction does not pay the deployer wallet.", 402);
  return kvMutate<Store, BudgetView>(KEY, empty, (raw) => {
    const s = norm(raw);
    const r = s.budgets[id]?.refunds.find((x) => x.id === rid);
    if (!r) throw bad("refund request not found", 404);
    if (r.paidAt) throw bad("That refund is already paid.", 409);
    if (s.seen[tx]) throw bad("That transaction is already recorded.", 409);
    r.txHash = tx;
    r.paidAt = now();
    s.seen[tx] = `refund:${id}`;
    return { next: s, result: viewOf(s, id) };
  });
}

export const ownerAddress = () => PLATFORM_OWNER;
