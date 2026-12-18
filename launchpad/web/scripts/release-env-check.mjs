#!/usr/bin/env node
// Read-only deployment diagnostics. Never import the app: importing a server module
// can initialize a signing client or background relayer. No environment values,
// credential-bearing URLs or provider error bodies are included in the report.
import { readFileSync } from "node:fs";
import { parseEnv } from "node:util";
import { pathToFileURL } from "node:url";

const clean = value => typeof value === "string" ? value.trim() : "";
const check = (id, status, detail) => ({ id, status, detail });
const fail = id => check(id, "fail", "The provider did not return the expected response. Check connectivity, credentials and permissions privately.");
function httpsEndpoint(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password && !url.hash;
  } catch { return false; }
}

/** Config validation is offline by default. --probe adds only Redis PING/EVAL of
 * a constant and Ethereum eth_chainId/eth_blockNumber: no database key or wallet
 * state is read or written, and no transaction is simulated or submitted. */
export async function checkReleaseEnvironment(env, { probe = false, fetcher = fetch } = {}) {
  const checks = [];
  const exposed = Object.keys(env).filter(name => /^NEXT_PUBLIC_/.test(name)
    && /PRIVATE_KEY|SECRET|PASSWORD|API_KEY|BEARER|KV.*TOKEN/.test(name) && clean(env[name]));
  checks.push(check("public-secrets", exposed.length ? "fail" : "pass", exposed.length
    ? "Secret-shaped NEXT_PUBLIC variables are set. Move credentials to server-only configuration before building."
    : "No secret-shaped public environment variable names detected; this is not a compiled-bundle secret scan."));

  const project = clean(env.NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID);
  checks.push(check("walletconnect", /^[0-9a-f]{32}$/i.test(project) ? "pass" : "fail",
    /^[0-9a-f]{32}$/i.test(project)
      ? "Project ID has the expected shape. Reown origin allowlisting and a real mobile connection still need verification."
      : "Set a valid NEXT_PUBLIC_WALLETCONNECT_PROJECT_ID for mobile QR connections; injected extension wallets are separate."));

  const kvUrl = clean(env.KV_REST_API_URL), kvToken = clean(env.KV_REST_API_TOKEN);
  const kvConfigured = httpsEndpoint(kvUrl) && !!kvToken && !/[\r\n]/.test(kvToken);
  checks.push(check("kv-config", kvConfigured ? "pass" : "fail", kvConfigured
    ? "Shared KV endpoint and token are configured; configuration alone does not prove durability."
    : "Set KV_REST_API_URL to an HTTPS endpoint and KV_REST_API_TOKEN to its server-only token. Production saves and automatic bridge minting remain disabled without valid shared storage."));

  const rpc = clean(env.ARC_READ_RPC_URL ?? env.SERVER_RPC_ARC_MAINNET) || "https://rpc.mainnet.arc.io";
  const rpcConfigured = httpsEndpoint(rpc);
  checks.push(check("arc-rpc-config", rpcConfigured ? "pass" : "fail", rpcConfigured
    ? "Arc bridge read endpoint has a valid HTTPS configuration."
    : "ARC_READ_RPC_URL or SERVER_RPC_ARC_MAINNET is not a valid HTTPS endpoint."));

  const post = async (url, body, headers = {}) => {
    const response = await fetcher(url, { method: "POST", headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body), redirect: "error", credentials: "omit", cache: "no-store", signal: AbortSignal.timeout(8000) });
    if (!response.ok) throw new Error("provider response rejected");
    const result = await response.json();
    if (!result || typeof result !== "object" || Array.isArray(result) || Object.hasOwn(result, "error") || !Object.hasOwn(result, "result")) {
      throw new Error("provider envelope rejected");
    }
    return result;
  };
  if (probe && kvConfigured) {
    for (const [id, command, expected, detail] of [
      ["kv-ping", ["PING"], "PONG", "KV authenticated and answered PING."],
      ["kv-eval", ["EVAL", "return 1", 0], 1, "KV permits constant EVAL. No keys were touched; write permissions, persistence and concurrency are not proven by this probe."],
    ]) {
      try {
        const body = await post(kvUrl, command, { authorization: `Bearer ${kvToken}` });
        checks.push(body.result === expected ? check(id, "pass", detail) : fail(id));
      } catch { checks.push(fail(id)); }
    }
  }
  if (probe && rpcConfigured) {
    try {
      const identity = await post(rpc, { jsonrpc: "2.0", id: 1, method: "eth_chainId", params: [] });
      if (identity.jsonrpc !== "2.0" || identity.id !== 1 || typeof identity.result !== "string"
        || !/^0x[0-9a-f]+$/i.test(identity.result) || BigInt(identity.result) !== 5042n) {
        checks.push(check("arc-identity", "fail", "The configured endpoint did not prove Arc mainnet chain ID 5042. No further RPC calls were made."));
      } else {
        checks.push(check("arc-identity", "pass", "The configured RPC reports Arc mainnet chain ID 5042."));
        const head = await post(rpc, { jsonrpc: "2.0", id: 2, method: "eth_blockNumber", params: [] });
        const valid = head.jsonrpc === "2.0" && head.id === 2 && typeof head.result === "string" && /^0x[0-9a-f]+$/i.test(head.result) && BigInt(head.result) > 0n;
        checks.push(check("arc-head", valid ? "pass" : "fail", valid
          ? "The RPC answered with a nonzero head. Freshness, archive capability and broadcasting still require separate verification."
          : "The RPC did not return a valid nonzero block height."));
      }
    } catch { checks.push(fail("arc-rpc")); }
  }
  return {
    scope: probe ? "configuration-and-read-only-probes" : "configuration-only",
    ok: checks.every(row => row.status !== "fail"),
    productionReady: false,
    checks,
    remaining: ["Confirm this environment matches the actual deployed build.", "Verify shared KV persistence, write permissions and cross-instance concurrency in an isolated staging namespace.",
      "Verify archive RPC capability, Reown allowlist and owner-driven wallet lifecycle.", "Complete venue audit/release gates; a passing diagnostics report does not enable trading or certify production readiness."],
  };
}

export async function main(argv = process.argv.slice(2)) {
  let probe = false, envFile;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--probe") probe = true;
    else if (argv[i] === "--config-file" && argv[i + 1] && !argv[i + 1].startsWith("--")) envFile = argv[++i];
    else if (argv[i] === "--help") {
      console.log("Usage: npm run release:env -- [--config-file PATH] [--probe]\nAn explicit file is checked in isolation (no mixing with shell values). Default: current process environment.\n--probe makes read-only Redis and Arc RPC requests; never sends a transaction or changes data.\nReports redact values and do not certify production readiness.");
      return 0;
    } else { console.error("Invalid arguments. Use --help; secret values must not be passed as CLI arguments."); return 2; }
  }
  let env;
  try { env = envFile ? parseEnv(readFileSync(envFile, "utf8")) : process.env; }
  catch { console.error("Could not read the environment file. Check its path and permissions privately."); return 2; }
  const report = await checkReleaseEnvironment(env, { probe });
  console.log(JSON.stringify(report, null, 2));
  return report.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(code => { process.exitCode = code; }).catch(() => { console.error("Release diagnostics failed. No provider details were logged."); process.exitCode = 2; });
}
