#!/usr/bin/env node
// Public, read-only observation. No env/profile reads, wallet interaction, keys, signing or file output.
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(new URL("../../web/package.json", import.meta.url));
const { getAddress, isAddress, keccak256 } = require("viem");
export const ARC_PUBLIC_WALLET_RPC = "https://rpc.blockdaemon.mainnet.arc.io";
const USDC = "0x3600000000000000000000000000000000000000";
const U256 = (1n << 256n) - 1n;
const U64 = (1n << 64n) - 1n;
const METHODS = new Set(["eth_chainId", "eth_getBlockByNumber", "eth_getBalance", "eth_getCode", "eth_getTransactionCount", "eth_call"]);
class ObservationError extends Error {
  constructor(code) { super(code); this.code = code; }
}
function check(condition, code) { if (!condition) throw new ObservationError(code); }
function uint(value, max = U256) {
  check(typeof value === "string" && value.length <= 66 && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value), "invalid-quantity");
  const parsed = BigInt(value); check(parsed <= max, "quantity-out-of-range"); return parsed;
}
function walletAddress(value) {
  check(typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value) && isAddress(value, { strict: true }) && BigInt(value) !== 0n, "invalid-public-address");
  return getAddress(value);
}
function freeze(value) {
  if (value && typeof value === "object") { for (const part of Object.values(value)) freeze(part); Object.freeze(value); }
  return value;
}
function decimal(value, scale) {
  const padded = value.toString().padStart(scale + 1, "0");
  return `${padded.slice(0, -scale)}.${padded.slice(-scale)}`;
}
function validateHead(head, nowSeconds) {
  check(head && typeof head === "object" && !Array.isArray(head), "invalid-head");
  const number = uint(head.number, U64); const timestamp = uint(head.timestamp, U64);
  check(number > 0n && typeof head.hash === "string" && /^0x[0-9a-f]{64}$/i.test(head.hash) && BigInt(head.hash) > 0n, "invalid-head");
  check(Number.isSafeInteger(nowSeconds) && nowSeconds >= 0, "invalid-clock");
  const age = BigInt(nowSeconds) - timestamp;
  check(age >= -30n && age <= 180n, "stale-head");
  return { number, timestamp, hash: head.hash.toLowerCase() };
}

/** The caller must supply a read transport. No partial wallet evidence escapes a failed fence. */
export async function checkArcV3Wallet({ address, rpc, nowSeconds = () => Math.floor(Date.now() / 1000) }) {
  const wallet = walletAddress(address);
  check(typeof rpc === "function" && typeof nowSeconds === "function", "invalid-preflight-options");
  const base = {
    schemaVersion: 1, address: wallet, requiredChainId: 5042,
    status: "unverified", walletStateVerified: false, chainId: null, block: null, wallet: null,
    walletControlVerified: false, ownerPolicyVerified: false, deploymentGasEstimated: false,
    fundingSufficiencyVerified: false, releaseApproved: false, transactionSent: false,
    evidenceScope: "One RPC provider, one pinned fresh block; not proof of control, funding sufficiency or release readiness.",
  };
  let stage = "chain-before";
  try {
    check(uint(await rpc("eth_chainId", []), U64) === 5042n, "wrong-chain");
    stage = "head";
    const head = validateHead(await rpc("eth_getBlockByNumber", ["latest", false]), nowSeconds());
    const tag = `0x${head.number.toString(16)}`;
    stage = "native-balance";
    const native = uint(await rpc("eth_getBalance", [wallet, tag]));
    stage = "usdc-balance";
    const encodedBalance = await rpc("eth_call", [{ to: USDC, data: `0x70a08231${wallet.slice(2).toLowerCase().padStart(64, "0")}` }, tag]);
    check(typeof encodedBalance === "string" && /^0x[0-9a-f]{64}$/i.test(encodedBalance), "invalid-usdc-balance");
    const usdc = BigInt(encodedBalance);
    check(native / 1_000_000_000_000n === usdc, "inconsistent-usdc-representations");
    stage = "wallet-code";
    const code = await rpc("eth_getCode", [wallet, tag]);
    check(typeof code === "string" && code.length <= 49_154 && /^0x(?:[0-9a-f]{2})*$/i.test(code), "invalid-wallet-code");
    // No bytecode does not establish EOA key ownership. EIP-7702 delegation is not a multisig proof.
    const codeKind = code === "0x" ? "no-code" : /^0xef0100[0-9a-f]{40}$/i.test(code) ? "delegated-code" : "contract-code";
    stage = "wallet-nonce";
    const nonce = uint(await rpc("eth_getTransactionCount", [wallet, tag]), U64);
    stage = "block-continuity";
    const checked = validateHead(await rpc("eth_getBlockByNumber", [tag, false]), nowSeconds());
    check(checked.number === head.number && checked.timestamp === head.timestamp && checked.hash === head.hash, "block-changed");
    stage = "chain-after";
    check(uint(await rpc("eth_chainId", []), U64) === 5042n, "wrong-chain");
    // A slow response to the final chain fence must not revive an expired observation.
    validateHead({ number: tag, timestamp: `0x${head.timestamp.toString(16)}`, hash: head.hash }, nowSeconds());
    return freeze({ ...base, status: "observed-not-deployment-ready", walletStateVerified: true, chainId: 5042,
      block: { number: head.number.toString(), timestamp: head.timestamp.toString(), hash: head.hash },
      wallet: { nativeUsdcRaw: native.toString(), nativeUsdc: decimal(native, 18), erc20UsdcRaw: usdc.toString(),
        erc20Usdc: decimal(usdc, 6), sameUnderlyingBalance: true, hasPositiveNativeBalance: native > 0n,
        codeKind, codeHash: keccak256(code), nonce: nonce.toString() }, failure: null });
  } catch (error) {
    return freeze({ ...base, failure: { stage, code: error instanceof ObservationError ? error.code : "read-failed" } });
  }
}

/** Single public endpoint, no fallback, no batch, no overrides. A deadline covers body reads too. */
export function createArcWalletReadRpc(url = ARC_PUBLIC_WALLET_RPC, { fetchImpl = fetch, timeoutMs = 5000, attempts = 1 } = {}) {
  let endpoint;
  try { endpoint = new URL(url); } catch { throw new ObservationError("invalid-public-rpc"); }
  check(endpoint.protocol === "https:" && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash, "invalid-public-rpc");
  check(Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= 10_000 && Number.isInteger(attempts) && attempts >= 1 && attempts <= 2, "invalid-rpc-limits");
  check(typeof fetchImpl === "function", "invalid-fetch");
  let id = 0;
  return async function rpc(method, params) {
    check(METHODS.has(method) && Array.isArray(params), "read-method-refused");
    // Keep this public helper incapable of arbitrary call data or state/block overrides.
    const blockTag = value => typeof value === "string" && /^0x(?:0|[1-9a-f][0-9a-f]*)$/i.test(value);
    if (method === "eth_chainId") check(params.length === 0, "invalid-read-params");
    else if (method === "eth_getBlockByNumber") check(params.length === 2 && (params[0] === "latest" || blockTag(params[0])) && params[1] === false, "invalid-read-params");
    else if (method === "eth_call") {
      const call = params[0];
      check(params.length === 2 && blockTag(params[1]) && call && typeof call === "object" && !Array.isArray(call)
        && Object.keys(call).length === 2 && call.to === USDC && typeof call.data === "string"
        && /^0x70a082310{24}[0-9a-f]{40}$/i.test(call.data), "invalid-read-params");
    } else check(params.length === 2 && walletAddress(params[0]) && blockTag(params[1]), "invalid-read-params");
    for (let attempt = 1; attempt <= attempts; attempt++) {
      const requestId = ++id; const controller = new AbortController(); let timer;
      let response;
      try {
        const task = async () => {
          try { response = await fetchImpl(endpoint.href, { method: "POST", redirect: "error", cache: "no-store", credentials: "omit",
            headers: { "content-type": "application/json", "accept": "application/json", "user-agent": "0xvault-public-wallet-preflight/1" },
            body: JSON.stringify({ jsonrpc: "2.0", id: requestId, method, params }), signal: controller.signal }); }
          catch { throw new ObservationError("transport-failed"); }
          check(!controller.signal.aborted, "read-timeout");
          check(response.ok, `http-${response.status}`);
          check(/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""), "invalid-content-type");
          const declared = response.headers.get("content-length");
          check(declared === null || (/^\d+$/.test(declared) && Number(declared) <= 65_536), "response-too-large");
          check(response.body && typeof response.body.getReader === "function", "invalid-response-body");
          const reader = response.body.getReader(); const chunks = []; let length = 0;
          const cancelReader = () => { void reader.cancel().catch(() => {}); };
          controller.signal.addEventListener("abort", cancelReader, { once: true });
          try {
            for (;;) {
              const { done, value } = await reader.read(); check(!controller.signal.aborted, "read-timeout"); if (done) break;
              length += value.byteLength; check(length <= 65_536, "response-too-large"); chunks.push(value);
            }
          } finally { controller.signal.removeEventListener("abort", cancelReader); cancelReader(); reader.releaseLock(); }
          let envelope;
          try { envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
          catch { throw new ObservationError("invalid-json"); }
          check(envelope && typeof envelope === "object" && !Array.isArray(envelope) && envelope.jsonrpc === "2.0"
            && envelope.id === requestId && Object.hasOwn(envelope, "result") !== Object.hasOwn(envelope, "error"), "invalid-rpc-envelope");
          check(!Object.hasOwn(envelope, "error"), envelope.error?.code === -32005 ? "rpc-rate-limited" : "rpc-error");
          return envelope.result;
        };
        return await Promise.race([task(), new Promise((_, reject) => { timer = setTimeout(() => {
          controller.abort(); reject(new ObservationError("read-timeout"));
        }, timeoutMs); })]);
      } catch (error) {
        const code = error instanceof ObservationError ? error.code : "read-failed";
        if (attempt === attempts || !["transport-failed", "read-timeout", "http-429", "http-502", "http-503", "http-504", "rpc-rate-limited"].includes(code)) throw new ObservationError(code);
      } finally { clearTimeout(timer); controller.abort(); if (response?.body && !response.body.locked) void response.body.cancel().catch(() => {}); }
    }
    throw new ObservationError("read-failed");
  };
}

export function parseArcWalletArgs(args) {
  check(Array.isArray(args) && args.length >= 2 && args.length <= 8 && args.length % 2 === 0, "usage: --address <public-address> [--rpc <public-https-url>] [--timeout-ms <1-10000>] [--attempts <1-2>]");
  const values = {};
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i]; check(["--address", "--rpc", "--timeout-ms", "--attempts"].includes(key) && !Object.hasOwn(values, key), "unknown-or-duplicate-option");
    check(typeof args[i + 1] === "string" && args[i + 1].length <= 512, "invalid-option"); values[key] = args[i + 1];
  }
  const numberOption = (key, fallback) => {
    if (!Object.hasOwn(values, key)) return fallback;
    check(/^[1-9]\d*$/.test(values[key]) && values[key].length <= 5, "invalid-option-number"); return Number(values[key]);
  };
  return { address: walletAddress(values["--address"]), url: values["--rpc"] ?? ARC_PUBLIC_WALLET_RPC,
    timeoutMs: numberOption("--timeout-ms", 5000), attempts: numberOption("--attempts", 1) };
}

export async function runArcWalletPreflight(args, options = {}) {
  const { address, url, timeoutMs, attempts } = parseArcWalletArgs(args);
  return checkArcV3Wallet({ address, rpc: createArcWalletReadRpc(url, { ...options, timeoutMs, attempts }), nowSeconds: options.nowSeconds });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const report = await runArcWalletPreflight(process.argv.slice(2));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`); process.exitCode = report.walletStateVerified ? 0 : 1;
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ status: "unverified", walletStateVerified: false, failure: error instanceof ObservationError ? error.code : "preflight-failed" })}\n`);
    process.exitCode = 1;
  }
}
