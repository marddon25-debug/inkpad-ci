// STARKPad stock route B, owner's web deploy console (/owner/stocks-deploy): the PURE step machine. It mirrors the
// "Day 1" block of docs/STOCK_ROUTE_B_GO.md one signature at a time. No network, no wallet, no key here: the page
// gathers `facts` from chain reads (plus a local progress record that holds no secret) and asks this module what may
// happen next. Rules enforced here (pinned by web/scripts/stock-deploy-console.test.mjs):
//   - strict order: a step is offered only when every earlier step is done AND green; a red check never advances;
//   - every signing step names its signer (owner EVM, relay-owner EVM, owner Starknet) and its chain (4663 / Starknet
//     mainnet); any other account or chain is refused;
//   - idempotent and resumable: "done" comes from chain reads, so a reload or a lost record resumes at the right step;
//     a transaction already sent (hash in the record, no receipt yet) is waited on, never signed again;
//   - the embedded build artifacts must hash to the keccak printed with them, or nothing is signed.
import { concat, encodeFunctionData, encodePacked, getAddress, getContractAddress, isAddress, keccak256, parseAbi } from "viem";
import { buildSnPlan, snTomlName, walletCalls, V1, W3 } from "./snPlan.mjs";
import {
  CHAIN_ID, USDG, SPY, DAY1, routeConfig, routeInitcode, relayInitcode, deployRouteData, saleShareData, setKeeperData, addVenueKyberData,
  setOperatorData, KEEPER_FLOAT_WEI, SALE_SHARE_BPS_DEFAULT, snTokenBytes32, WINDOW,
} from "./rhRoute.mjs";

export const SN_MAINNET = "0x534e5f4d41494e"; // "SN_MAIN"
export const ROUTE_RUNTIME_SIZE = 24_388; // measured on the rehearsal fork; also derived from the artifact
/** Every v1 token on Robinhood by ticker (snPlan V1: [ticker, …, …, token]). */
/** @type {Record<string, string>} */
const TOKENS = Object.fromEntries([...V1, ...W3].map((x) => [String(x[0]), getAddress(String(x[3]))]));
/** Wave 3 (owner 2026-12-15): silver, gold, Anthropic. Each: its S- token on Starknet, then its route in two halves. */
/** @type {string[]} */
export const WAVE3 = W3.map((x) => String(x[0]));
/** A Starknet signing step: one of the 19 first items (sn-NN) or a wave 3 S- token (w3sn-<T>). */
export const isSnItemId = (id) => /^(sn-\d\d|w3sn-[A-Z]+)$/.test(id);
/** Wave 2 (owner 2026-12-13: from the web, not rh-wave2.sh): the 15 stocks after USDG and SPY, each at $250,000 per hour. */
/** @type {string[]} */
export const WAVE2 = V1.map((x) => x[0]).filter((t) => !DAY1.includes(t)).map(String);
/** The relay owner's ETH before it can deploy the relay (~1.1M gas at Robinhood's price is far less; this leaves margin
 *  for relay-operator and a wallet that reserves gas limit x max fee). */
export const RELAY_OWNER_MIN_WEI = 300_000_000_000_000n; // 0.0003 ETH (the page asks for about 0.0005)
// The route's creation (~59.5 KB with its arguments) is over EIP-3860's standard 49,152 bytes: the Robinhood node takes it,
// but browser wallets refuse a top-level creation that size (2026-12-13, live console step 3). So the owner sends a plain
// CALL to Arachnid's deterministic CREATE2 deployer (on Robinhood: code checked by the page), data = salt ++ initcode,
// which wallets do not size-check. Safe: RhStockRoute's constructor never reads msg.sender (owner, guardian and pauser
// come from its Config), and anyone replaying the same salt + initcode only creates the identical contract owned by the
// owner. The address is fixed by (deployer, salt, initcode), so a lost tab finds the route with no nonce to remember.
export const CREATE2_DEPLOYER = "0x4e59b44847b379578588920cA78FbF26c0B4956C";
/** One salt per route owner: keccak256("STARKPad stock route B" ++ owner). */
export const routeSalt = (owner) => keccak256(encodePacked(["string", "address"], ["STARKPad stock route B", getAddress(owner)]));
/** The route's creation code with its Config arguments (what CREATE2 runs). */
export const routeCreation = (inputs, artifacts) =>
  routeInitcode({ abi: artifacts.route.abi, bytecode: artifacts.route.bytecode }, routeConfig({ owner: inputs.owner, guardian: inputs.guardian, pauser: inputs.pauser, feeRecipient: inputs.feeRecipient }));
/** Where the route lands: CREATE2(deployer, routeSalt(owner), keccak(creation)). */
export const routeAddress = (inputs, artifacts) =>
  getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt: routeSalt(inputs.owner), bytecode: routeCreation(inputs, artifacts) });

/**
 * @typedef {{ id: string; chain: "rh" | "sn" | null; signer: "owner" | "relayOwner" | "snOwner" | null; title: string; item?: number; ticker?: string; w3?: number }} Step
 * @typedef {Step & { status: "done" | "ready" | "pending" | "red" | "blocked"; reason?: string }} StepState
 * @typedef {{ hash: string; status: "sent" | "ok" | "failed"; at: number }} SentTx
 * @typedef {{ guardian?: string; pauser?: string; relayOwner?: string; keeper?: string; feeRecipient?: string }} RecordInputs
 * @typedef {{ v: number; sent: Record<string, SentTx>; route: string | null; relay: string | null; routeNonce: number | null; relayNonce: number | null; blocks: Record<string, number>; salt: string | null; planRoute: string | null; planDeployer: string | null; inputs: RecordInputs }} DeployRecord
 */

/** The steps, in the order the owner sees them. `signer`: owner | relayOwner | snOwner | null (no signature).
 *  @returns {Step[]} */
export function stepList() {
  /** @type {Step[]} */
  const s = [
    { id: "inputs", chain: null, signer: null, title: "Addresses and roles" },
    { id: "estimate", chain: "rh", signer: null, title: "Robinhood: ask the node to estimate the route creation" },
    { id: "deploy", chain: "rh", signer: "owner", title: "Robinhood: deploy RhStockRoute (1 transaction)" },
    { id: "plan", chain: "sn", signer: null, title: "Starknet: build the plan (19 multicalls) and check it" },
  ];
  const names = ["SnRhIsm (3 of 4 Robinhood validators)", "ZeroFeeHook (fee 0)", ...["USDG", "AAPL", "COIN", "COST", "CRCL", "GOOGL", "META", "MSFT", "MSTR", "MU", "NVDA", "PLTR", "QQQ", "SGOV", "SPY", "TSLA", "TSM"].map((t) => `S-${t}`)];
  names.forEach((n, k) => s.push({ id: `sn-${String(k).padStart(2, "0")}`, chain: "sn", signer: "snOwner", item: k, title: `Starknet ${k + 1} of 19: ${n}` }));
  s.push({ id: "sn-verify", chain: "sn", signer: null, title: "Starknet: verify all 19 (sn-verify, ALL GREEN)" });
  for (const t of DAY1) {
    s.push({ id: `route-${t}`, chain: "rh", signer: "owner", ticker: t, title: `Robinhood: addRoute ${t}, part 1 of 2 (deployRoute, $250,000 per hour)` });
    s.push({ id: `share-${t}`, chain: "rh", signer: "owner", ticker: t, title: `Robinhood: addRoute ${t}, part 2 of 2 (setSaleShare 8000)` });
  }
  s.push(
    { id: "routes-verify", chain: "sn", signer: null, title: "Both chains: verify the USDG and SPY routes (sn-verify)" },
    { id: "wire-keeper", chain: "rh", signer: "owner", title: "Robinhood: wire, part 1 of 2 (setKeeper(keeper, true))" },
    { id: "wire-kyber", chain: "rh", signer: "owner", title: "Robinhood: wire, part 2 of 2 (Kyber as venue 1)" },
    { id: "fund-keeper", chain: "rh", signer: "owner", title: "Robinhood: send the keeper 0.01 ETH" },
    { id: "relay-deploy", chain: "rh", signer: "relayOwner", title: "Robinhood: deploy RhKeeperRelay (relay-owner wallet)" },
    { id: "relay-operator", chain: "rh", signer: "relayOwner", title: "Robinhood: relay setOperator(keeper, true) (relay-owner wallet)" },
    { id: "relay-keeper", chain: "rh", signer: "owner", title: "Robinhood: setKeeper(relay, true) (owner wallet)" },
    { id: "final-check", chain: "rh", signer: null, title: "Both chains: check + relay check + web config (ALL GREEN)" },
  );
  // wave 2: the other 15 stocks, at $250,000/h from the start (no raise needed), then all 17 verified together
  WAVE2.forEach((t, k) => {
    s.push({ id: `route-${t}`, chain: "rh", signer: "owner", ticker: t, title: `Robinhood: stock ${k + 1} of 15, addRoute ${t}, part 1 of 2 (deployRoute, $250,000 per hour)` });
    s.push({ id: `share-${t}`, chain: "rh", signer: "owner", ticker: t, title: `Robinhood: stock ${k + 1} of 15, addRoute ${t}, part 2 of 2 (setSaleShare 8000)` });
  });
  s.push({ id: "wave2-verify", chain: "rh", signer: null, title: "Both chains: verify all 17 routes (check + sn-verify, ALL GREEN)" });
  // wave 3: the S- tokens first (one Starknet signature for all three with the batch button), then each route
  WAVE3.forEach((t, k) => s.push({ id: `w3sn-${t}`, chain: "sn", signer: "snOwner", item: V1.length + 2 + k, w3: k, ticker: t, title: `Starknet: new asset ${k + 1} of ${WAVE3.length}, S-${t}` }));
  WAVE3.forEach((t, k) => {
    s.push({ id: `route-${t}`, chain: "rh", signer: "owner", ticker: t, title: `Robinhood: new asset ${k + 1} of ${WAVE3.length}, addRoute ${t}, part 1 of 2 (deployRoute, $250,000 per hour)` });
    s.push({ id: `share-${t}`, chain: "rh", signer: "owner", ticker: t, title: `Robinhood: new asset ${k + 1} of ${WAVE3.length}, addRoute ${t}, part 2 of 2 (setSaleShare 8000)` });
  });
  s.push({ id: "wave3-verify", chain: "rh", signer: null, title: `Both chains: verify the ${WAVE3.length} new routes (check + sn-verify + web config, ALL GREEN)` });
  // owner 2026-12-13: the Day 1 routes were signed at $1,000/h; raise each to $250,000/h. SStockGuardIsm.queueLoosen
  // (owner), then applyLoosen (anyone) once LOOSEN_DELAY (2 days) has passed; the guardian can cancel in between.
  for (const t of DAY1) s.push({ id: `raise-${t}`, chain: "rh", signer: "owner", ticker: t, title: `Robinhood: raise ${t}'s release cap to $250,000 per hour, part 1 of 2 (queueLoosen; 2-day wait)` });
  for (const t of DAY1) s.push({ id: `apply-${t}`, chain: "rh", signer: "owner", ticker: t, title: `Robinhood: raise ${t}'s release cap, part 2 of 2 (applyLoosen, after the 2-day wait)` });
  return s;
}
export const STEP_IDS = stepList().map((s) => s.id);

const addr = (a) => (typeof a === "string" && isAddress(a, { strict: false }) && BigInt(a) !== 0n ? getAddress(a) : null);
const feltOk = (a) => { try { return typeof a === "string" && /^0x[0-9a-fA-F]{1,64}$/.test(a) && BigInt(a) !== 0n && BigInt(a) < 2n ** 251n; } catch { return false; } };

/** Input validation: every address valid and non-zero; owner, guardian, pauser, relay owner and keeper all different;
 *  the fee recipient is not the keeper. Returns a list of problems (empty = fine). */
export function validateInputs(i) {
  const errs = [];
  const roles = { owner: "owner (connected wallet)", guardian: "guardian", pauser: "pauser", relayOwner: "relay owner", keeper: "keeper", feeRecipient: "fee recipient" };
  const v = {};
  for (const [k, label] of Object.entries(roles)) { v[k] = addr(i?.[k]); if (!v[k]) errs.push(`${label}: not a valid non-zero address`); }
  if (!feltOk(i?.snOwner)) errs.push("Starknet owner account: connect the Starknet wallet");
  const distinct = ["owner", "guardian", "pauser", "relayOwner", "keeper"];
  for (let a = 0; a < distinct.length; a++) for (let b = a + 1; b < distinct.length; b++) {
    const x = v[distinct[a]], y = v[distinct[b]];
    if (x && y && x === y) errs.push(`${roles[distinct[a]]} and ${roles[distinct[b]]} are the same address: every role is its own key`);
  }
  if (v.feeRecipient && v.keeper && v.feeRecipient === v.keeper) errs.push("fee recipient is the keeper: `check` refuses a fee recipient that is a keeper");
  return errs;
}

/** Who must sign `step`, as an address (EVM checksummed / Starknet felt), or null. */
export function requiredSigner(step, inputs) {
  if (step.signer === "owner") return addr(inputs.owner);
  if (step.signer === "relayOwner") return addr(inputs.relayOwner);
  if (step.signer === "snOwner") return feltOk(inputs.snOwner) ? "0x" + BigInt(inputs.snOwner).toString(16).padStart(64, "0") : null;
  return null;
}

/** May the connected wallet sign `step` now? ctx = { evmAccount, evmChainId, walletNodeOk, snAccount, snChainId }.
 *  walletNodeOk: the wallet's node answers the same block hash as the page's node (false = a wallet on another
 *  4663 network, e.g. mainnet while rehearsing on a fork). Returns { ok } or { ok: false, reason }. */
export function canSign(step, inputs, ctx) {
  const want = requiredSigner(step, inputs);
  if (!want) return { ok: false, reason: "this step signs nothing" };
  if (step.chain === "rh") {
    if (Number(ctx.evmChainId) !== CHAIN_ID) return { ok: false, reason: `the wallet is on chain ${ctx.evmChainId ?? "?"}: switch it to Robinhood Chain (${CHAIN_ID}). Nothing is sent to any other chain.` };
    if (ctx.walletNodeOk === false) return { ok: false, reason: "the wallet's Robinhood node is not the node this page reads (block hashes differ): point the wallet at the right network" };
    if (!ctx.evmAccount || getAddress(ctx.evmAccount) !== want) {
      const who = step.signer === "relayOwner" ? "the relay-owner wallet" : "the owner wallet";
      return { ok: false, reason: `switch your wallet's account to ${who} ${want}${ctx.evmAccount ? ` (connected: ${getAddress(ctx.evmAccount)})` : ""}` };
    }
    return { ok: true };
  }
  if (step.chain === "sn") {
    if (!ctx.snChainId || BigInt(ctx.snChainId) !== BigInt(SN_MAINNET)) return { ok: false, reason: "the Starknet wallet is not on Starknet mainnet (SN_MAIN)" };
    if (!ctx.snAccount || BigInt(ctx.snAccount) !== BigInt(want)) return { ok: false, reason: `connect the Starknet account ${want}: every Starknet address in the plan is derived from it` };
    return { ok: true };
  }
  return { ok: false, reason: "unknown chain" };
}

/** Recomputes the keccak of each embedded creation code and refuses on any mismatch (a tampered or stale bundle). */
export function verifyArtifacts(a) {
  const errs = [];
  for (const k of ["route", "relay"]) {
    if (!a?.[k]?.bytecode || keccak256(a[k].bytecode) !== a[k].keccak) errs.push(`${k} creation code does not hash to its printed keccak ${a?.[k]?.keccak ?? "?"}`);
  }
  if (!a?.collateral?.code || keccak256(a.collateral.code) !== a.collateral.keccak) errs.push("collateral code does not hash to its printed keccak");
  if (a?.route?.runtime?.size !== ROUTE_RUNTIME_SIZE) errs.push(`route runtime size ${a?.route?.runtime?.size} is not the audited ${ROUTE_RUNTIME_SIZE}`);
  return errs;
}

/** The Starknet plan for these inputs (the CLI's generator, same calldata). */
export const planFor = (inputs, route, artifacts, salt) => buildSnPlan({ deployer: inputs.snOwner, route, salt, collateralCode: artifacts.collateral.code });

/** The transaction a signing step sends, fully built and decoded for display. `f` = facts (route, guard, plan,
 *  routers, relay, caps). Returns { chain, from, to, data, value, decoded } (EVM) or { chain: "sn", calls, decoded }. */
export function buildTx(stepId, inputs, f, artifacts) {
  const step = stepList().find((s) => s.id === stepId);
  if (!step || !step.signer) throw new Error(`${stepId} signs nothing`);
  const from = requiredSigner(step, inputs);
  const evm = (to, data, decoded, value = 0n) => ({ chain: "rh", chainId: CHAIN_ID, from, to, data, value, decoded });
  if (stepId === "deploy") {
    const cfg = routeConfig({ owner: inputs.owner, guardian: inputs.guardian, pauser: inputs.pauser, feeRecipient: inputs.feeRecipient });
    const initcode = routeCreation(inputs, artifacts), salt = routeSalt(inputs.owner);
    const expect = getContractAddress({ opcode: "CREATE2", from: CREATE2_DEPLOYER, salt, bytecode: initcode });
    return { ...evm(CREATE2_DEPLOYER, concat([salt, initcode]), { fn: "CREATE2 deployer call: new RhStockRoute(Config)", args: { ...cfg, salt, creates: expect }, creationKeccak: artifacts.route.keccak }), initcode, salt, expect };
  }
  if (step.chain === "sn") {
    const it = step.w3 !== undefined ? f.plan?.w3?.[step.w3] : f.plan?.items?.[step.item];
    if (!it) throw new Error("build the Starknet plan first");
    return { chain: "sn", from, calls: walletCalls(it), expect: it.address, toml: snTomlName(it, step.item), decoded: it.calls.map((c) => ({ to: c.to, fn: c.fn, calldata: c.calldata })) };
  }
  const need = (x, what) => { if (!x) throw new Error(`${what} is not known yet`); return x; };
  if (stepId.startsWith("route-")) {
    const t = step.ticker, it = need([...(f.plan?.items ?? []), ...(f.plan?.w3 ?? [])].find((x) => x.ticker === t), `the plan's S-${t}`), cap = need(f.caps?.[t], `${t}'s capacity`);
    return evm(need(f.route, "the route"), deployRouteData(TOKENS[t], it.address, artifacts.collateral.code, cap),
      { fn: "deployRoute(address,bytes32,bytes,address,uint128,uint64)", args: { token: TOKENS[t], snToken: snTokenBytes32(it.address), code: `HypERC20Collateral (${artifacts.collateral.keccak})`, hook: "0x0 (D2: mailbox default)", capacity: String(cap), window: "3600" } });
  }
  if (stepId.startsWith("raise-") || stepId.startsWith("apply-")) {
    const t = step.ticker, router = need(f.routers?.[t], `${t}'s router`), guard = need(f.guard, "the route's SStockGuardIsm");
    if (stepId.startsWith("apply-")) return evm(guard, encodeFunctionData({ abi: LOOSEN_ABI, functionName: "applyLoosen", args: [router] }), { fn: "SStockGuardIsm.applyLoosen(address)", args: { router } });
    const cap = need(f.caps?.[t], `${t}'s $250,000 capacity`);
    return evm(guard, encodeFunctionData({ abi: LOOSEN_ABI, functionName: "queueLoosen", args: [router, cap, WINDOW] }),
      { fn: "SStockGuardIsm.queueLoosen(address,uint128,uint64)", args: { router, capacity: String(cap), window: String(WINDOW) } });
  }
  if (stepId.startsWith("share-")) {
    const t = step.ticker, router = need(f.routers?.[t], `${t}'s router`);
    return evm(need(f.guard, "the guard"), saleShareData(router), { fn: "setSaleShare(address,uint16)", args: { router, bps: SALE_SHARE_BPS_DEFAULT } });
  }
  if (stepId === "wire-keeper") return evm(need(f.route, "the route"), setKeeperData(inputs.keeper, true), { fn: "setKeeper(address,bool)", args: { keeper: getAddress(inputs.keeper), on: true } });
  if (stepId === "wire-kyber") return evm(need(f.route, "the route"), addVenueKyberData(), { fn: "addVenue(uint8,(address,address,uint8,bool))", args: { id: 1, venue: "(Kyber 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5, same, kind 1 = Kyber, enabled)" } });
  if (stepId === "fund-keeper") return evm(getAddress(inputs.keeper), "0x", { fn: "plain ETH transfer", args: { to: getAddress(inputs.keeper), value: "0.01 ETH" } }, KEEPER_FLOAT_WEI);
  if (stepId === "relay-deploy") return evm(null, relayInitcode({ abi: artifacts.relay.abi, bytecode: artifacts.relay.bytecode }, need(f.route, "the route"), inputs.relayOwner), { fn: "new RhKeeperRelay(route, relayOwner)", args: { route: f.route, owner: getAddress(inputs.relayOwner) }, creationKeccak: artifacts.relay.keccak });
  if (stepId === "relay-operator") return evm(need(f.relay, "the relay"), setOperatorData(inputs.keeper, true), { fn: "setOperator(address,bool)", args: { operator: getAddress(inputs.keeper), on: true } });
  if (stepId === "relay-keeper") return evm(need(f.route, "the route"), setKeeperData(need(f.relay, "the relay"), true), { fn: "setKeeper(address,bool)", args: { keeper: f.relay, on: true } });
  throw new Error(`no transaction for ${stepId}`);
}

/** The local progress record keeps ONLY public facts: addresses, hashes, numbers, nonces. Anything else is dropped,
 *  so nothing secret can ever be stored by accident. */
const HEX = /^0x[0-9a-fA-F]{1,64}$/;
/**
 * @param {any} r
 * @returns {DeployRecord}
 */
export function sanitizeRecord(r) {
  /** @type {DeployRecord} */
  const out = { v: 1, sent: {}, route: null, relay: null, routeNonce: null, relayNonce: null, blocks: {}, salt: null, planRoute: null, planDeployer: null, inputs: {} };
  if (!r || typeof r !== "object") return out;
  for (const k of ["route", "relay", "planRoute"]) if (addr(r[k])) out[k] = getAddress(r[k]);
  // the role addresses typed once (public addresses only; the Starknet account as a felt)
  for (const k of ["guardian", "pauser", "relayOwner", "keeper", "feeRecipient"]) if (addr(r.inputs?.[k])) out.inputs[k] = getAddress(r.inputs[k]);
  for (const k of ["routeNonce", "relayNonce"]) if (Number.isSafeInteger(r[k]) && r[k] >= 0) out[k] = r[k];
  if (typeof r.salt === "string" && HEX.test(r.salt)) out.salt = r.salt;
  // the Starknet account the plan was made for (every S- address derives from it): a felt, lowercase 0x + 64 hex
  if (feltOk(r.planDeployer)) out.planDeployer = "0x" + BigInt(r.planDeployer).toString(16).padStart(64, "0");
  for (const [id, s] of Object.entries(r.sent ?? {})) {
    if (!STEP_IDS.includes(id) || !s || typeof s.hash !== "string" || !HEX.test(s.hash)) continue;
    out.sent[id] = { hash: s.hash, status: ["sent", "ok", "failed"].includes(s.status) ? s.status : "sent", at: Number.isFinite(s.at) ? s.at : 0 };
  }
  for (const [id, b] of Object.entries(r.blocks ?? {})) if (STEP_IDS.includes(id) && Number.isSafeInteger(b)) out.blocks[id] = b;
  return out;
}

/** May `stepId` be broadcast now, given the record? A hash sent and not yet resolved blocks a second signature. */
export function mayBroadcast(stepId, record) {
  const s = record?.sent?.[stepId];
  if (!s) return { ok: true };
  if (s.status === "failed") return { ok: true };
  if (s.status === "ok") return { ok: false, reason: "this step's transaction already succeeded" };
  return { ok: false, reason: `a transaction for this step was already sent (${s.hash}): waiting for its receipt instead of signing again` };
}

/** The whole wizard's state. `facts[id]` = { done: bool, green: bool, lines?: [...] } from chain reads (the page's
 *  reads; `green` false = a check is red). Returns { steps: [{ ...step, status, reason }], current } where status is
 *  done | ready | pending | red | blocked and `current` is the first step that is not done. Never "ready" after a red. */
/**
 * @param {{ inputs: any; facts: any; record: any; artifactsOk?: boolean }} a
 * @returns {{ steps: StepState[]; current: string | null }}
 */
export function deriveState({ inputs, facts, record, artifactsOk = true }) {
  const steps = stepList();
  const problems = validateInputs(inputs ?? {});
  let blocked = null;
  const out = steps.map((s) => {
    if (blocked) return { ...s, status: "blocked", reason: blocked };
    if (s.id === "inputs") {
      // a wallet that is simply not connected (EVM owner or Starknet account empty) is "connect it", never red
      const unconnected = problems.length && problems.every((p) => (CONNECT_EVM.test(p) && !inputs?.owner) || (CONNECT_SN.test(p) && !inputs?.snOwner));
      if (unconnected) {
        blocked = "connect the wallets first";
        const sn = problems.some((p) => CONNECT_SN.test(p));
        const reason = [!inputs?.owner ? "connect the owner wallet (EVM)" : "", sn ? `connect the Starknet account ${record?.planDeployer ?? "you plan with"}` : ""].filter(Boolean).join("; ");
        return { ...s, status: "pending", reason };
      }
      if (problems.length) { blocked = "fix the addresses first"; return { ...s, status: "red", reason: problems.join("; ") }; }
      if (!artifactsOk) { blocked = "the embedded build artifacts do not match their keccak"; return { ...s, status: "red", reason: blocked }; }
      return { ...s, status: "done" };
    }
    const fct = facts?.[s.id];
    if (fct?.done && fct.green !== false) return { ...s, status: "done" };
    if (fct?.done && fct.green === false) { blocked = `${s.title}: a check is red`; return { ...s, status: "red", reason: "done on chain, but a check is red: nothing goes on until it is green" }; }
    const sent = record?.sent?.[s.id];
    if (sent && sent.status === "ok") { blocked = "reading the chain"; return { ...s, status: "pending", reason: `confirmed (${sent.hash}): reading the chain to check it` }; }
    if (sent && sent.status !== "failed") { blocked = "waiting for a receipt"; return { ...s, status: "pending", reason: `sent ${sent.hash}: waiting for the success receipt` }; }
    // waiting on the owner (a wallet to connect): pending with the reason, nothing after it
    if (fct?.wait) { blocked = fct.reason ?? "waiting"; return { ...s, status: "pending", reason: fct.reason ?? "" }; }
    if (fct && fct.green === false) { blocked = `${s.title}: red`; return { ...s, status: "red", reason: fct.reason ?? "a check is red" }; }
    blocked = "the step above is not done";
    return { ...s, status: "ready", reason: fct?.reason ?? "" };
  });
  const current = out.find((s) => s.status !== "done")?.id ?? null;
  return { steps: out, current };
}

// ───────── Starknet step facts (pure, so the page and the tests share them) ─────────
// A step whose contract is NOT deployed yet (or that could not be read just now) is pending: { done: false, green: true },
// never red. deriveState turns any { green: false } into red and blocks everything after it, so only a check about a
// contract that IS on chain may go red. (2026-12-13: step "Starknet 2 of 19: ZeroFeeHook" showed red before it was
// signed, because the head check also reports the hook's lines, all FAIL while it isn't deployed; and an item whose
// class read failed on a flaky RPC was red, not "try again".)
const linesGreen = (lines) => (lines ?? []).every((l) => l.ok !== false);
/** SnRhIsm / ZeroFeeHook. `deployed` true | false | null (unknown); `lines` the head check's output; `prefix` this head's. */
export function snHeadFact(deployed, lines, prefix) {
  if (deployed === null) return { done: false, green: true, reason: "could not read Starknet just now: reload to check again" };
  if (!deployed) return { done: false, green: true };
  const own = (lines ?? []).filter((l) => l.what.startsWith(prefix));
  return { done: true, green: linesGreen(own), lines: own };
}
/** An S- token item. `cls` = its class hash on chain: 0n = not deployed (no fact), null = unknown, else compared with
 *  `expected`; `lines` = sn-verify's lines for that ticker. */
export function snItemFact(cls, expected, lines) {
  if (cls === 0n) return null;
  if (cls === null) return { done: false, green: true, reason: "could not read Starknet just now: reload to check again" };
  return { done: true, green: cls === expected && linesGreen(lines), lines: lines ?? [] };
}

// ───────── Starknet batch: every remaining Starknet step in the fewest transactions (owner 2026-12-13) ─────────
// The 19 items are UDC deploys with unique=1 (address = f(owner account, salt, class, calldata)) plus owner calls on the
// new contract, and the plan precomputes every address, so a later item's calldata already names an earlier item's
// address. One Starknet multicall is atomic: all of its items land or none does. The single-step path is unchanged.
/** The Starknet steps one batch may sign now, in plan order. Only when the CURRENT step is a ready Starknet item (so
 *  everything before it, including the plan check, is done), and only items the chain has just been read to NOT hold
 *  (fact { done: false } with no "could not read" reason) and that have no sent transaction awaiting a receipt or
 *  already confirmed. Anything already deployed, red, unread or pending stays out. */
export function snBatchIds(state, facts, record) {
  const cur = state?.steps?.find((s) => s.id === state.current);
  if (!cur || cur.status !== "ready" || !isSnItemId(cur.id)) return [];
  const ids = [];
  for (const s of state.steps) {
    if (!isSnItemId(s.id) || STEP_IDS.indexOf(s.id) < STEP_IDS.indexOf(cur.id)) continue;
    const fct = facts?.[s.id];
    if (!fct || fct.done || fct.green === false || fct.reason) continue;
    if (!mayBroadcast(s.id, record).ok) continue;
    ids.push(s.id);
  }
  return ids;
}
/** `ids` split, in order, into `k` chunks as even as possible (the first ones one item longer). */
export function chunkIds(ids, k) {
  const n = ids.length, out = [];
  if (!n) return out;
  k = Math.max(1, Math.min(k, n));
  let at = 0;
  for (let j = 0; j < k; j++) { const len = Math.floor(n / k) + (j < n % k ? 1 : 0); out.push(ids.slice(at, at + len)); at += len; }
  return out;
}
/** One multicall for `ids`: each item's calls exactly as buildTx gives them for that step, concatenated in plan order. */
export function buildSnBatch(ids, inputs, f, artifacts) {
  if (!ids.length) throw new Error("no Starknet step to batch");
  const txs = ids.map((id) => buildTx(id, inputs, f, artifacts));
  const from = txs[0].from;
  if (txs.some((t) => t.chain !== "sn" || BigInt(t.from) !== BigInt(from))) throw new Error("a batch is Starknet steps of one signer only");
  return { chain: "sn", from, ids: [...ids], calls: txs.flatMap((t) => t.calls), expect: txs.map((t) => t.expect), decoded: txs.flatMap((t) => t.decoded) };
}

// ───────── the Starknet account the plan belongs to (2026-12-13) ─────────
// The plan's addresses all derive from the connected Starknet account. A wallet that dropped (a site update reloads it)
// or sits on another account is "connect the right account": pending, never red, and a refresh with the right
// account turns the step green again on its own.
const CONNECT_EVM = /^owner \(connected wallet\): /;
const CONNECT_SN = /^Starknet owner account: connect/;
/** null = the connected account is the plan's; else the pending plan fact. `expected` = record.planDeployer (null when
 *  this browser never proved one), `connected` = the connected Starknet account (may be empty). */
export function planAccountFact(expected, connected) {
  const want = feltOk(expected) ? "0x" + BigInt(expected).toString(16).padStart(64, "0") : null;
  if (!feltOk(connected)) return { done: false, green: true, wait: true, reason: `connect the Starknet account ${want ?? "you plan with"}: the plan is derived from it` };
  if (want && BigInt(connected) !== BigInt(want)) return { done: false, green: true, wait: true, reason: `connect the Starknet account ${want}: the plan is derived from it (connected: ${"0x" + BigInt(connected).toString(16).padStart(64, "0")})` };
  return null;
}
/** The account a plan is proven to belong to: its deployer, once its first item (SnRhIsm) is on chain at the plan's
 *  address. null = not proven (nothing is recorded). */
export function provenPlanDeployer(plan, facts) {
  return plan && facts?.["sn-00"]?.done && feltOk(plan.deployer) ? "0x" + BigInt(plan.deployer).toString(16).padStart(64, "0") : null;
}

// ───────── raising a route's release cap (queueLoosen, then applyLoosen after LOOSEN_DELAY) ─────────
const LOOSEN_ABI = parseAbi(["function queueLoosen(address router, uint128 capacity, uint64 window)", "function applyLoosen(address router)"]);
/** A route counts as raised (no more raise needed) at or above this capacity: USDG 250,000e6; SPY 100 shares (well past
 *  the $1,000 it was signed with, and SPY's $250K is ~352 shares at today's price). */
export const RAISED_MIN = { USDG: 250_000_000_000n, SPY: 100n * 10n ** 18n };
/** The raise facts for one route from its chain state: `cap` = capacityOf, `pending` = [capacity, window, notBefore],
 *  `nowS` = latest block time. Returns { raise, apply } facts (either may be undefined = not done, nothing to say).
 *  @returns {{ raise?: { done: boolean; green: boolean; lines?: { what: string; ok: boolean }[] }; apply?: { done: boolean; green: boolean; wait?: boolean; reason?: string } }} */
export function raiseFacts(t, cap, pending, nowS, ceiling) {
  const [pc, pw, nb] = (pending ?? [0n, 0n, 0n]).map((x) => BigInt(x));
  const raised = BigInt(cap) >= RAISED_MIN[t];
  if (nb === 0n) return raised ? { raise: { done: true, green: true }, apply: { done: true, green: true } } : {};
  const sane = pc !== 0n && pc <= ceiling && pw === WINDOW;
  const line = { what: `queued: capacity ${pc} per ${pw} s, applies from ${new Date(Number(nb) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`, ok: sane };
  const raise = { done: true, green: sane, lines: [line] };
  if (!sane) return { raise };
  if (BigInt(nowS) < nb) return { raise, apply: { done: false, green: true, wait: true, unlockAt: Number(nb), reason: `unlocks at ${new Date(Number(nb) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC (2 days after queueing); then sign the apply. The guardian can cancel until then.` } };
  return { raise, apply: { done: false, green: true, reason: "unlocked: sign applyLoosen to put the new cap in force" } };
}

// ───────── a check that could not read the chain is not a red check ─────────
/** 2026-12-13: sn-verify (like the CLI) prints an unreadable value as FAIL. On the page that turned a rate-limited
 *  relay into a red, blocking step although every check was green on chain. If any read failed during the check and
 *  the check is not green, the step is pending and read again (`retry`), never red. A check that read everything and
 *  still fails stays red. */
export function unreadFact(fact, unread) {
  if (!fact || fact.green || !unread) return fact;
  return { done: false, green: true, wait: true, retry: true, lines: fact.lines, reason: `${unread} read(s) failed just now (the RPC is rate-limited), so this is not checked yet: reading again` };
}

/** The owner input: before the route exists, the connected wallet (it signs the deploy); once it exists, the route's
 *  own owner() read from chain, whatever wallet is connected now ("" until that read lands, so nothing is derived
 *  from the wrong account in between). */
export function ownerInput(route, routeOwner, connected) {
  if (!route) return connected ?? "";
  return routeOwner && String(routeOwner.route).toLowerCase() === String(route).toLowerCase() ? routeOwner.owner : "";
}

/** relay-deploy's funding fact: pending (never red) while the relay owner holds less than RELAY_OWNER_MIN_WEI. */
export function relayFundFact(relayOwner, balanceWei) {
  if (balanceWei === null || balanceWei === undefined) return { done: false, green: true, wait: true, reason: `reading the relay-owner wallet's ETH balance (${relayOwner})` };
  if (BigInt(balanceWei) >= RELAY_OWNER_MIN_WEI) return null;
  return { done: false, green: true, wait: true, reason: `fund the relay-owner wallet ${relayOwner} with about 0.0005 ETH on Robinhood first (it holds ${Number(BigInt(balanceWei)) / 1e18} ETH); this step opens once it holds 0.0003 ETH` };
}

// ───────── proven steps, remembered in this browser (owner 2026-12-14: "each step takes me 5 min" on every reload) ─────────
/** Steps whose proof stays true once proven on chain (renounced tokens, routes, roles, the relay, the checks over them).
 *  Not: inputs/estimate (local), the raises (time-bound), anything waiting. fund-keeper IS kept: the keeper spends its
 *  float on gas, so its balance dropping later must not reopen the step. */
export const isProvenId = (id) => /^(deploy|plan|sn-\d\d|sn-verify|route-\w+|share-\w+|routes-verify|wire-keeper|wire-kyber|fund-keeper|relay-deploy|relay-operator|relay-keeper|final-check|wave2-verify|w2v-[A-Za-z0-9]+|w3sn-[A-Z]+|wave3-verify)$/.test(id);
/** The proof is only valid for this exact deployment: route, plan (deployer, salt, every S- address and router) and the
 *  role inputs. Any change gives another key, so nothing proven for one set of addresses is shown for another. */
export function provenKey({ fork, route, plan, inputs }) {
  if (!route || !plan) return null;
  const parts = {
    v: 1, fork: !!fork, route: String(route).toLowerCase(), deployer: String(plan.deployer).toLowerCase(), salt: String(plan.salt ?? ""),
    items: (plan.items ?? []).map((it) => `${it.ticker ?? ""}:${String(it.address).toLowerCase()}:${String(it.router ?? "").toLowerCase()}`),
    roles: ["owner", "guardian", "pauser", "feeRecipient", "keeper", "relayOwner"].map((k) => String(inputs?.[k] ?? "").toLowerCase()),
  };
  return `starkpad:stocks-deploy:proven:${keccak256(new TextEncoder().encode(JSON.stringify(parts)))}`;
}
/** Adds every proven (done, green, not waiting) step of `facts` to `prev`; keeps what was proven before.
 *  A step already remembered keeps its first proof time. */
export function rememberProven(prev, facts, nowIso) {
  const out = { ...(prev ?? {}) };
  for (const [id, f] of Object.entries(facts ?? {})) {
    if (!isProvenId(id) || !f || !f.done || !f.green || f.wait) continue;
    if (!out[id]) out[id] = { ...f, provenAt: nowIso };
  }
  return out;
}
/** The background re-check: a remembered step is dropped ONLY when a full read definitively says it is not green
 *  (done and red, nothing waiting). A failed or missing read never undoes a step. Returns { proven, dropped }. */
export function reconcileProven(prev, fullFacts) {
  const proven = { ...(prev ?? {}) }, dropped = [];
  for (const id of Object.keys(proven)) {
    const f = fullFacts?.[id];
    if (f && f.done && !f.green && !f.wait && !f.retry) { delete proven[id]; dropped.push(id); }
  }
  return { proven, dropped };
}
/** Only the JSON-safe parts of a remembered fact (lines, reason, webConfig, provenAt) go to localStorage. */
export function sanitizeProven(x) {
  const out = {};
  if (!x || typeof x !== "object") return out;
  for (const [id, f] of Object.entries(x)) {
    if (!isProvenId(id) || !f || f.done !== true || f.green !== true || f.wait) continue;
    out[id] = { done: true, green: true, provenAt: typeof f.provenAt === "string" ? f.provenAt : "",
      lines: Array.isArray(f.lines) ? f.lines.filter((l) => l && typeof l.what === "string").map((l) => ({ ok: l.ok === true ? true : l.ok === null ? null : false, what: l.what, ...(typeof l.extra === "string" ? { extra: l.extra } : {}) })) : [],
      ...(typeof f.webConfig === "string" ? { webConfig: f.webConfig } : {}) };
  }
  return out;
}

// ───────── the Starknet owner account is pinned, not "whatever wallet is connected" (owner 2026-12-14, u75) ─────────
const felt64 = (x) => "0x" + BigInt(x).toString(16).padStart(64, "0");
/** The Starknet account the plan is derived from: the recorded plan deployer (proven on chain), else the STARKPad owner
 *  account (the only account this page serves); in fork mode with neither, the connected account. A different or
 *  missing wallet never changes it, so it never sends the walk back to "build the plan". */
export function snOwnerFor({ planDeployer, ownerAccount, connected, fork }) {
  if (feltOk(planDeployer)) return felt64(planDeployer);
  if (!fork && feltOk(ownerAccount)) return felt64(ownerAccount);
  return feltOk(connected) ? felt64(connected) : "";
}
/** One plain line when the connected Starknet wallet is not the owner account (null when it is, or none is connected).
 *  Only Starknet signatures need that account; the Robinhood steps go on. */
export function snWalletNote(owner, connected) {
  if (!feltOk(owner) || !feltOk(connected) || BigInt(owner) === BigInt(connected)) return null;
  const s = (x) => { const h = felt64(x); return `${h.slice(0, 6)}…${h.slice(-4)}`; };
  return `Starknet wallet ${s(connected)} is not the owner account ${s(owner)}; Robinhood steps continue`;
}

// ───────── the live mainnet deployment, so a browser that lost its local record finds it again (2026-12-14) ─────────
/** Public addresses only, all read from chain on 2026-12-14 (route CREATE2 from these roles = ROUTE, checked). The walk
 *  re-verifies every one of them on chain (deploy step: code + owner/guardian/pauser/fee recipient = these inputs);
 *  nothing here marks a step done by itself. */
export const KNOWN_MAINNET = Object.freeze({
  route: "0xa2E8647205A0A2123B514202F398E88A99E5970a",
  relay: "0x3D84b3585756F287AD545b4D1DC7105E23314Aa2",
  planDeployer: "0x06c91769d58d6e13267f79c4e69c4329ae684bfb4e7f66b7af3cca6d1ee83ae5",
  blocks: { deploy: 136971952, "relay-deploy": 137400022 },
  inputs: { guardian: "0x55B6c9915948E17FeCf3a70AbA67f3DD954AFa4C", pauser: "0x27b5a272636371Ed6Df3c4a570B0D1aCdC56741c",
    feeRecipient: "0xbEb88D9C755A5d97A285FaE067039c2210000000", keeper: "0x801811317ab1D41AAB0B10a96F1B4157a378977F",
    relayOwner: "0x93Bf67a0723D028D5DeA49309BbF152DABb6de21" },
});
/** A mainnet record with no route (cleared storage, another browser or site): fill in the live deployment. Only empty
 *  fields are filled; a record that has its own route (or a sent deploy) is returned as is. */
export function seedKnown(rec, known = KNOWN_MAINNET) {
  const r = sanitizeRecord(rec);
  // the live route: its Starknet plan is the one deployed (deployer 0x06c9…3ae5, the default salt "StRouteB"; all 19
  // addresses read live on 2026-12-14). A stale browser record never overrides that plan for this route.
  if (r.route && r.route.toLowerCase() === known.route.toLowerCase())
    return sanitizeRecord({ ...r, salt: null, planRoute: known.route, planDeployer: known.planDeployer, relay: r.relay ?? known.relay,
      blocks: { ...known.blocks, ...r.blocks }, inputs: { ...known.inputs, ...r.inputs } });
  if (r.route || r.sent?.deploy) return r;
  return sanitizeRecord({ ...r, route: known.route, relay: r.relay ?? known.relay, planRoute: r.planRoute ?? known.route,
    planDeployer: r.planDeployer ?? known.planDeployer, blocks: { ...known.blocks, ...r.blocks }, inputs: { ...known.inputs, ...r.inputs } });
}
