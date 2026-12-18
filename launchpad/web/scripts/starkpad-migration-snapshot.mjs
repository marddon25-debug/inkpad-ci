#!/usr/bin/env node
// $STARKPAD migration snapshot builder (read-only: RPC reads only, no keys, no transactions).
// Plan: launchpad/docs/STARKPAD_MIGRATION_PLAN.md; deploy kit: launchpad/docs/STARKPAD_MIGRATION_DEPLOY.md.
//
// Who held the old token at block B, and how much each may migrate:
//   1. every Transfer of the old token (both event layouts) from its first block to B, replayed into balances, then
//      each positive balance re-read with balance_of at B (on-chain wins; mismatches are counted);
//   2. every Ekubo core PositionUpdated event up to B (all lockers, not only the position NFTs), kept for pools that
//      hold the token; each live position's token amount at B (principal + uncollected fees) is credited to its owner:
//      the position NFT's owner_of at B for the Ekubo positions contract, the locker itself when it is an account,
//      otherwise it is listed as unresolved (never silently credited);
//   3. what holds the token but is not a holder (Ekubo core, positions, router, AVNU, 0xdead, the token, the old pad's
//      factory and pool guard, the old pool's own position) is left out and listed;
//   4. the merkle tree StarkpadMigration verifies (lib/starknet/migration/merkle.ts): leaf = poseidon(TAG, old token,
//      B, holder, amount.low, amount.high), sorted-pair nodes. Same inputs, same root: pin B and anyone can rebuild it.
//
//   node scripts/starkpad-migration-snapshot.mjs main --block 19291330 --out /tmp/snapshot.json
//   node scripts/starkpad-migration-snapshot.mjs supplement --block 19291330 --in list.json --out supplement.json
//     (list.json: [{"holder":"0x..","amount":"<raw>"}, ..]; the optional supplemental root, SUP_TAG)
// Options: --rpc URL (default publicnode) --from N (the token's first block) --exclude 0x..,0x.. --min RAW
//   --exclude-position ID,ID (default the old pool's own position) --saved (also scan core saved balances: slow)
//   --concurrency N (default 6). Writes <out> (the file the site serves) and <out>.summary.json (the audit trail).
// v3 (docs/STARKPAD_MIGRATION_V3_BUILD.md): --tag v3 (leaves tagged STARKPAD_MIG_V3); --rpc2 URL rebuilds the same
//   snapshot from a second RPC in a child run and refuses unless root, total and count match (the file then carries
//   crossChecked = { rpc, rpc2, root }); the two URLs must be on different hosts (audit v3 L-4); the builder refuses
//   unless every balance it read, excluded ones included, sums to total_supply at B.
//   There is no late root in v3 (audit v3 H-1: any rule based on balances around the sweep block can be met inside
//   that block): `late` is refused.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { register } from "node:module";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { hash, shortString } from "starknet";

register(new URL("./ts-esm-hook.mjs", import.meta.url));

export const TOKEN = "0x039db4cc1c98ebb3e7dbf74b9af26f551a114e8de10dadce764b070386acc779";
export const FIRST_BLOCK = 16204627;
export const CORE = "0x00000005dd3d2f4429af886cd1a3b08289dbcea99a294197e9eb43b0e0325b4b";
export const POSITIONS = "0x02e0af29598b407c8716b17f6d2795eca1b471413fa03fb145a5e33722184067";
export const POSITIONS_NFT = "0x07b696af58c967c1b14c9dde0ace001720635a660a8e90c565ea459345318b30";
/** The old pool's own liquidity (Ekubo position NFT 2,288,934 = 0x22ed26): drained by the migration, not a holder. */
export const OLD_POOL_POSITION = 2288934n;
const TRANSFER = "0x99cd8bde557814842a3121e8ddfd433a539b8c9f14bf31ebf108d12e6196e9";
const RPC_DEFAULT = "https://starknet-rpc.publicnode.com";

/** Holds the token but is not a holder (normalized address -> why). */
export const EXCLUDED = {};
const ex = (a, why) => { EXCLUDED[norm(a)] = why; };
export function norm(a) {
  return "0x" + BigInt(a).toString(16).padStart(64, "0");
}
ex("0x0", "zero address");
ex("0xdead", "0xdead (burned)");
ex(CORE, "Ekubo core (every pool's reserves; LP positions are credited to their owners instead)");
ex(POSITIONS, "Ekubo positions");
ex(POSITIONS_NFT, "Ekubo position NFT");
ex("0x0199741822c2dc722f6f605204f35e56dbc23bceed54818168c4c49e4fb8737e", "Ekubo router");
ex("0x04270219d365d6b017231b52e92b3fb5d7c8378b05e9abc97724537a80e93b0f", "AVNU exchange");
ex("0x03481bc59444ed2402ea45d0f9d2f4fcaa00f5056a9d65ae923d5c10dacf35ee", "StarkPad router");
ex(TOKEN, "the old token itself");
ex("0x03865fb40c5b7a493299323e71967656243006101e6221246eccdda2bba356c3", "old pad factory");
ex("0x06c90ced674399bf62eb83b6288e16c62c5e5a33819ce903452d8b278e739d52", "old pool guard extension");

// --- pure helpers (offline-tested in starkpad-migration-snapshot.test.mjs) -----------------------------------------

/** A Transfer event of either layout -> [from, to, amount] (null for anything else). */
export function parseTransfer(e) {
  let f, t, lo, hi;
  if (e.keys.length === 3 && e.data.length === 2) [f, t, lo, hi] = [e.keys[1], e.keys[2], e.data[0], e.data[1]];
  else if (e.keys.length === 1 && e.data.length === 4) [f, t, lo, hi] = e.data;
  else return null;
  return [norm(f), norm(t), BigInt(lo) + (BigInt(hi) << 128n)];
}

/** Replays transfers into balances (mints from 0, burns to 0 included). */
export function replay(transfers) {
  const bal = new Map();
  for (const [f, t, a] of transfers) {
    if (BigInt(f) !== 0n) bal.set(f, (bal.get(f) ?? 0n) - a);
    if (BigInt(t) !== 0n) bal.set(t, (bal.get(t) ?? 0n) + a);
  }
  return bal;
}

const i129 = (mag, sign) => (BigInt(sign) ? -BigInt(mag) : BigInt(mag));

/** A core PositionUpdated event's data: locker, pool key, salt, bounds, liquidity delta. */
export function parsePositionUpdated(d) {
  if (d.length < 13) return null;
  return {
    locker: norm(d[0]),
    key: { token0: norm(d[1]), token1: norm(d[2]), fee: BigInt(d[3]), tickSpacing: BigInt(d[4]), extension: norm(d[5]) },
    salt: BigInt(d[6]),
    lower: i129(d[7], d[8]),
    upper: i129(d[9], d[10]),
    liquidityDelta: i129(d[11], d[12]),
  };
}
export const positionId = (p) =>
  [p.locker, p.key.token0, p.key.token1, p.key.fee, p.key.tickSpacing, p.key.extension, p.salt, p.lower, p.upper].join("/");

/** Net liquidity per position from its PositionUpdated events; only live positions (net > 0) are returned. */
export function livePositions(updates, token) {
  const t = norm(token);
  const net = new Map();
  for (const u of updates) {
    if (u.key.token0 !== t && u.key.token1 !== t) continue;
    const id = positionId(u);
    const cur = net.get(id) ?? { ...u, liquidity: 0n };
    cur.liquidity += u.liquidityDelta;
    net.set(id, cur);
  }
  return [...net.values()].filter((p) => p.liquidity > 0n);
}

const Q128 = 1n << 128n;
const isqrt = (n) => {
  if (n < 2n) return n;
  let x = 1n << BigInt(Math.ceil(n.toString(2).length / 2));
  for (;;) {
    const y = (x + n / x) >> 1n;
    if (y >= x) return x;
    x = y;
  }
};
/** sqrt(1.000001) in Q256, then (sqrt(1.000001))^|tick| by squaring: Ekubo's sqrt ratio at a tick, as Q128. */
const ONE256 = 1n << 256n;
const BASE256 = isqrt((1000001n << 512n) / 1000000n);
export function sqrtRatioAtTick(tick) {
  let n = tick < 0n ? -tick : tick;
  let r = ONE256, b = BASE256;
  while (n > 0n) {
    if (n & 1n) r = (r * b) >> 256n;
    b = (b * b) >> 256n;
    n >>= 1n;
  }
  if (tick < 0n) r = (ONE256 * ONE256) / r;
  return r >> 128n;
}

/** A position's principal at price sp (all sqrt ratios Q128), rounded down like a withdrawal. */
export function amountsOf(liquidity, sp, sl, su) {
  const L = liquidity;
  if (sp <= sl) return [(L * Q128 * (su - sl)) / (sl * su), 0n];
  if (sp >= su) return [0n, (L * (su - sl)) / Q128];
  return [(L * Q128 * (su - sp)) / (sp * su), (L * (sp - sl)) / Q128];
}

/** Sums credits per address (wallet balances + LP credits), drops excluded and sub-`min` entries. */
export function entriesOf(balances, lpCredits, excluded, min = 1n) {
  const sum = new Map();
  for (const [a, v] of balances) if (v > 0n) sum.set(norm(a), (sum.get(norm(a)) ?? 0n) + v);
  for (const [a, v] of lpCredits) if (v > 0n) sum.set(norm(a), (sum.get(norm(a)) ?? 0n) + v);
  const out = [];
  for (const [holder, amount] of sum) {
    if (Object.prototype.hasOwnProperty.call(excluded, holder)) continue;
    if (BigInt(holder) >= 1n << 251n || amount < min) continue;
    out.push({ holder, amount });
  }
  return out.sort((a, b) => (BigInt(a.holder) < BigInt(b.holder) ? -1 : 1));
}

/** The file the site serves (lib/starknet/migration/snapshot.ts format). */
export const V3_TAGS = { main: "STARKPAD_MIG_V3" };
/** Audit v3 L-4: the cross-check needs a second RPC on another host. Returns the reason to refuse, or "" when fine. */
export function rpc2Problem(rpc1, rpc2) {
  let h1, h2;
  try { h1 = new URL(rpc1).host; h2 = new URL(rpc2).host; } catch { return "--rpc / --rpc2 must be URLs"; }
  return h1 === h2 ? `--rpc2 must be another host than --rpc (both ${h1})` : "";
}
export async function snapshotFile(kind, block, blockTime, entries, v3 = false) {
  if (v3 && !V3_TAGS[kind]) throw new Error(`v3 has no ${kind} root (audit v3 H-1: no late lane)`);
  const K = await import("../lib/starknet/migration/merkle.ts");
  const tag = v3 ? shortString.encodeShortString(V3_TAGS[kind]) : kind === "main" ? K.MAIN_TAG : K.SUP_TAG;
  const { root, rows } = K.migrationTree(tag, TOKEN, block, entries);
  const out = { version: 1, kind, tag: v3 ? V3_TAGS[kind] : tag, oldToken: norm(TOKEN), block, blockTime, root, total: "0", count: rows.length, entries: {} };
  let total = 0n;
  for (const r of rows) {
    total += r.amount;
    out.entries[norm(r.holder)] = { amount: r.amount.toString(), proof: r.proof };
    if (!K.verifyMigration(tag, TOKEN, block, r.holder, r.amount, r.proof, root)) throw new Error(`proof check failed for ${r.holder}`);
  }
  out.total = total.toString();
  return out;
}

// --- RPC ------------------------------------------------------------------------------------------------------------

function client(url) {
  let id = 0;
  const rpc = async (method, params, tries = 6) => {
    for (let i = 0; ; i++) {
      try {
        const r = await fetch(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
          signal: AbortSignal.timeout(45_000),
        });
        const j = await r.json();
        if (j.error) {
          const msg = JSON.stringify(j.error);
          if (/CONTRACT_NOT_FOUND|Contract not found|ENTRYPOINT_NOT_FOUND|Entry point|not deployed/i.test(msg)) throw Object.assign(new Error(msg), { fatal: true });
          throw new Error(msg);
        }
        return j.result;
      } catch (e) {
        if (e.fatal || i >= tries) throw e;
        await new Promise((res) => setTimeout(res, 800 * (i + 1)));
      }
    }
  };
  return rpc;
}

async function pool(items, n, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i], i);
      }
    }),
  );
  return out;
}

async function events(rpc, filter, label) {
  const out = [];
  let cont, pages = 0;
  do {
    const p = await rpc("starknet_getEvents", { filter: { ...filter, chunk_size: 1000, ...(cont ? { continuation_token: cont } : {}) } });
    out.push(...p.events);
    cont = p.continuation_token;
    if (++pages % 25 === 0) console.error(`  ${label}: ${out.length} events, block ${p.events.at(-1)?.block_number ?? "?"}`);
  } while (cont);
  return out;
}

// --- main ---------------------------------------------------------------------------------------------------------

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const v = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      o[k] = v;
    } else o._.push(a);
  }
  return o;
}

async function main() {
  const o = args(process.argv.slice(2));
  const mode = o._[0] ?? "main";
  const block = Number(o.block);
  if (!Number.isSafeInteger(block) || block <= 0) throw new Error("--block N is required (pin the snapshot block)");
  if (typeof o.out !== "string") throw new Error("--out FILE is required");
  const rpc = client(typeof o.rpc === "string" ? o.rpc : RPC_DEFAULT);
  const B = { block_number: block };
  const hdr = await rpc("starknet_getBlockWithTxHashes", [B]);
  const blockTime = Number(hdr.timestamp);
  const call = (to, fn, calldata = []) => rpc("starknet_call", [{ contract_address: to, entry_point_selector: hash.getSelectorFromName(fn), calldata }, B]);
  const hex = (x) => "0x" + BigInt(x).toString(16);

  const v3 = o.tag === "v3";
  if (mode === "late") throw new Error("there is no late root in v3 (audit v3 H-1): the migration contract has no late lane");
  if (mode === "supplement") {
    if (typeof o.in !== "string" || !existsSync(o.in)) throw new Error("--in list.json is required");
    const list = JSON.parse(readFileSync(o.in, "utf8"));
    const entries = list.map((r) => ({ holder: norm(r.holder), amount: BigInt(r.amount) })).filter((r) => r.amount > 0n);
    const file = await snapshotFile("supplement", block, blockTime, entries);
    writeFileSync(o.out, JSON.stringify(file, null, 1) + "\n");
    console.log(JSON.stringify({ kind: "supplement", block, root: file.root, total: file.total, count: file.count }));
    return;
  }

  const conc = Number(o.concurrency ?? 6);
  const from = Number(o.from ?? FIRST_BLOCK);
  for (const a of typeof o.exclude === "string" ? o.exclude.split(",") : []) ex(a, "excluded on the command line");
  const skipIds = new Set((typeof o["exclude-position"] === "string" ? o["exclude-position"].split(",") : [String(OLD_POOL_POSITION)]).map((x) => BigInt(x)));
  const min = BigInt(o.min ?? 1);

  // 1. holders
  console.error(`transfers ${from}..${block}`);
  const evs = await events(rpc, { address: TOKEN, keys: [[TRANSFER]], from_block: { block_number: from }, to_block: B }, "transfers");
  const transfers = evs.map(parseTransfer).filter(Boolean);
  const replayed = replay(transfers);
  const positive = [...replayed].filter(([, v]) => v > 0n).map(([a]) => a);
  console.error(`${transfers.length} transfers, ${positive.length} positive balances; balance_of at ${block}`);
  let mismatches = 0;
  const balances = new Map();
  await pool(positive, conc, async (a) => {
    const r = await call(TOKEN, "balance_of", [a]);
    const v = BigInt(r[0]) + (BigInt(r[1]) << 128n);
    if (v !== replayed.get(a)) mismatches++;
    balances.set(a, v);
  });
  const supply = (() => { let s = 0n; for (const v of balances.values()) s += v; return s; })();
  // every unit of the token must be accounted for: what was read (holders AND excluded) sums to total_supply at B
  const totalSupply = await call(TOKEN, "total_supply").then((r) => BigInt(r[0]) + (BigInt(r[1]) << 128n));
  if (supply !== totalSupply) throw new Error(`balances read sum to ${supply}, total_supply at ${block} is ${totalSupply}: refusing (a holder or a transfer layout was missed)`);

  // 2. LP positions in every pool holding the token
  console.error(`core PositionUpdated ${from}..${block}`);
  const pu = await events(rpc, { address: CORE, keys: [[hash.getSelectorFromName("PositionUpdated")]], from_block: { block_number: from }, to_block: B }, "positions");
  const live = livePositions(pu.map((e) => parsePositionUpdated(e.data)).filter(Boolean), TOKEN);
  const prices = new Map();
  const priceOf = async (k) => {
    const id = [k.token0, k.token1, k.fee, k.tickSpacing, k.extension].join("/");
    if (!prices.has(id)) {
      prices.set(id, call(CORE, "get_pool_price", [k.token0, k.token1, hex(k.fee), hex(k.tickSpacing), k.extension]).then((r) => BigInt(r[0]) + (BigInt(r[1]) << 128n)));
    }
    return prices.get(id);
  };
  const tick = (t) => (t < 0n ? [hex(-t), "0x1"] : [hex(t), "0x0"]);
  const lpRows = await pool(live, conc, async (p) => {
    const isT0 = p.key.token0 === norm(TOKEN);
    const keyArgs = [p.key.token0, p.key.token1, hex(p.key.fee), hex(p.key.tickSpacing), p.key.extension];
    const r = await call(CORE, "get_position_with_fees", [...keyArgs, hex(p.salt), p.locker, ...tick(p.lower), ...tick(p.upper)]);
    // GetPositionWithFeesResult: position { liquidity, fees_per_liquidity_inside_last { value0, value1 } }, fees0, fees1
    const liquidity = BigInt(r[0]);
    const fees0 = BigInt(r[3]), fees1 = BigInt(r[4]);
    const sp = await priceOf(p.key);
    const [a0, a1] = liquidity > 0n ? amountsOf(liquidity, sp, sqrtRatioAtTick(p.lower), sqrtRatioAtTick(p.upper)) : [0n, 0n];
    const amount = isT0 ? a0 + fees0 : a1 + fees1;
    let owner = null, via = "";
    if (p.locker === norm(POSITIONS)) {
      via = "position NFT";
      owner = await call(POSITIONS_NFT, "owner_of", [hex(p.salt), "0x0"]).then((x) => norm(x[0])).catch(() => null);
    } else {
      const ch = await rpc("starknet_getClassHashAt", [B, p.locker]).catch(() => null);
      const cls = ch ? await rpc("starknet_getClass", [B, ch]).catch(() => null) : null;
      const abi = cls ? (typeof cls.abi === "string" ? cls.abi : JSON.stringify(cls.abi ?? "")) : "";
      if (abi.includes("__execute__")) { owner = p.locker; via = "account locker"; } else via = "contract locker (unresolved)";
    }
    return { ...p, liquidity, amount, owner, via, pool: keyArgs.join("/"), skipped: p.locker === norm(POSITIONS) && skipIds.has(p.salt) };
  });
  const lpCredits = new Map();
  const unresolved = [];
  let inPositions = 0n, credited = 0n;
  for (const r of lpRows) {
    inPositions += r.amount;
    if (r.skipped || r.amount === 0n) continue;
    if (!r.owner || EXCLUDED[r.owner] !== undefined) { unresolved.push(r); continue; }
    lpCredits.set(r.owner, (lpCredits.get(r.owner) ?? 0n) + r.amount);
    credited += r.amount;
  }

  // 3. what core holds that positions do not explain (saved balances, protocol fees, rounding)
  const coreBal = balances.get(norm(CORE)) ?? 0n;
  let saved = null;
  if (o.saved) {
    console.error("core saved balances (slow)");
    const net = new Map();
    for (const [name, sign] of [["SavedBalance", 1n], ["LoadedBalance", -1n]]) {
      const se = await events(rpc, { address: CORE, keys: [[hash.getSelectorFromName(name)]], from_block: { block_number: from }, to_block: B }, name);
      for (const e of se) {
        // data: key { owner, token, salt }, amount (u128)
        if (norm(e.data[1]) !== norm(TOKEN)) continue;
        const k = norm(e.data[0]) + "/" + BigInt(e.data[2]).toString(16);
        net.set(k, (net.get(k) ?? 0n) + sign * BigInt(e.data[3]));
      }
    }
    const label = (salt) => { try { const t = Buffer.from(BigInt("0x" + salt).toString(16).padStart(2, "0"), "hex").toString("latin1"); return /^[ -~]{3,31}$/.test(t) ? t : ""; } catch { return ""; } };
    saved = [...net].filter(([, v]) => v !== 0n).map(([k, v]) => {
      const [owner, salt] = k.split("/");
      // Ekubo positions' saved "PROTOCOL_FEES": the protocol's withdrawal fees, Ekubo's, not a holder's
      return { owner, salt: "0x" + salt, label: label(salt), amount: v.toString() };
    });
  }

  // 4. the tree
  const entries = entriesOf(balances, lpCredits, EXCLUDED, min);
  const file = await snapshotFile("main", block, blockTime, entries, v3);
  if (typeof o.rpc2 === "string") {
    // the same build from a second RPC on another host, in a child run: root, total and count must match
    const rpc1 = typeof o.rpc === "string" ? o.rpc : RPC_DEFAULT;
    const why = rpc2Problem(rpc1, o.rpc2);
    if (why) throw new Error(why);
    const tmp = o.out + ".rpc2.json";
    const argv2 = process.argv.slice(2).filter((x, i, a) => x !== "--rpc2" && a[i - 1] !== "--rpc2" && x !== "--rpc" && a[i - 1] !== "--rpc" && x !== "--out" && a[i - 1] !== "--out");
    const r2 = spawnSync(process.execPath, [process.argv[1], ...argv2, "--rpc", o.rpc2, "--out", tmp], { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    if (r2.status !== 0) throw new Error(`second RPC build failed (exit ${r2.status}): no cross-check, refusing`);
    const f2 = JSON.parse(readFileSync(tmp, "utf8"));
    if (f2.root !== file.root || f2.total !== file.total || f2.count !== file.count) throw new Error(`second RPC disagrees: root ${f2.root} vs ${file.root}, total ${f2.total} vs ${file.total}, count ${f2.count} vs ${file.count}`);
    file.crossChecked = { rpc: rpc1, rpc2: o.rpc2, root: f2.root };
  }
  writeFileSync(o.out, JSON.stringify(file) + "\n");

  // classes of the holders: Cairo 0 accounts (deprecated classes) are listed for the supplemental-root fallback
  // (a Cairo 0 proxy account, Argent's 0x3530cc.. for one, has no __execute__ of its own: its implementation does)
  const classOf = new Map();
  const abiOf = (c) => (typeof c.abi === "string" ? c.abi : JSON.stringify(c.abi ?? ""));
  const kinds = await pool(entries, conc, async (e) => {
    const ch = await rpc("starknet_getClassHashAt", [B, e.holder]).catch(() => null);
    if (!ch) return { ...e, kind: "undeployed" };
    if (!classOf.has(ch)) classOf.set(ch, rpc("starknet_getClass", [B, ch]).then((c) => ({ cairo0: !!c.program, account: abiOf(c).includes("__execute__"), proxy: abiOf(c).includes("get_implementation") })).catch(() => ({ cairo0: false, account: false, proxy: false })));
    let c = await classOf.get(ch);
    if (!c.account && c.proxy) {
      const impl = await call(e.holder, "get_implementation").then((r) => r[0]).catch(() => null);
      const ic = impl ? await rpc("starknet_getClass", [B, impl]).catch(() => null) : null;
      if (ic && abiOf(ic).includes("__execute__")) c = { ...c, account: true };
    }
    return { ...e, classHash: ch, kind: c.account ? (c.cairo0 ? "cairo0 account" : "account") : c.cairo0 ? "cairo0 contract" : "contract" };
  });
  const byKind = {};
  for (const k of kinds) {
    byKind[k.kind] ??= { count: 0, amount: 0n };
    byKind[k.kind].count++;
    byKind[k.kind].amount += k.amount;
  }
  const excludedRows = Object.entries(EXCLUDED).map(([a, why]) => ({ address: a, why, balance: (balances.get(a) ?? 0n).toString() })).filter((r) => r.balance !== "0");
  const summary = {
    block,
    blockTime,
    rpc: typeof o.rpc === "string" ? o.rpc : RPC_DEFAULT,
    from,
    root: file.root,
    total: file.total,
    count: file.count,
    transfers: transfers.length,
    balanceMismatchesFixedFromChain: mismatches,
    supplyHeld: supply.toString(),
    totalSupply: totalSupply.toString(),
    excluded: excludedRows,
    lp: {
      livePositions: lpRows.length,
      tokenInPositions: inPositions.toString(),
      creditedToOwners: credited.toString(),
      skipped: lpRows.filter((r) => r.skipped).map((r) => ({ salt: r.salt.toString(), amount: r.amount.toString(), pool: r.pool })),
      credits: [...lpCredits].map(([owner, amount]) => ({ owner, amount: amount.toString() })),
      unresolved: unresolved.map((r) => ({ locker: r.locker, salt: r.salt.toString(), owner: r.owner, via: r.via, pool: r.pool, amount: r.amount.toString() })),
    },
    core: {
      balance: coreBal.toString(), inPositions: inPositions.toString(), unexplained: (coreBal - inPositions).toString(), saved,
      unexplainedAfterSaved: saved ? (coreBal - inPositions - saved.reduce((a, x) => a + BigInt(x.amount), 0n)).toString() : null,
    },
    byKind: Object.fromEntries(Object.entries(byKind).map(([k, v]) => [k, { count: v.count, amount: v.amount.toString() }])),
    cairo0Accounts: kinds.filter((k) => k.kind === "cairo0 account").map((k) => ({ holder: k.holder, amount: k.amount.toString(), classHash: k.classHash })),
    contracts: kinds.filter((k) => k.kind.includes("contract")).map((k) => ({ holder: k.holder, amount: k.amount.toString(), classHash: k.classHash })),
  };
  writeFileSync(o.out + ".summary.json", JSON.stringify(summary, null, 1) + "\n");
  const tok = (v) => (Number(BigInt(v) / 10n ** 15n) / 1000).toLocaleString("en-US", { maximumFractionDigits: 0 });
  console.log(JSON.stringify({ block, root: file.root, holders: file.count, total: tok(file.total), lpCredited: tok(credited), lpUnresolved: unresolved.length, coreUnexplained: tok(coreBal - inPositions), cairo0: summary.cairo0Accounts.length, mismatches }));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main().catch((e) => {
    console.error(e?.stack ?? String(e));
    process.exit(1);
  });
}
