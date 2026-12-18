#!/usr/bin/env node
// Route B, T-H2 / T-H3 helper: rebuild a REAL Hyperlane message and the metadata its destination ISM needs, from the
// validators' public checkpoint buckets. Read-only, keyless. No signing, no transactions.
//
//   node script/stockroute/hl-metadata.mjs sn-to-evm --tx <starknet dispatch tx> --dest-rpc <url> --ism <addr> \
//        [--fork-block N] --out test/stockroute/fixtures/x.json
//     Starknet-origin message (the S- burn direction). Builds metadata for the EVM ISM tree at `--ism` by walking it
//     like Hyperlane's relayer: ROUTING -> route(message); AGGREGATION -> enough sub-modules for the threshold;
//     MESSAGE_ID_MULTISIG -> signed checkpoints; NULL (pausable) -> empty.
//
//   node script/stockroute/hl-metadata.mjs rh-origin --tx <robinhood dispatch tx> --out <file>
//     Robinhood-origin message (the buy direction into Starknet): the message plus every Robinhood validator's
//     signature, for the Starknet devnet test of the pinned 3/4 SnRhIsm (T-H3).
import { createRequire } from "node:module";
import { writeFileSync } from "node:fs";
const require = createRequire(new URL("../../../web/package.json", import.meta.url));
const viem = require("viem");
const { keccak256, encodePacked, concat, toHex, hexToBytes, recoverAddress, hashMessage, createPublicClient, http,
  parseAbi, getAddress, decodeEventLog, pad, size, slice } = viem;

const SN_DOMAIN = 358974494;
const RH_DOMAIN = 4663;
const SN_RPC = process.env.SN_RPC || "https://starknet-rpc.publicnode.com";
const RH_RPC = process.env.RH_RPC || "https://robinhood.drpc.org";
const SN_MAILBOX = "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8";
const SN_MERKLE_HOOK = "0x03ef761dcfda2295d2f5e7b698df51d380162cbe1cfa5b1f48fba963808f51f1";
const SN_DISPATCH = "0x31817ae31fb9f996eb3b2a1deaec0bf24102ba050b28566eed54dce195d0157";
const SN_DISPATCH_ID = "0x40d7c2e2f5e407a8c0aa4e44d32a1964357caf67948f011d5c899eed9872b7";

// Public checkpoint buckets (from each validator's ValidatorAnnounce entry; see the design doc's measurement appendix).
const BUCKETS = {
  [SN_DOMAIN]: {
    "0xa5962efa3ec138bf7ca8f7fde86b7ee32e24bf03": "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/starknet",
    "0x5450447aee7b544c462c9352bef7cad049b0c2dc": "https://zpl-hyperlane-v3-starknet.s3.eu-central-1.amazonaws.com",
    "0xb3ac35d3988bca8c2ffd195b1c6bee18536b317b": "https://can-outrun-imperial-starships-v3-starknet.s3.eu-west-1.amazonaws.com",
  },
  [RH_DOMAIN]: {
    "0xa5962efa3ec138bf7ca8f7fde86b7ee32e24bf03": "https://storage.googleapis.com/hyperlane-mainnet3-validator-0/robinhood",
    "0x4f977a59fdc2d9e39f6d780a84d5b4add1495a36": "https://hyperlane-validator-signatures-robinhood.s3.ap-northeast-2.amazonaws.com",
    "0xc9ec22da8648563a42882dfe3dcfc004e2d1e842": "https://hyperlane-validator-robinhood-signatures.s3.eu-central-1.amazonaws.com",
    "0xa2adc5fb1ecdbb65a4ffdc92a6fb6210a5181eee": "https://hyperlane-validator-enigma-signatures-robinhood.s3.eu-central-1.amazonaws.com",
  },
};

const args = Object.fromEntries(process.argv.slice(3).reduce((a, x, i, arr) => (x.startsWith("--") ? [...a, [x.slice(2), arr[i + 1]]] : a), []));
const mode = process.argv[2];

async function snRpc(method, params) {
  const r = await fetch(SN_RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${JSON.stringify(j.error)}`);
  return j.result;
}

const u256 = (lo, hi) => pad(toHex((BigInt(hi) << 128n) | BigInt(lo)), { size: 32 });
const eqAddr = (a, b) => BigInt(a) === BigInt(b);

/// The Starknet mailbox's Dispatch event -> the canonical Hyperlane message bytes (same bytes on every chain).
function snMessageFromDispatch(data) {
  // data: sender(lo,hi) dest recipient(lo,hi) | Message{version nonce origin sender(lo,hi) dest recipient(lo,hi) body{size, n, words}}
  let i = 5;
  const version = Number(data[i++]); const nonce = Number(data[i++]); const origin = Number(data[i++]);
  const sender = u256(data[i], data[i + 1]); i += 2;
  const destination = Number(data[i++]);
  const recipient = u256(data[i], data[i + 1]); i += 2;
  const bodySize = Number(data[i++]); const n = Number(data[i++]);
  const words = data.slice(i, i + n).map((w) => pad(toHex(BigInt(w)), { size: 16 }));
  // Cairo Bytes: 16-byte big-endian words; a short last word holds its bytes at the high end (right-padded)
  const body = bodySize === 0 ? "0x" : slice(concat(words), 0, bodySize);
  const message = encodePacked(["uint8", "uint32", "uint32", "bytes32", "uint32", "bytes32", "bytes"], [version, nonce, origin, sender, destination, recipient, body]);
  return { version, nonce, origin, sender, destination, recipient, body, message };
}

function digest(origin, merkleHook, root, index, messageId) {
  const domainHash = keccak256(encodePacked(["uint32", "bytes32", "string"], [origin, merkleHook, "HYPERLANE"]));
  const inner = keccak256(encodePacked(["bytes32", "bytes32", "uint32", "bytes32"], [domainHash, root, index, messageId]));
  return hashMessage({ raw: inner }); // EIP-191, as CheckpointLib.digest
}

async function checkpoints(origin, index, messageId) {
  const out = {};
  for (const [v, url] of Object.entries(BUCKETS[origin])) {
    try {
      const r = await fetch(`${url}/checkpoint_${index}_with_id.json`);
      if (!r.ok) { out[v] = { error: `HTTP ${r.status}` }; continue; }
      const j = await r.json();
      const cp = j.value.checkpoint;
      const sig = j.serialized_signature;
      const id = j.value.message_id;
      const merkleHook = pad(cp.merkle_tree_hook_address, { size: 32 });
      const d = digest(cp.mailbox_domain, merkleHook, cp.root, cp.index, id);
      const signer = await recoverAddress({ hash: d, signature: sig });
      out[v] = { url, root: cp.root, index: cp.index, merkleHook, messageId: id, signature: sig, signer, ok: eqAddr(signer, v) && BigInt(id) === BigInt(messageId) && cp.mailbox_domain === origin };
    } catch (e) {
      out[v] = { error: String(e.message || e) };
    }
  }
  return out;
}

const ISM_ABI = parseAbi([
  "function moduleType() view returns (uint8)",
  "function route(bytes) view returns (address)",
  "function modulesAndThreshold(bytes) view returns (address[], uint8)",
  "function validatorsAndThreshold(bytes) view returns (address[], uint8)",
]);

/// Metadata for `ism` on the destination, walking the tree like Hyperlane's relayer. Returns { meta, tree }.
async function buildMetadata(client, ism, message, cps, blockNumber) {
  const call = (functionName, a = []) => client.readContract({ address: ism, abi: ISM_ABI, functionName, args: a, blockNumber });
  const t = Number(await call("moduleType"));
  if (t === 1) { // ROUTING
    const next = await call("route", [message]);
    const sub = await buildMetadata(client, next, message, cps, blockNumber);
    return { meta: sub.meta, tree: { ism, type: "routing", next: sub.tree } };
  }
  if (t === 2) { // AGGREGATION: (uint32 start, uint32 end) per module, then the concatenated sub-metadata
    const [mods, threshold] = await call("modulesAndThreshold", [message]);
    const subs = [];
    let have = 0;
    for (const m of mods) {
      if (have >= Number(threshold)) { subs.push(null); continue; }
      try {
        const s = await buildMetadata(client, m, message, cps, blockNumber);
        subs.push(s); have++;
      } catch (e) {
        subs.push(null);
      }
    }
    if (have < Number(threshold)) throw new Error(`aggregation ${ism}: only ${have}/${threshold} sub-modules buildable`);
    let off = 8 * mods.length;
    const ranges = []; const parts = [];
    for (const s of subs) {
      if (!s) { ranges.push(0, 0); continue; }
      const len = size(s.meta);
      ranges.push(off, off + len); parts.push(s.meta); off += len;
    }
    const meta = concat([encodePacked(ranges.map(() => "uint32"), ranges), ...parts]);
    return { meta, tree: { ism, type: "aggregation", threshold: Number(threshold), modules: mods, subs: subs.map((s) => s && s.tree) } };
  }
  if (t === 5) { // MESSAGE_ID_MULTISIG: merkleHook 32 | root 32 | index 4 | signatures in validator-set order
    const [vals, threshold] = await call("validatorsAndThreshold", [message]);
    const picked = [];
    let ref = null;
    for (const v of vals) {
      const c = cps[v.toLowerCase()];
      if (!c || !c.ok) continue;
      if (ref && (c.root !== ref.root || c.index !== ref.index)) continue;
      ref = ref || c;
      picked.push({ v, sig: c.signature });
      if (picked.length === Number(threshold)) break;
    }
    if (picked.length < Number(threshold)) throw new Error(`message-id multisig ${ism}: ${picked.length}/${threshold} signatures`);
    const meta = concat([ref.merkleHook, ref.root, encodePacked(["uint32"], [ref.index]), ...picked.map((p) => p.sig)]);
    return { meta, tree: { ism, type: "messageIdMultisig", threshold: Number(threshold), validators: vals, signers: picked.map((p) => p.v) } };
  }
  if (t === 6) return { meta: "0x", tree: { ism, type: "null (pausable / trusted)" } };
  throw new Error(`module type ${t} at ${ism} not supported (merkle-root multisig needs a proof; the relayer prefers message-id)`);
}

async function snToEvm() {
  const rc = await snRpc("starknet_getTransactionReceipt", { transaction_hash: args.tx });
  const disp = rc.events.find((e) => eqAddr(e.from_address, SN_MAILBOX) && eqAddr(e.keys[0], SN_DISPATCH));
  const did = rc.events.find((e) => eqAddr(e.from_address, SN_MAILBOX) && eqAddr(e.keys[0], SN_DISPATCH_ID));
  const ins = rc.events.find((e) => eqAddr(e.from_address, SN_MERKLE_HOOK));
  if (!disp || !did || !ins) throw new Error("no Dispatch / DispatchId / InsertedIntoTree in that receipt");
  const m = snMessageFromDispatch(disp.data);
  const messageId = keccak256(m.message);
  const eventId = u256(did.data[0], did.data[1]);
  if (BigInt(eventId) !== BigInt(messageId)) throw new Error(`rebuilt id ${messageId} != event ${eventId}`);
  const index = Number(ins.data[ins.data.length - 1]);
  const cps = await checkpoints(SN_DOMAIN, index, messageId);
  const client = createPublicClient({ transport: http(args["dest-rpc"]) });
  const blockNumber = args["fork-block"] ? BigInt(args["fork-block"]) : await client.getBlockNumber();
  const built = await buildMetadata(client, getAddress(args.ism), m.message, cps, blockNumber);
  const fx = {
    kind: "sn-to-evm", originTx: args.tx, starknetBlock: rc.block_number, nonce: m.nonce, origin: m.origin, destination: m.destination,
    sender: m.sender, recipient: m.recipient, body: m.body, message: m.message, messageId, leafIndex: index,
    ism: getAddress(args.ism), destRpcBlock: Number(blockNumber), metadata: built.meta, tree: built.tree, checkpoints: cps,
  };
  writeFileSync(args.out, JSON.stringify(fx, null, 2));
  console.log(JSON.stringify({ messageId, leafIndex: index, signers: Object.entries(cps).map(([v, c]) => [v, c.ok ?? c.error]), metadataBytes: size(built.meta), block: Number(blockNumber) }, null, 1));
}

async function rhOrigin() {
  const client = createPublicClient({ transport: http(RH_RPC) });
  const rc = await client.getTransactionReceipt({ hash: args.tx });
  const abi = parseAbi(["event Dispatch(address indexed sender, uint32 indexed destination, bytes32 indexed recipient, bytes message)", "event InsertedIntoTree(bytes32 messageId, uint32 index)"]);
  let message, index;
  for (const l of rc.logs) {
    try { const d = decodeEventLog({ abi, data: l.data, topics: l.topics }); if (d.eventName === "Dispatch") message = d.args.message; if (d.eventName === "InsertedIntoTree") index = d.args.index; } catch {}
  }
  if (!message) throw new Error("no Dispatch in that receipt");
  const messageId = keccak256(message);
  const cps = await checkpoints(RH_DOMAIN, Number(index), messageId);
  const fx = { kind: "rh-origin", originTx: args.tx, block: Number(rc.blockNumber), message, messageId, leafIndex: Number(index), checkpoints: cps };
  writeFileSync(args.out, JSON.stringify(fx, null, 2));
  console.log(JSON.stringify({ messageId, leafIndex: Number(index), signers: Object.entries(cps).map(([v, c]) => [v, c.ok ?? c.error]) }, null, 1));
}

(mode === "sn-to-evm" ? snToEvm() : mode === "rh-origin" ? rhOrigin() : Promise.reject(new Error("mode: sn-to-evm | rh-origin"))).catch((e) => { console.error(e); process.exit(1); });
