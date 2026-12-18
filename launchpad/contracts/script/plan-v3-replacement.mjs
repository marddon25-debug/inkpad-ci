#!/usr/bin/env node
// Keyless, local-fork-only replacement rehearsal. Never reads an operator profile or key.
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:net';

const run = promisify(execFile);
const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const supported = new Map([['bsc-mainnet', 56], ['base-mainnet', 8453], ['monad-mainnet', 143], ['robinhood', 4663]]);
const usage = 'Usage: ./operator v3-plan <bsc-mainnet|base-mainnet|monad-mainnet|robinhood> --owner <multisig> --treasury <recipient>';
const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const zero = '0x0000000000000000000000000000000000000000';
let fork;
let forgeChild;
let temp;
let cancelling = false;

export function parseArgs(args) {
  const [chain, ...rest] = args;
  if (!supported.has(chain)) throw new Error(usage);
  const options = { chain };
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    if (!['--owner', '--treasury'].includes(key) || options[key.slice(2)] || !rest[i + 1]) throw new Error(usage);
    const value = rest[i + 1];
    if (!addressPattern.test(value) || value.toLowerCase() === zero) throw new Error(`${key} must be an explicit nonzero public address`);
    options[key.slice(2)] = value;
  }
  if (!options.owner || !options.treasury) throw new Error(usage);
  return options;
}

export function validateDeployment(d, chain) {
  if (d.chainId !== supported.get(chain)) throw new Error('Deployment manifest chain identity mismatch');
  if (![2500, 3000].includes(d.feeTier)) throw new Error('Unsupported V3 fee tier');
  if (!/^[a-zA-Z0-9]{1,16}$/.test(d.baseSymbol) || (d.baseDecimals ?? 18) !== 18) throw new Error('Generic V3 requires an 18-decimal wrapped base');
  for (const key of ['factory', 'weth']) {
    if (!addressPattern.test(d.contracts?.[key] ?? '') || d.contracts[key].toLowerCase() === zero) throw new Error(`Missing ${key}`);
  }
  for (const q of d.quotes ?? []) {
    if (!addressPattern.test(q.address) || !Number.isInteger(q.decimals) || q.decimals < 1 || q.decimals > 27) throw new Error('Invalid quote metadata');
  }
}

async function rpc(url, method, params = []) {
  const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }), signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const data = await response.json();
  // Do not echo provider errors: they can contain the credential-bearing endpoint.
  if (data.error || data.result === undefined) throw new Error(`RPC ${method} failed`);
  return data.result;
}

async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

export function assertForkIdentity({ expectedPid, listenerPids, expectedChain, actualChain, expectedBlock, actualBlock, expectedHash, actualHash }) {
  if (!Number.isInteger(expectedPid) || listenerPids.length !== 1 || listenerPids[0] !== expectedPid) throw new Error('Local RPC is not owned by this rehearsal');
  if (actualChain !== expectedChain || actualBlock !== expectedBlock || actualHash?.toLowerCase() !== expectedHash?.toLowerCase()) throw new Error('Local fork identity or pinned block mismatch');
}

export async function stopChild(child) {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill('SIGTERM');
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill('SIGKILL'); resolve(); }, 3000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
  }
}

async function cleanup() {
  // Stop the writer first; stopping only its RPC can leave Forge writing after cancellation.
  await stopChild(forgeChild);
  await stopChild(fork);
  // Only our unique, validated temporary directory; never the repo or user directories.
  if (temp) rmSync(temp, { recursive: true, force: true });
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const d = JSON.parse(readFileSync(join(root, 'deployments', `${options.chain}.json`), 'utf8'));
  validateDeployment(d, options.chain);
  const upstream = process.env.V3_PLAN_RPC || d.rpcUrl;
  if (!['https:', 'http:'].includes(new URL(upstream).protocol)) throw new Error('Invalid RPC URL');
  const chainId = Number(BigInt(await rpc(upstream, 'eth_chainId')));
  if (chainId !== d.chainId) throw new Error('RPC chain identity mismatch');
  const head = await rpc(upstream, 'eth_getBlockByNumber', ['latest', false]);
  const age = Math.floor(Date.now() / 1000) - Number(BigInt(head.timestamp));
  if (age < -30 || age > 180) throw new Error('RPC head is stale or future-dated');
  const env = {};
  // Minimal runtime env, not {...process.env}: no wallet/provider/admin secrets are inherited.
  for (const key of ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'LANG']) if (process.env[key]) env[key] = process.env[key];
  env.FOUNDRY_PROFILE = 'default';
  const { stdout: version } = await run('forge', ['--version'], { env });
  if (!/^forge Version: 1\.7\.1(?:\s|$)/m.test(version)) throw new Error('Foundry 1.7.1 is required');
  temp = mkdtempSync(join(tmpdir(), '0xvault-v3-plan-'));
  const port = await availablePort();
  const local = `http://127.0.0.1:${port}`;
  console.log(`[${options.chain}] pinned block ${BigInt(head.number)}; disposable fork only, no broadcast.`);
  fork = spawn('anvil', ['--fork-url', upstream, '--fork-block-number', String(BigInt(head.number)), '--chain-id', String(chainId),
    '--host', '127.0.0.1', '--port', String(port), '--accounts', '1', '--balance', '1000000', '--silent', '--no-storage-caching'],
    { env, cwd: temp, stdio: ['ignore', 'ignore', 'ignore'] });
  let spawnError;
  fork.on('error', error => { spawnError = error; });
  const deadline = Date.now() + 55_000;
  while (true) {
    if (cancelling) throw new Error('Rehearsal cancelled');
    if (spawnError || fork.exitCode !== null) throw new Error('Local fork failed to start');
    try {
      const { stdout } = await run('lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { env, timeout: 3000 });
      const listeners = [...new Set(stdout.trim().split(/\s+/).filter(Boolean).map(Number))];
      if (listeners.length && !listeners.includes(fork.pid)) throw new Error('Port was claimed by a different process');
      const localChain = Number(BigInt(await rpc(local, 'eth_chainId')));
      const localHead = await rpc(local, 'eth_getBlockByNumber', ['latest', false]);
      assertForkIdentity({ expectedPid: fork.pid, listenerPids: listeners, expectedChain: chainId, actualChain: localChain,
        expectedBlock: head.number, actualBlock: localHead.number, expectedHash: head.hash, actualHash: localHead.hash });
      if (fork.exitCode !== null || fork.signalCode !== null) throw new Error('Owned fork exited');
      break;
    } catch (error) {
      if (/different process|not owned|mismatch|exited/.test(error.message)) throw error;
    }
    if (Date.now() > deadline) throw new Error('Local fork did not become ready within 55 seconds');
    await new Promise(resolve => setTimeout(resolve, 250));
  }
  Object.assign(env, { EXPECT_CHAIN_ID: String(chainId), EXPECT_FEE_TIER: String(d.feeTier), CHAIN_KEY: options.chain,
    SIMULATE_SENDER: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266', V3_FACTORY: d.contracts.factory,
    BASE_ASSET: d.contracts.weth, BASE_SYMBOL: d.baseSymbol, FEE_RECIPIENT: options.treasury,
    PLATFORM_MULTISIG: options.owner, PLATFORM_OWNER: options.owner,
    PLAN_SOURCE_BLOCK: String(BigInt(head.number)), PLAN_SOURCE_HASH: head.hash,
    REPLACES_LAUNCHPAD: d.contracts.launchpad, REPLACES_ROUTER: d.contracts.router, REPLACES_LOCKER: d.contracts.locker,
    TRADE_FEE_BPS: '10', CREATION_FEE: '0', CREATOR_LP_FEE_BPS: '5000' });
  for (const symbol of ['USDC', 'USDT']) {
    const quote = (d.quotes ?? []).find(q => q.symbol === symbol);
    if (quote) { env[symbol] = quote.address; env[`${symbol}_DECIMALS`] = String(quote.decimals); }
  }
  // Preserve the existing BSC PancakeSwap V2 graduation path in the replacement plan.
  if (chainId === 56) env.V2_FACTORY = '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73';
  console.log('Uses proposed public owner/treasury only; this does not establish their controller.');
  console.log('Rehearsing replacement core + router + locker; live manifests remain untouched.');
  try {
    if (cancelling || fork.exitCode !== null || fork.signalCode !== null) throw new Error('Owned fork unavailable');
    const pending = run('forge', ['script', 'script/DeployMainnet.s.sol:DeployMainnet', '--rpc-url', local],
      { cwd: root, env, timeout: 180_000, maxBuffer: 4_000_000 });
    forgeChild = pending.child;
    const { stdout, stderr } = await pending;
    if (cancelling || fork.exitCode !== null || fork.signalCode !== null) throw new Error('Rehearsal cancelled or fork exited');
    for (const line of `${stdout}\n${stderr}`.split('\n')) {
      if (/UNVERIFIED|Launchpad\s|LaunchRouter\s|TimelockLocker\s|CurveGraduator\s|V2LpLocker|Estimated total gas|Estimated amount required/.test(line)) console.log(line.trim());
    }
    console.log(`PASS: unverified plan at simulation-results/v3-replacement-${options.chain}-latest.json; no mainnet transaction sent.`);
  } catch (error) {
    const detail = `${error.stdout ?? ''}\n${error.stderr ?? ''}`.split('\n').filter(line => /revert|Error:|error:|failed/i.test(line)).slice(-6).join('\n');
    const safeDetail = detail.replace(/https?:\/\/[^\s"'<>]+/g, '[RPC endpoint]');
    throw new Error(`Replacement rehearsal failed${safeDetail ? `: ${safeDetail}` : ' or timed out'}`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { cancelling = true; cleanup().finally(() => process.exit(130)); });
  main().catch(error => { console.error(error.message.replace(/https?:\/\/[^\s"'<>]+/g, '[RPC endpoint]')); process.exitCode = 1; }).finally(cleanup);
}
