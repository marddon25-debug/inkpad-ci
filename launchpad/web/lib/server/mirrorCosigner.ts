// The second signer (launchpad/cosigner, its own Fly app and key): every instant voucher is valid on chain only with
// BOTH the app server's signature and the cosigner's (MirrorQuorum, 2 of 2). The cosigner re-reads the chains itself
// and signs only what it verified; this asks it and combines the two signatures the way MirrorQuorum.check wants them
// (65 bytes each, signers in ascending address order).
import { createHmac } from "node:crypto";
import { getAddress, type Address, type Hex } from "viem";
import { FastError } from "@/lib/server/mirrorFast";

const URL_ = (process.env.MIRROR_COSIGNER_URL || "https://unipad-mirror-cosigner.fly.dev").replace(/\/$/, "");

export async function ask<T>(path: string, body: unknown): Promise<T> {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 12_000);
  try {
    const secret = process.env.COSIGNER_HMAC || "";
    if (secret.length < 32) throw new FastError("Instant trading is paused (cosigner not configured): nothing is lost.", 503);
    const raw = JSON.stringify(body, (_, v) => (typeof v === "bigint" ? v.toString() : v));
    // only this server may ask the cosigner (audit F3): an HMAC of the exact body
    const mac = createHmac("sha256", secret).update(`${path}\n${raw}`).digest("hex"); // path + exact body
    const r = await fetch(`${URL_}${path}`, { method: "POST", headers: { "content-type": "application/json", "x-cosign": mac }, body: raw, signal: ctl.signal, cache: "no-store" });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new FastError(`The cosigner refused: ${j.error ?? r.status}`, r.status === 400 ? 409 : 503);
    return j as T;
  } catch (e) {
    if (e instanceof FastError) throw e;
    throw new FastError("The cosigner is unreachable right now: instant delivery is paused, nothing is lost.", 503);
  } finally {
    clearTimeout(t);
  }
}

export interface CoVoucher { token: Address; to: Address; amount: string; depositId: string; deadline: string; signer: Address; hubSig: Hex; arcTo?: Address; ref?: Address; courierSig?: Hex }
export const cosignDeposit = (rhTx: Hex, deadline: bigint, depositId?: bigint) =>
  ask<{ vouchers: CoVoucher[] }>("/v1/deposit", { rhTx, deadline, depositId }).then((r) => r.vouchers);

/** v6: the cosigner reads the queue router's Executed events + the vault deposit itself and signs the batch courier
 *  voucher (these legs, this total) and the hub voucher (the whole deposit, to the batch courier). */
export interface CoBatch { signer: Address; token: Address; depositId: string; total: string; legs: { buyId: string; to: Address; ref: Address; amount: string }[]; courierSig: Hex; hubSig: Hex }
export const cosignBatch = (rhTx: Hex, depositId: bigint, deadline: bigint) => ask<CoBatch>("/v1/batch", { rhTx, depositId, deadline });

/** The cosigner builds the sale itself (audit F2): its own Kyber route, minimum and Relay payout to the burner. */
/** relayId: Relay's deposit id (passed to the depository, spent once); requestId: what Relay's status API answers to. */
export interface CoSale { signer: Address; relayId: Hex; requestId?: Hex; payee: Address; amount: string; underlying: Address; swap: Hex; swapHash: Hex; minUsdg: string; releaseSig: Hex; sellSig: Hex }
export const cosignSell = (p: { arcTx: Hex; nonce: bigint; deadline: bigint }) => ask<CoSale>("/v1/sell", p);

/** Two signatures over the same digest, in the order MirrorQuorum.check reads them. */
export function quorumSig(a: { signer: Address; sig: Hex }, b: { signer: Address; sig: Hex }): Hex {
  if (getAddress(a.signer) === getAddress(b.signer)) throw new FastError("Both signatures are from one key.", 500);
  const [x, y] = BigInt(a.signer) < BigInt(b.signer) ? [a, b] : [b, a];
  return `0x${x.sig.slice(2)}${y.sig.slice(2)}` as Hex;
}

/** One run at a time per deposit / burn on this server (a second concurrent call waits for the first's outcome). */
const running = new Map<string, Promise<unknown>>();
export function once<T>(key: string, f: () => Promise<T>): Promise<T> {
  const cur = running.get(key) as Promise<T> | undefined;
  if (cur) return cur;
  const p = f().finally(() => running.delete(key));
  running.set(key, p);
  return p;
}
