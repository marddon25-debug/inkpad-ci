import "server-only";
/**
 * Server side of the platform owner's COMMUNITY MODE on EVM pad v3.2 (/dev/admin):
 *
 *   build    the holder snapshot (Transfer logs -> balances, machinery excluded) and its merkle
 *            proofs, exactly what contracts/ops/pad-v3.1-2026-10-09/community-snapshot.mjs does,
 *            so the owner can run it from the page;
 *   publish  store the proof file in the durable KV after checking that the LOCKER OWNER signed
 *            it, that every proof folds to the root, and that the epoch is the one setCommunity
 *            opens next (or an already-committed epoch with this exact root);
 *   read     the published file (KV first, then the static web/public/community copy the ops
 *            script writes), with whether its root is the one committed on chain.
 *
 * Nothing here signs or sends a transaction: `setCommunity` is signed by the owner's wallet.
 */
import { readFile } from "node:fs/promises";
import path from "node:path";
import { getAddress, isAddress, parseAbiItem, type Abi, type Address } from "viem";
import { hasV3 } from "../chains";
import type { CommunityProofFile } from "../communityRewards";
import { ownerPadOf, type PadRead, type PadWiring } from "../padWiring";
import { padAbiForClient } from "../padShape";
import {
  buildProofFile, evmCommunityKey, foldTransfers, nextEpoch, proofFileProblem, publishFresh, publishMessage, snapshotHolders,
} from "../admin/padAdmin";
import { clientsFor, type ChainClients } from "./client";
import { platformAddresses } from "./padWiring";
import { kvRead, kvSave } from "./kv";
import { verifySignature } from "./verify";

// Every message here is written by this file (no RPC internals), so 5xx ones are shown too.
const bad = (msg: string, status = 400) => Object.assign(new Error(msg), { status, expose: true });

const v32Abi = [{ type: "function", name: "v3lpOff", stateMutability: "view", inputs: [], outputs: [{ type: "bool" }] }] as const;
const lockerAbi = [
  { type: "function", name: "owner", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  {
    type: "function", name: "receiverOf", stateMutability: "view", inputs: [{ name: "token", type: "address" }],
    outputs: [{ type: "address" }, { type: "uint8" }, { type: "address" }, { type: "uint8" }, { type: "address" }],
  },
] as const;
const poolAbi = [
  { type: "function", name: "epoch", stateMutability: "view", inputs: [], outputs: [{ type: "uint256" }] },
  {
    type: "function", name: "epochs", stateMutability: "view", inputs: [{ type: "uint256" }],
    outputs: [{ name: "root", type: "bytes32" }, { name: "total", type: "uint256" }, { name: "startedAt", type: "uint64" }, { name: "closed", type: "bool" }],
  },
] as const;
const addrView = (name: string, input = false) =>
  [{ type: "function", name, stateMutability: "view", inputs: input ? [{ type: "address" }] : [], outputs: [{ type: "address" }] }] as const;
const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

/** An EVM chain this build serves with a v3 pad stack. A key is required: no default chain. */
function evmClients(chainKey: unknown): ChainClients {
  if (typeof chainKey !== "string" || !/^[a-z0-9-]{1,40}$/.test(chainKey)) throw bad("chain is required");
  const c = clientsFor(chainKey);
  if (c.cfg.kind === "move" || !hasV3(c.cfg)) throw bad("not an EVM chain with a v3 pad");
  return c;
}

const readerOf = (c: ChainClients): PadRead => (a) =>
  c.publicClient.readContract({ address: a.address, abi: a.abi, functionName: a.functionName as never, args: a.args as never });

/** The pad that launched `token` (strict: no fallback to the current pad) and proof it runs v3.2. */
async function v32Launch(c: ChainClients, token: Address): Promise<PadWiring> {
  const found = await ownerPadOf(
    { chainId: c.cfg.chainId, contracts: { launchpad: c.addr.launchpad, router: c.addr.router, locker: c.addr.locker, curveGraduator: c.addr.curveGraduator, curveV2Locker: c.addr.curveV2Locker, legacyLaunchpads: c.addr.legacyLaunchpads } },
    token, readerOf(c), (pad) => padAbiForClient(c.publicClient, c.cfg.chainId, pad) as Promise<Abi>,
  );
  if (!found) throw bad("no pad on this chain launched that token", 404);
  try {
    await c.publicClient.readContract({ address: found.wiring.pad, abi: v32Abi, functionName: "v3lpOff" });
  } catch {
    throw bad("that token's pad is older than pad v3.2: the admin page does not cover it");
  }
  return found.wiring;
}

async function poolState(c: ChainClients, locker: Address, token: Address) {
  const r = await c.publicClient.readContract({ address: locker, abi: lockerAbi, functionName: "receiverOf", args: [token] });
  const pool = r[4];
  const has = isAddress(pool) && !/^0x0+$/i.test(pool);
  const epoch = has ? await c.publicClient.readContract({ address: pool, abi: poolAbi, functionName: "epoch" }) : 0n;
  return { pool: has ? pool : null, epoch };
}

const SNAPSHOT_BUDGET_MS = 50_000;
const MAX_HOLDERS = 20_000;

/** Build (do not publish) the next community snapshot of `token`. */
export async function buildEvmSnapshot(chainKey: unknown, tokenRaw: unknown, extraExclude: string[] = []): Promise<{ file: CommunityProofFile; holders: number; scanned: { from: number; to: number } }> {
  const c = evmClients(chainKey);
  if (typeof tokenRaw !== "string" || !isAddress(tokenRaw, { strict: false })) throw bad("token must be an address");
  const token = getAddress(tokenRaw);
  const w = await v32Launch(c, token);
  const { pool, epoch } = await poolState(c, w.locker, token);
  const block = await c.publicClient.getBlockNumber();

  // Machinery that holds tokens without being "the community" (the ops script's list, plus every
  // contract this chain's config or pads name, plus the launch's own venue / vault / pool).
  const read = (address: Address, name: string, arg?: Address) =>
    c.publicClient.readContract({ address, abi: addrView(name, !!arg), functionName: name, args: arg ? [arg] : [] } as never).then((a) => String(a)).catch(() => "");
  const [venue, vault, v3pool, pair, platformRecipient, distributor] = await Promise.all([
    read(w.pad, "gradVenueOf", token), read(w.pad, "vaultOf", token), read(w.pad, "poolOf", token),
    read(token, "pair"), read(token, "platformRecipient"), read(token, "distributor"),
  ]);
  const manager = isAddress(venue) && !/^0x0+$/i.test(venue) ? await read(venue as Address, "poolManager") : "";
  const configured = Object.values(c.cfg.contracts).flatMap((v) => (Array.isArray(v) ? v : [v])).filter((v): v is string => typeof v === "string" && isAddress(v, { strict: false }));
  const excluded = [
    ...configured, ...(await platformAddresses(c)), w.pad, w.router, w.locker, w.curveGraduator, w.curveV2Locker,
    venue, manager, vault, v3pool, pair, platformRecipient, distributor, pool ?? "", token,
    ...extraExclude.filter((a) => isAddress(a, { strict: false })),
  ].filter((a) => !!a && isAddress(a, { strict: false }) && !/^0x0+$/i.test(a));

  // The indexer: every Transfer of the token from the chain's first pad block to `block`.
  const from = c.fromBlock;
  const step = c.logStep > 0n ? c.logStep : 2_000n;
  const started = Date.now();
  const ranges: [bigint, bigint][] = [];
  for (let a = from; a <= block; a += step) ranges.push([a, a + step - 1n > block ? block : a + step - 1n]);
  const logs: { from: string; to: string; value: bigint }[] = [];
  const CONCURRENCY = 4;
  for (let i = 0; i < ranges.length; i += CONCURRENCY) {
    if (Date.now() - started > SNAPSHOT_BUDGET_MS) {
      throw bad(`the log scan did not finish in time (${i}/${ranges.length} ranges): run ${"contracts/ops/pad-v3.1-2026-10-09/community-snapshot.mjs"} for this token`, 504);
    }
    const part = await Promise.all(ranges.slice(i, i + CONCURRENCY).map(([fromBlock, toBlock]) =>
      c.logClient.getLogs({ address: token, event: transferEvent, fromBlock, toBlock })));
    for (const batch of part) for (const l of batch) logs.push({ from: l.args.from!, to: l.args.to!, value: l.args.value! });
  }
  const holders = snapshotHolders(foldTransfers(logs), excluded);
  if (holders.length === 0) throw bad("no community holders at this block", 409);
  if (holders.length > MAX_HOLDERS) throw bad(`${holders.length} holders is more than the page publishes (${MAX_HOLDERS}): use the ops script`, 413);
  const file = buildProofFile({
    chainId: c.cfg.chainId, chainKey: c.cfg.key, token, locker: w.locker, epoch: nextEpoch(pool, epoch), block, holders, excluded,
  });
  return { file, holders: holders.length, scanned: { from: Number(from), to: Number(block) } };
}

/** Publish a snapshot's proofs, signed by the token's locker owner. */
export async function publishEvmProof(body: { chain?: unknown; file?: unknown; issuedAt?: unknown; signature?: unknown }): Promise<{ key: string; epoch: number }> {
  const c = evmClients(body.chain);
  const problem = proofFileProblem(body.file);
  if (problem) throw bad(`proof file: ${problem}`);
  const file = body.file as CommunityProofFile;
  if (file.chainId !== c.cfg.chainId || file.chainKey !== c.cfg.key) throw bad("the proof file is for another chain");
  if (!publishFresh(body.issuedAt, Date.now())) throw bad("the signature is stale: sign again");
  const token = getAddress(file.token);
  const w = await v32Launch(c, token);
  if (w.locker.toLowerCase() !== file.locker.toLowerCase()) throw bad("the proof file names another locker than the token's");
  const owner = await c.publicClient.readContract({ address: w.locker, abi: lockerAbi, functionName: "owner" });
  if (!(await verifySignature(owner, publishMessage(file, body.issuedAt as number), body.signature, c.cfg.key))) {
    throw bad("only the locker owner can publish community proofs", 403);
  }
  const { pool, epoch } = await poolState(c, w.locker, token);
  const next = nextEpoch(pool, epoch);
  if (file.epoch !== next) {
    // An epoch already opened on chain may be (re)published only with the root it committed.
    if (!pool || file.epoch > Number(epoch)) throw bad(`the next epoch is ${next}, not ${file.epoch}`, 409);
    const onchain = await c.publicClient.readContract({ address: pool, abi: poolAbi, functionName: "epochs", args: [BigInt(file.epoch)] });
    if (onchain[0].toLowerCase() !== file.root.toLowerCase() || onchain[1] !== BigInt(file.total)) throw bad(`epoch ${file.epoch} is committed with another root`, 409);
  }
  const key = evmCommunityKey(c.cfg.key, token, file.epoch);
  try {
    await kvSave(key, file);
  } catch {
    throw bad(`the durable store did not accept the file: download it and publish it with the app at public/community/${c.cfg.key}/${token.toLowerCase()}/epoch-${file.epoch}.json`, 503);
  }
  return { key, epoch: file.epoch };
}

/** A published proof file (KV first, then the static copy), and whether the chain committed it. */
export async function readEvmProof(chainKey: unknown, tokenRaw: unknown, epochRaw: unknown): Promise<{ file: CommunityProofFile; source: "kv" | "static"; committed: boolean } | null> {
  const c = evmClients(chainKey);
  if (typeof tokenRaw !== "string" || !isAddress(tokenRaw, { strict: false })) throw bad("token must be an address");
  const epoch = Number(epochRaw);
  if (!Number.isInteger(epoch) || epoch < 1 || epoch > 1_000_000) throw bad("epoch must be a positive integer");
  const token = getAddress(tokenRaw);
  let file: unknown = null;
  let source: "kv" | "static" = "kv";
  const kv = await kvRead<unknown>(evmCommunityKey(c.cfg.key, token, epoch), null).catch(() => null);
  if (kv?.read && kv.v) file = kv.v;
  if (!file) {
    source = "static";
    try {
      file = JSON.parse(await readFile(path.join(process.cwd(), "public", "community", c.cfg.key, token.toLowerCase(), `epoch-${epoch}.json`), "utf8"));
    } catch {
      return null;
    }
  }
  const problem = proofFileProblem(file);
  if (problem) throw bad(`the published proof file is invalid: ${problem}`, 502);
  const f = file as CommunityProofFile;
  if (f.token.toLowerCase() !== token.toLowerCase() || f.epoch !== epoch || f.chainId !== c.cfg.chainId) throw bad("the published proof file is for another launch", 502);
  let committed = false;
  try {
    const r = await c.publicClient.readContract({ address: getAddress(f.locker), abi: lockerAbi, functionName: "receiverOf", args: [token] });
    const pool = r[4];
    if (isAddress(pool) && !/^0x0+$/i.test(pool)) {
      const e = await c.publicClient.readContract({ address: pool, abi: poolAbi, functionName: "epochs", args: [BigInt(epoch)] });
      committed = e[0].toLowerCase() === f.root.toLowerCase() && e[1] === BigInt(f.total);
    }
  } catch { /* unreadable: reported as not committed */ }
  return { file: f, source, committed };
}
