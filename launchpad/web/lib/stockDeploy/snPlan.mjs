// STARKPad stock route B, Starknet side: the PURE plan generator shared by the CLI
// (contracts/script/stockroute/sn-deploy-plan.mjs) and the owner's web deploy console (/owner/stocks-deploy).
// Moved here verbatim from sn-deploy-plan.mjs on 2026-12-11 so both build byte-identical calldata; the CLI keeps its
// file checks, the on-chain collision read and its printing. No network, no key, no filesystem in this module.
//
// WHAT THE ADDRESSES DEPEND ON (audit 2026-12-11, Starknet L5): SnRhIsm, ZeroFeeHook and every S- address are a
// function of the deployer and the salt ONLY. They do NOT depend on the route (see sn-deploy-plan.mjs).
import { hash, byteArray as BA } from "starknet";
import { keccak256, encodeAbiParameters, parseAbiParameters, concat, getContractAddress, pad, getAddress } from "viem";

// ── Starknet mainnet (read 2026-12-09; re-read with sn-verify-routeb.mjs before signing) ──
export const SN = {
  udc: "0x02ceed65a4bd731034c01113685c831b01c15d7d432f71afb1cf1634b53a2125",
  mailbox: "0x05520a179658bd81e19d4e41abce2bc397bab5af302dadea70d8918c3cbdcea8",
  defaultHook: "0x03de4fa3b415b90bd11749f6c0e5fc610a02db2ff903182c446c965975988869", // protocol fee, 10.178 STRK
  strk: "0x04718f5a0fc34cc1af16a1cdee98ffb20c31f5cd61d6ab07201858f4287c938d",
  cls: {
    messageIdMultisig: "0x46d251c80927a20d2967b0b6923ee642355c8f596ce8f9e62e910d8b972a639",
    synthetic: "0x030e4a76333c45038320b6dcd0e2327eec72983de6e16513152d97277290dc7d",
    protocolFee: "0x581b6e9286bdf7d09e9fe31ead26d567ae08740641baac61133fad117738318",
  },
};
export const RH = { domain: 4663, mailbox: "0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7" };
// Robinhood validators, ascending: SnRhIsm stores them in this order and signatures must follow it (T-S1, T-H3)
export const RH_VALIDATORS = [
  "0x4f977A59fDc2D9e39f6D780A84D5b4aDD1495a36", // Mitosis
  "0xa2adc5fb1ecdbb65a4ffdc92a6fb6210a5181eee", // Enigma
  "0xA5962eFA3ec138Bf7CA8f7fDe86b7ee32E24bf03", // Abacus Works
  "0xc9ec22da8648563a42882dfe3dcfc004e2d1e842", // Luganodes
];
export const THRESHOLD = 3; // D1
export const GAS_TO_HOME = 250_000n; // destination gas the copy records for Robinhood (design §6)
export const DEFAULT_SALT = 0x5374524f75746542n; // "StROuteB"
/** keccak256 of contracts/crosschain/hyperlane/HypERC20Collateral.hex (the pinned collateral router code). */
export const COLLATERAL_CODE_HASH = "0x144597a7352e41385b1f6dfe7c639fe741d271560091c4f5da3575af7461219e";

// v1 = S-USDG + the 16 focus tickers (design §6, owner-approved D8)
export const V1 = [
  ["USDG", "S-Global Dollar", 6, "0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168"],
  ["AAPL", "S-Apple", 18, "0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9"],
  ["COIN", "S-Coinbase", 18, "0x6330D8C3178a418788dF01a47479c0ce7CCF450b"],
  ["COST", "S-Costco", 18, "0x4EA005168D7F09a7A0Ba9D1DEf21a479950E44C2"],
  ["CRCL", "S-Circle Internet Group", 18, "0xdF0992E440dD0be65BD8439b609d6D4366bf1CB5"],
  ["GOOGL", "S-Alphabet Class A", 18, "0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3"],
  ["META", "S-Meta Platforms", 18, "0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35"],
  ["MSFT", "S-Microsoft", 18, "0xe93237C50D904957Cf27E7B1133b510C669c2e74"],
  ["MSTR", "S-Strategy Inc.", 18, "0xec262a75e413fAfD0dF80480274532C79D42da09"],
  ["MU", "S-Micron Technology", 18, "0xfF080c8ce2E5feadaCa0Da81314Ae59D232d4afD"],
  ["NVDA", "S-NVIDIA", 18, "0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC"],
  ["PLTR", "S-Palantir Technologies", 18, "0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A"],
  ["QQQ", "S-Invesco QQQ", 18, "0xD5f3879160bc7c32ebb4dC785F8a4F505888de68"],
  ["SGOV", "S-iShares 0-3 Month Treasury Bond", 18, "0x92FD66527192E3e61d4DDd13322Aa222DE86F9B5"],
  ["SPY", "S-SPDR S&P 500 ETF Trust", 18, "0x117cc2133c37B721F49dE2A7a74833232B3B4C0C"],
  ["TSLA", "S-Tesla", 18, "0x322F0929c4625eD5bAd873c95208D54E1c003b2d"],
  ["TSM", "S-Taiwan Semiconductor Manufacturing", 18, "0x58FfE4a942d3885bAa22D7520691F611EF09e7AA"],
];

// wave 3 (owner 2026-12-15: silver, gold, Anthropic). NEVER reorder or edit V1 above: a V1 item's index is its salt and
// its step id. Wave 3 items live in `plan.w3`, beside `plan.items`, with salts after V1's (baseSalt + 16 + 17 + k), so
// nothing derived for the 19 deployed items changes. Each token read on Robinhood Chain 2026-12-15: the issuer's own
// 283-byte proxy (same code hash as AAPL), 18 decimals, multiplier 1.0; names and symbols below are permanent.
export const W3 = [
  ["SLV", "S-iShares Silver Trust", 18, "0x411eFb0E7f985935DAec3D4C3ebaEa0d0AD7D89f"],
  ["GLD", "S-SPDR Gold Trust", 18, "0xC9a981FEE1F9DEc688bb123ccDeCc63D0deBFC4e"],
  ["ANT", "S-Anthropic", 18, "0xbbB6c29bCc3a1028A2B54310DF73F4F7A3bcB373"],
];

export const felt = (x) => "0x" + BigInt(x).toString(16);
export const u256 = (x) => [felt(BigInt(x) & ((1n << 128n) - 1n)), felt(BigInt(x) >> 128n)];
/** Cairo ByteArray calldata: [full 31-byte words count, ...words, pending word, pending length]. */
export const byteArray = (s) => {
  const ba = BA.byteArrayFromString(s);
  return [felt(ba.data.length), ...ba.data.map(felt), felt(ba.pending_word), felt(ba.pending_word_len)];
};

/** The Robinhood collateral router each S- token enrolls (RhStockRoute.routerAddress): CREATE2 from the route.
 *  `collateralCode` = the hex of HypERC20Collateral.hex (checked against COLLATERAL_CODE_HASH). */
export function routerOf(route, token, collateralCode) {
  if (keccak256(collateralCode) !== COLLATERAL_CODE_HASH) throw new Error("collateral hex changed");
  return getContractAddress({
    opcode: "CREATE2", from: getAddress(route), salt: pad(token, { size: 32 }),
    bytecode: concat([collateralCode, encodeAbiParameters(parseAbiParameters("address, uint256, uint256, address"), [token, 1n, 1n, RH.mailbox])]),
  });
}

/** The whole plan: 19 items (SnRhIsm, ZeroFeeHook, then the 17 S- tokens in V1 order), each ONE multicall
 *  (UDC deploy_contract unique + setup + renounce_ownership). Returns { deployer, route, salt, items, snRhIsm, zeroFeeHook }.
 *  `salt` may be a hex string, a bigint or undefined (the default "StROuteB"). */
export function buildSnPlan({ deployer, route, salt, collateralCode }) {
  const deployerFelt = felt(deployer);
  const baseSalt = BigInt(salt ?? DEFAULT_SALT);
  /** Address of a UDC `unique` deploy from `deployer`. */
  const udcAddress = (classHash, s, ctor) =>
    felt(hash.calculateContractAddressFromHash(hash.computePedersenHash(deployerFelt, felt(s)), classHash, ctor, SN.udc));
  const udcCall = (classHash, s, ctor) => ({ to: SN.udc, fn: "deploy_contract", calldata: [classHash, felt(s), "0x1", felt(ctor.length), ...ctor] });

  const plan = { deployer: deployerFelt, route: getAddress(route), salt: felt(baseSalt), items: [] };

  // 1. SnRhIsm: 3 of 4 Robinhood validators, then renounced (the class has no validator/threshold setter anyway)
  const ismCtor = [deployerFelt, felt(RH_VALIDATORS.length), ...RH_VALIDATORS.map(felt), felt(THRESHOLD)];
  const ismSalt = baseSalt;
  const snRhIsm = udcAddress(SN.cls.messageIdMultisig, ismSalt, ismCtor);
  plan.items.push({ what: "SnRhIsm (pinned 3/4 Robinhood validators)", address: snRhIsm, calls: [udcCall(SN.cls.messageIdMultisig, ismSalt, ismCtor), { to: snRhIsm, fn: "renounce_ownership", calldata: [] }] });

  // 2. ZeroFeeHook: Hyperlane's protocol-fee class with max fee 0 and fee 0 (D3), renounced
  const hookCtor = [...u256(0), ...u256(0), deployerFelt, deployerFelt, SN.strk];
  const hookSalt = baseSalt + 1n;
  const zeroFeeHook = udcAddress(SN.cls.protocolFee, hookSalt, hookCtor);
  plan.items.push({ what: "ZeroFeeHook (protocol fee 0, max 0)", address: zeroFeeHook, calls: [udcCall(SN.cls.protocolFee, hookSalt, hookCtor), { to: zeroFeeHook, fn: "renounce_ownership", calldata: [] }] });

  // 3. one S- token per v1 ticker
  const sItem = ([ticker, name, decimals, token], k) => {
    const ctor = [felt(decimals), SN.mailbox, ...u256(0), ...byteArray(name), ...byteArray(`S-${ticker}`), SN.defaultHook, snRhIsm, deployerFelt];
    const s = baseSalt + 16n + BigInt(k);
    const address = udcAddress(SN.cls.synthetic, s, ctor);
    const router = routerOf(plan.route, token, collateralCode);
    return {
      what: `${name} / S-${ticker} (${decimals} dp) <- Robinhood ${token}`, ticker, token, router, address,
      calls: [
        udcCall(SN.cls.synthetic, s, ctor),
        { to: address, fn: "enroll_remote_routers", calldata: ["0x1", felt(RH.domain), "0x1", ...u256(router)] },
        // set_destination_gas(Some([(4663, 250000)]), None, None)
        { to: address, fn: "set_destination_gas", calldata: ["0x0", "0x1", felt(RH.domain), ...u256(GAS_TO_HOME), "0x1", "0x1"] },
        { to: address, fn: "renounce_ownership", calldata: [] },
      ],
    };
  };
  V1.forEach((x, k) => plan.items.push(sItem(x, k)));
  // wave 3: the same multicall shape, kept OUT of `items` (see W3)
  const w3 = W3.map((x, k) => sItem(x, V1.length + k));
  return { ...plan, snRhIsm, zeroFeeHook, w3 };
}

/** The sncast multicall TOML body for one item's calls (exactly what sn-deploy-plan.mjs writes after its header). */
export const snToml = (calls) => calls.map((c) => `[[call]]\ncall_type = "invoke"\ncontract_address = "${c.to}"\nfunction = "${c.fn}"\ninputs = [${c.calldata.map((x) => `"${x}"`).join(", ")}]\n`).join("\n");
/** The TOML file name of item `k` (sn-00-snrhism.toml ... sn-18-tsm.toml). */
export const snTomlName = (it, k) => `sn-${String(k).padStart(2, "0")}-${(it.ticker ?? it.what.split(" ")[0]).toLowerCase()}.toml`;
/** The whole TOML file as the CLI writes it, `path` = the path printed in its header comment. */
export const snTomlFile = (it, path) => `# ${it.what}\n# expected address ${it.address}\n# sncast --account <OWNER> multicall run --path ${path}\n\n` + snToml(it.calls);

/** A wallet call list (wallet_addInvokeTransaction shape) for one plan item: the same calls, the same calldata. */
export const walletCalls = (it) => it.calls.map((c) => ({ contract_address: c.to, entry_point: c.fn, calldata: [...c.calldata] }));

/** The on-chain collision rule of sn-deploy-plan.mjs (L5), on injected reads: `classAt(a)` -> bigint (0n = nothing
 *  there; any read error must throw), `enrolled(a)` -> bigint router enrolled for 4663 (-1n unreadable).
 *  Returns { refuse } or { taken: [text], deployed: Set<address> } (an S- already deployed FOR THIS ROUTE is fine). */
export async function collisionCheck(plan, { classAt, enrolled }) {
  const taken = [];
  const deployed = new Set();
  for (const it of plan.items) {
    const cls = await classAt(it.address);
    if (cls === 0n) continue;
    if (!it.ticker) { taken.push(`${it.what}: already deployed at ${it.address} (same deployer and salt)`); deployed.add(it.address); continue; }
    const e = await enrolled(it.address);
    deployed.add(it.address);
    if (e !== BigInt(it.router)) return { refuse: `S-${it.ticker} already exists at ${it.address} and is enrolled to router ${e < 0n ? "(unreadable)" : "0x" + e.toString(16).padStart(40, "0")}, not to this route's ${it.router}.\nThat address was created by an earlier plan with the same deployer and salt. Pass a new --salt.` };
    taken.push(`S-${it.ticker}: already deployed at ${it.address} for THIS route (its multicall is done; do not send it again)`);
  }
  return { taken, deployed };
}
