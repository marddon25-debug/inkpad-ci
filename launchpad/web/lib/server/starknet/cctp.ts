import "server-only";
import { irisFetch } from "../iris";
import crypto from "node:crypto";
import { CairoByteArray } from "starknet";
import { encodeFunctionData } from "viem";
import { CCTP_V2, FINALITY, IRIS_API, tokenMessengerV2Abi, type CctpLane, type TransferMode } from "../../cctp";
import { CCTP_INTO_LANES } from "../../starknet/bridgeFallback";
import { evmRead, evmRpcs } from "./bridgeRpc";
import { snAddress } from "../../starknet/encode";
import { snCall, snNonce } from "./rpc";

/**
 * Circle CCTP V2 into Starknet (domain 25): USDC is BURNED on the source chain and MINTED as
 * native USDC on Starknet. No bridge fee: "standard" (hard finality, ~15-20 min) is free, "fast"
 * (~20 s) costs Circle's 0-2 bps. The only extra cost is gas: the burn on the source chain, and
 * the mint on Starknet (`receive_message`), which someone must submit: the user's own Starknet
 * wallet (needs a little STRK), or a relayer when one is configured.
 *
 * Everything the wallets sign is built HERE from our own values (Circle's canonical contracts,
 * the user's addresses): nothing from a third-party API ends up in calldata except Circle's
 * attested message, which is checked (domain, recipient) before it is offered for signing.
 */
export const STARKNET_DOMAIN = 25;
export const SN_MESSAGE_TRANSMITTER = "0x02ebb5777b6dd8b26ea11d68fdf1d2c85cd2099335328be845a28c77a8aef183";
export const SN_USDC = "0x033068f6539f8e6e6b131e6b2b814e6c34a5224bc66947c47dab9dfee93b35fb";
const STRK = "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d";
/** STRK the recipient's account needs to submit the mint itself (a mint costs ~0.02-0.1 STRK). */
export const MINT_GAS_STRK = 3n * 10n ** 17n; // 0.3 STRK
const bad = (m: string, status = 400) => Object.assign(new Error(m), { status, expose: true });
const ZERO32 = ("0x" + "0".repeat(64)) as `0x${string}`;

// ── Lanes: which source chains have Starknet registered (read on chain, cached 6 h) ─────────
const laneCache = new Map<number, { at: number; ok: boolean }>();
export { CCTP_INTO_LANES };
export async function cctpLane(chainId: number): Promise<CctpLane | null> {
  const c = CCTP_INTO_LANES.find((x) => x.id === chainId);
  if (!c) return null;
  const hit = laneCache.get(chainId);
  if (hit && Date.now() - hit.at < 6 * 3_600_000) return hit.ok ? c : null;
  const data = encodeFunctionData({ abi: tokenMessengerV2Abi, functionName: "remoteTokenMessengers", args: [STARKNET_DOMAIN] });
  // Several endpoints: one rate-limited public node must not hide a live lane for 6 hours.
  const r = await evmRead<string>(evmRpcs(c.rpc, c.id), "eth_call", [{ to: CCTP_V2.tokenMessenger, data }, "latest"]);
  if (r === undefined) return hit ? (hit.ok ? c : null) : null; // nobody answered: keep the last answer, cache nothing
  const ok = !!r && r !== "0x" && BigInt(r) !== 0n;
  laneCache.set(chainId, { at: Date.now(), ok });
  return ok ? c : null;
}

// ── Circle's fee (bps) per mode, from its own API (cached 60 s) ──────────────────────────────
const feeCache = new Map<number, { at: number; fast: number; standard: number }>();
export async function cctpFees(domain: number): Promise<{ fast: number; standard: number }> {
  const hit = feeCache.get(domain);
  if (hit && Date.now() - hit.at < 60_000) return hit;
  const r = await irisFetch(`${IRIS_API}/v2/burn/USDC/fees/${domain}/${STARKNET_DOMAIN}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(6000) });
  const rows = (await r.json().catch(() => [])) as { finalityThreshold: number; minimumFee: number }[];
  const pick = (t: number) => Number(rows.find((x) => x.finalityThreshold === t)?.minimumFee ?? NaN);
  const v = { at: Date.now(), fast: pick(FINALITY.fast), standard: pick(FINALITY.standard) };
  if (!Number.isFinite(v.fast) || !Number.isFinite(v.standard)) throw bad("Circle's fee service didn't answer - try again", 503);
  feeCache.set(domain, v);
  return v;
}

/** The fee Circle may take, as the burn's maxFee: ceil(amount x bps), +1 unit of headroom. */
export function cctpMaxFee(amount: bigint, bps: number): bigint {
  if (!(bps > 0)) return 0n;
  const scaled = BigInt(Math.ceil(bps * 100)); // bps can be fractional (1.3): work in 1/100 bps
  return (amount * scaled + 999_999n) / 1_000_000n + 1n;
}

/** Starknet address as CCTP's bytes32 mintRecipient: left-padded to 32 bytes (Circle's own rule). */
export const starknetRecipient32 = (starknet: string): `0x${string}` => ("0x" + BigInt(snAddress(starknet)).toString(16).padStart(64, "0")) as `0x${string}`;

/** Can this Starknet account submit its own mint (deployed, holds enough STRK)? */
export async function canSelfMint(starknet: string): Promise<boolean> {
  const a = snAddress(starknet);
  if (!a) return false;
  const [nonce, bal] = await Promise.all([snNonce(a).catch(() => null), snCall(STRK, "balance_of", [a]).catch(() => null)]);
  if (nonce === null || !bal) return false;
  return BigInt(bal[0]) + (BigInt(bal[1] ?? "0x0") << 128n) >= MINT_GAS_STRK;
}
export const relayerConfigured = () => !!(process.env.STARKPAD_CCTP_RELAYER_ADDRESS && process.env.STARKPAD_CCTP_RELAYER_KEY);

/** The burn, built from our own values only: approve(TokenMessengerV2) + depositForBurn(...). */
export function cctpBurnTx(p: { chainId: number; usdc: string; amount: bigint; starknet: string; mode: TransferMode; maxFee: bigint }) {
  if (p.amount <= 0n) throw bad("enter an amount");
  if (p.maxFee >= p.amount) throw bad("the amount is too small for Circle's fee");
  const data = encodeFunctionData({
    abi: tokenMessengerV2Abi,
    functionName: "depositForBurn",
    args: [p.amount, STARKNET_DOMAIN, starknetRecipient32(p.starknet), p.usdc as `0x${string}`, ZERO32, p.maxFee, FINALITY[p.mode]],
  });
  return {
    approval: { token: p.usdc, spender: CCTP_V2.tokenMessenger, amount: String(p.amount) },
    tx: { to: CCTP_V2.tokenMessenger, data, value: "0x0", chainId: p.chainId },
  };
}

// ── Circle's attestation, and the message it covers ───────────────────────────────────────────
/** CCTP V2 header (148 bytes) + BurnMessageV2 body fields we check. */
export function decodeCctpMessage(hex: string) {
  const b = Buffer.from(hex.replace(/^0x/, ""), "hex");
  if (b.length < 148 + 4 + 32 * 7) throw bad("Circle's message is too short");
  const u32 = (o: number) => b.readUInt32BE(o);
  const w = (o: number) => BigInt("0x" + b.subarray(o, o + 32).toString("hex"));
  const body = 148;
  return {
    sourceDomain: u32(4),
    destinationDomain: u32(8),
    nonce: w(12),
    destinationCaller: w(108),
    mintRecipient: w(body + 4 + 32),
    amount: w(body + 4 + 64),
    maxFee: w(body + 4 + 128),
    feeExecuted: w(body + 4 + 160),
    expirationBlock: w(body + 4 + 192),
  };
}

export async function cctpAttestation(domain: number, txHash: string): Promise<{ status: "pending" | "complete"; message?: string; attestation?: string }> {
  if (!/^0x[0-9a-fA-F]{64}$/.test(txHash) || !Number.isInteger(domain) || domain < 0) throw bad("bad transfer");
  const r = await irisFetch(`${IRIS_API}/v2/messages/${domain}?transactionHash=${txHash}`, { cache: "no-store", headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (r.status === 404) return { status: "pending" };
  const j = (await r.json().catch(() => null)) as { messages?: { status?: string; message?: string; attestation?: string }[] } | null;
  const m = j?.messages?.find((x) => x.message && x.message !== "0x" && decodeCctpMessage(x.message).destinationDomain === STARKNET_DOMAIN) ?? j?.messages?.[0];
  if (!m || m.status !== "complete" || !m.message || !m.attestation || m.attestation === "PENDING") return { status: "pending" };
  return { status: "complete", message: m.message, attestation: m.attestation };
}

/** Has Starknet already minted this message? (MessageTransmitterV2.is_nonce_used) */
export async function cctpMinted(nonce: bigint): Promise<boolean> {
  const lo = nonce & ((1n << 128n) - 1n), hi = nonce >> 128n;
  const r = await snCall(SN_MESSAGE_TRANSMITTER, "is_nonce_used", ["0x" + lo.toString(16), "0x" + hi.toString(16)]);
  return BigInt(r[0] ?? "0x0") !== 0n;
}

/**
 * The Starknet mint for a burn, CHECKED: Circle's message must be for Starknet, for THIS
 * recipient, and not minted yet. Anyone may submit it (destinationCaller is 0); it can only ever
 * mint to the recipient sealed in the attested message.
 */
/** A CCTP transfer's identity, normalized ONCE (audit 2026-12-07 LOW-1): the source domain as an integer and the burn
 *  hash lowercased. "6", "06", " 6", 6 are the same domain; "6.0", "6e0", "-6" are refused. The relay's single-flight
 *  key is built from this, so variants of one burn can't each pass it. */
export function cctpTransfer(p: { domain: unknown; tx: unknown }): { domain: number; tx: string } {
  const d = typeof p.domain === "number" ? p.domain : /^\s*\d{1,10}\s*$/.test(String(p.domain ?? "")) ? Number(String(p.domain).trim()) : NaN;
  const tx = String(p.tx ?? "").trim();
  if (!Number.isSafeInteger(d) || d < 0 || d > 0xffffffff || !/^0x[0-9a-fA-F]{64}$/.test(tx)) throw bad("bad transfer");
  return { domain: d, tx: tx.toLowerCase() };
}

export async function cctpMintCall(p: { domain: unknown; tx: unknown; starknet: unknown }) {
  const { domain, tx } = cctpTransfer(p), starknet = snAddress(p.starknet);
  if (!starknet) throw bad("connect your Starknet wallet");
  const a = await cctpAttestation(domain, tx);
  if (a.status !== "complete") return { status: "pending" as const };
  const m = decodeCctpMessage(a.message!);
  if (m.destinationDomain !== STARKNET_DOMAIN) throw bad("that transfer isn't going to Starknet");
  if (m.mintRecipient !== BigInt(starknet)) throw bad("that transfer is for another Starknet address");
  if (await cctpMinted(m.nonce)) return { status: "minted" as const, amount: String(m.amount - m.feeExecuted) };
  const msg = new CairoByteArray(Uint8Array.from(Buffer.from(a.message!.replace(/^0x/, ""), "hex"))).toApiRequest();
  const att = new CairoByteArray(Uint8Array.from(Buffer.from(a.attestation!.replace(/^0x/, ""), "hex"))).toApiRequest();
  const hex = (x: unknown) => "0x" + BigInt(x as string).toString(16);
  return {
    status: "ready" as const,
    amount: String(m.amount - m.feeExecuted),
    nonce: "0x" + m.nonce.toString(16),
    calls: [{ contract_address: snAddress(SN_MESSAGE_TRANSMITTER), entry_point: "receive_message", calldata: [...msg, ...att].map(hex) }],
  };
}

/** The burn for a planned CCTP leg, with Circle's CURRENT fee for this exact amount. */
export async function cctpBurn(p: { chainId: unknown; amount: unknown; starknet: unknown; mode: unknown }) {
  const chainId = Number(p.chainId);
  const lane = await cctpLane(chainId);
  if (!lane) throw bad("Circle CCTP doesn't reach Starknet from that chain");
  const amount = BigInt(String(p.amount ?? "0").replace(/[^\d]/g, "") || "0");
  const starknet = snAddress(p.starknet);
  if (!starknet) throw bad("connect a Starknet wallet (or paste a Starknet address)");
  const mode: TransferMode = p.mode === "standard" ? "standard" : "fast";
  const fees = await cctpFees(lane.domain);
  const maxFee = cctpMaxFee(amount, mode === "fast" ? fees.fast : fees.standard);
  return { ...cctpBurnTx({ chainId, usdc: lane.usdc, amount, starknet, mode, maxFee }), domain: lane.domain, maxFee: String(maxFee) };
}

// ── Optional relayer: STARKPad submits the mint and pays its gas (only when configured) ───────
// Concurrency (2026-10-29 audit): the "not minted yet" check is not atomic and both machines send from one key, so
// two clicks or two machines could each submit the same mint (gas burnt, nonce collisions). Now: one claim per
// transfer (10 min; a repeat gets the first hash), one send at a time across machines, and the hourly cap in KV.
const sendLocal: { chain: Promise<unknown> } = { chain: Promise.resolve() };
export async function cctpRelay(p: { domain: unknown; tx: unknown; starknet: unknown }): Promise<{ hash: string }> {
  if (!relayerConfigured()) throw bad("no relayer here - sign the mint in your Starknet wallet", 400);
  const { kvClaim, kvClaimOwner, kvUnclaim, kvMutate } = await import("@/lib/server/kv");
  const t = cctpTransfer(p);
  const id = `sn-cctp:${t.domain}:${t.tx}`;
  const token = crypto.randomUUID();
  if (!(await kvClaim(id, token, 600))) {
    const owner = await kvClaimOwner(id).catch(() => null);
    if (owner?.startsWith("0x")) return { hash: owner };
    throw bad("this mint is already being submitted", 409);
  }
  let sent = false;
  try {
    const m = await cctpMintCall({ ...t, starknet: p.starknet }); // checks domain, recipient, not minted yet
    if (m.status !== "ready") throw bad(m.status === "minted" ? "already minted" : "Circle hasn't attested this transfer yet", 409);
    const cap = Number(process.env.STARKPAD_CCTP_RELAYER_HOURLY_CAP ?? 120);
    const now = Date.now();
    const ok = await kvMutate<number[], boolean>("sn-cctp-relayed", () => [], (cur) => {
      const recent = cur.filter((t) => now - t < 3_600_000);
      return recent.length >= cap ? { result: false } : { next: [...recent, now], result: true };
    });
    if (!ok) throw bad("the relayer is busy - sign the mint in your Starknet wallet", 503);
    const { Account, RpcProvider } = await import("starknet");
    const { starknetNodes } = await import("./rpc");
    const account = new Account({ provider: new RpcProvider({ nodeUrl: starknetNodes()[0] }), address: process.env.STARKPAD_CCTP_RELAYER_ADDRESS!, signer: process.env.STARKPAD_CCTP_RELAYER_KEY! });
    const run = async () => {
      for (let i = 0; i < 30; i++) {
        if (await kvClaim("sn-cctp-send", token, 30)) {
          try { sent = true; return await account.execute(m.calls.map((c) => ({ contractAddress: c.contract_address, entrypoint: c.entry_point, calldata: c.calldata }))); }
          finally { await kvUnclaim("sn-cctp-send", token); }
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      throw bad("the relayer is busy - try again in a moment", 503);
    };
    const job = sendLocal.chain.then(run, run);
    sendLocal.chain = job.catch(() => {});
    const r = await job;
    // A repeat request for this transfer now answers this hash instead of a second mint.
    await kvUnclaim(id, token);
    await kvClaim(id, r.transaction_hash, 600).catch(() => false);
    return { hash: r.transaction_hash };
  } catch (e) {
    if (!sent) await kvUnclaim(id, token); // nothing went out: let a retry try
    throw e;
  }
}
