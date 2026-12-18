// DEV-ONLY test wallet for local end-to-end runs of the NEAR pages (no browser extension needed).
// It signs with a THROWAWAY TESTNET key given to `next dev` through env vars:
//
//   NEXT_PUBLIC_NEAR_TEST_WALLET=1
//   NEXT_PUBLIC_NEAR_TEST_WALLET_ACCOUNT=<account>.testnet
//   NEXT_PUBLIC_NEAR_TEST_WALLET_KEY=ed25519:<secret>
//
// It is offered only when ALL of these hold, so it cannot exist in a deployed site:
//  - the build is not a production build: the key is read behind a NODE_ENV check that Next
//    inlines, so a production bundle never even contains it;
//  - NEXT_PUBLIC_NEAR_TEST_WALLET is exactly "1";
//  - the page is served from localhost / 127.0.0.1 / [::1];
//  - the chain is a testnet (it refuses to sign for mainnet, whatever the page asks).
// Never commit values for these variables.
import type { NearConfig } from "@/lib/chains";
import type { NearOutcomeLike, NearTx } from "./padNear";
import { bytesToBase64, nearRpc } from "./rpc";

export const NEAR_TEST_WALLET_ID = "pad-test-wallet";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export interface TestWalletEnv {
  nodeEnv: string | undefined;
  flag: string | undefined;
  account: string | undefined;
  key: string | undefined;
}

/** The env as this bundle sees it. In a production build the key and account are `undefined`
 *  literals (dead-code eliminated), whatever was set at build time. */
export function testWalletEnv(): TestWalletEnv {
  // Each read sits directly behind the inlined NODE_ENV comparison, so the minifier drops the
  // value from a production bundle.
  return {
    nodeEnv: process.env.NODE_ENV,
    flag: process.env.NODE_ENV !== "production" ? process.env.NEXT_PUBLIC_NEAR_TEST_WALLET : undefined,
    account: process.env.NODE_ENV !== "production" ? process.env.NEXT_PUBLIC_NEAR_TEST_WALLET_ACCOUNT : undefined,
    key: process.env.NODE_ENV !== "production" ? process.env.NEXT_PUBLIC_NEAR_TEST_WALLET_KEY : undefined,
  };
}

/** Pure gate (tested): enabled only for a non-production build, flag "1", a loopback host, a
 *  testnet account id and an ed25519 secret key. */
export function testWalletAllowed(env: TestWalletEnv, hostname: string | undefined | null): boolean {
  if (env.nodeEnv === "production") return false;
  if (env.flag !== "1") return false;
  if (!hostname || !LOCAL_HOSTS.has(hostname.toLowerCase())) return false;
  if (!env.account || !/^[a-z0-9._-]{2,64}$/.test(env.account) || !(env.account.endsWith(".testnet") || /^[0-9a-f]{64}$/.test(env.account))) return false;
  if (!env.key || !/^ed25519:[1-9A-HJ-NP-Za-km-z]{40,100}$/.test(env.key)) return false;
  return true;
}

/** The test wallet for `cfg`, or null when it must not exist here. */
export function nearTestWallet(cfg: Pick<NearConfig, "mainnet" | "network" | "rpcUrls">): NearTestWallet | null {
  if (cfg.mainnet || cfg.network !== "testnet") return null;
  if (typeof window === "undefined") return null;
  const env = testWalletEnv();
  if (!testWalletAllowed(env, window.location.hostname)) return null;
  return new NearTestWallet(env.account!, env.key!, cfg.rpcUrls);
}

export class NearTestWallet {
  readonly id = NEAR_TEST_WALLET_ID;
  readonly name = "Test wallet (localhost only)";
  readonly accountId: string;
  private readonly secret: string;
  private readonly rpcUrls: readonly string[];
  // (no parameter properties: node's type stripping runs this file in the tests)
  constructor(accountId: string, secret: string, rpcUrls: readonly string[]) {
    this.accountId = accountId;
    this.secret = secret;
    this.rpcUrls = rpcUrls;
  }

  /** Signs `tx` with the throwaway key and waits for it to execute. */
  async signAndSend(tx: NearTx): Promise<NearOutcomeLike> {
    if (typeof window === "undefined" || !LOCAL_HOSTS.has(window.location.hostname.toLowerCase())) throw new Error("test wallet: localhost only");
    const [{ KeyPair, KeyType }, T] = await Promise.all([import("@near-js/crypto"), import("@near-js/transactions")]);
    const kp = KeyPair.fromString(this.secret as `ed25519:${string}`);
    const pub = kp.getPublicKey();
    const ak = await nearRpc<{ nonce: number | string; block_hash: string }>(this.rpcUrls, "query", {
      request_type: "view_access_key", finality: "final", account_id: this.accountId, public_key: pub.toString(),
    });
    const blockHash = bs58Decode(ak.block_hash);
    const actions = tx.actions.map((a) => (a.kind === "transfer" ? T.actionCreators.transfer(a.deposit) : T.actionCreators.functionCall(a.methodName, a.args, a.gas, a.deposit)));
    const t = T.createTransaction(this.accountId, pub, tx.receiverId, BigInt(ak.nonce) + 1n, actions, blockHash);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", t.encode() as BufferSource));
    const sig = kp.sign(digest);
    const signed = new T.SignedTransaction({ transaction: t, signature: new T.Signature({ keyType: KeyType.ED25519, data: sig.signature }) });
    return nearRpc<NearOutcomeLike>(this.rpcUrls, "send_tx", { signed_tx_base64: bytesToBase64(signed.encode()), wait_until: "EXECUTED_OPTIMISTIC" }, 60_000);
  }
}

const B58 = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

/** Base58 (bitcoin alphabet) -> bytes; block hashes are 32 bytes. */
export function bs58Decode(s: string): Uint8Array {
  let n = 0n;
  for (const c of s) {
    const i = B58.indexOf(c);
    if (i < 0) throw new Error("bad base58");
    n = n * 58n + BigInt(i);
  }
  const bytes: number[] = [];
  while (n > 0n) { bytes.unshift(Number(n & 0xffn)); n >>= 8n; }
  for (const c of s) { if (c === "1") bytes.unshift(0); else break; }
  return Uint8Array.from(bytes);
}

