// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {VmSafe} from "forge-std/Vm.sol";
import {RhStockRoute} from "../src/stockroute/RhStockRoute.sol";
import {SStockGuardIsm} from "../src/stockroute/SStockGuardIsm.sol";
import {RhBoxBase} from "../src/stockroute/RhBoxBase.sol";
import {RhKeeperRelay} from "../src/stockroute/RhKeeperRelay.sol";
import {
    Venue, VENUE_KYBER, SN_DOMAIN, IHypCollateral, ILayerswapDepository
} from "../src/stockroute/lib/Types.sol";

interface IHypMailboxView {
    function localDomain() external view returns (uint32);
    function defaultIsm() external view returns (address);
}

/// @title StockRouteBDeploy: the Robinhood Chain side of STARKPad stock route B (docs/STOCK_ROUTE_B_DESIGN.md §13)
/// @notice No key lives here. The owner signs at run time with his own signer, e.g.
///           --account <keystore> --sender <owner>   or   --ledger --sender <owner>
///         Every step prints what it will do and what it did; `check` is read-only and must print ALL GREEN.
///
///   OWNER MAY BE A SAFE / MULTISIG (audit 2026-12-11 L-3; recommended before listing more than the launch set):
///     Step 4 (the deploy) is sent by ANY funded key: the owner is the OWNER variable, not the sender. Use
///       --account <DEPLOYER> --sender <DEPLOYER address>   with OWNER=<Safe address>.
///     Steps 7 and 9 are owner calls. When the route's owner has code (a Safe), `addRoute` and `wire` do NOT broadcast:
///     they simulate the calls as the Safe, print each (to, data) and write a Safe Transaction Builder batch to
///     script/stockroute/out/safe-<step>.json. Load that file in the Safe app (Transaction Builder), sign, execute.
///     Run them WITHOUT --broadcast and with --sender <Safe address>. `check` is unchanged.
///     OWNER, GUARDIAN, PAUSER and every keeper must be four different addresses; the contracts and `check` enforce it.
///
///   Step 4  core (RhStockRoute deploys SStockGuardIsm + the three box implementations in the same transaction):
///     OWNER=0x.. GUARDIAN=0x.. PAUSER=0x.. FEE_RECIPIENT=0x.. [MAX_LS_DEPOSIT=1000000000] \
///     forge script script/StockRouteBDeploy.s.sol --rpc-url $RH_RPC --account <OWNER> --sender $OWNER --broadcast
///     (the Layerswap Depository is pinned below: verified 2026-12-10, docs/STOCK_ROUTE_B_LAYERSWAP.md)
///     Audit round 3 R3-10: the creation's initcode (~59 KB) is over the EIP-3860 standard limit and forge's local
///     simulation does NOT enforce that limit. Right before the broadcast the script sends eth_estimateGas for the
///     creation, with the final constructor arguments, to the --rpc-url node and stops if the node refuses. It prints
///     the estimate; if forge's own gas limit is under "estimate + 15%", re-run with --gas-estimate-multiplier 130.
///   Step 5  routers to enroll on Starknet (read-only):
///     forge script script/StockRouteBDeploy.s.sol --sig "predict(address)" $ROUTE --rpc-url $RH_RPC
///   Step 7  one route per token, after its S- token exists on Starknet (capacity in raw units = $10k at deploy price,
///           $100 for the P1-P6 probe; ROUTEB_HOOK unset/0x0 = the mailbox default hook, decision D2; `check` reads the same var):
///     forge script script/StockRouteBDeploy.s.sol --sig "addRoute(address,address,bytes32,uint128)" \
///       $ROUTE $TOKEN $S_TOKEN $CAPACITY --rpc-url $RH_RPC --account <OWNER> --sender $OWNER --broadcast --skip-simulation
///     --skip-simulation is REQUIRED here: forge's second simulation pass re-runs each transaction at the project's
///     berlin EVM, where the pinned (cancun) collateral cannot be created (NotActivated -> DeployFailed). The first pass
///     (cancun, see _cancun) has already executed it against live state; the node estimates gas and runs cancun.
///     Equivalent without forge: cast send $ROUTE "deployRoute(address,bytes32,bytes,address,uint128,uint64)" \
///       $TOKEN $S_TOKEN $(cat crosschain/hyperlane/HypERC20Collateral.hex) 0x0000000000000000000000000000000000000000 $CAPACITY 3600
///   Step 9  keeper + the one venue (Kyber, id 1; the generic LI.FI venue is NOT enrolled, audit L-4):
///     forge script script/StockRouteBDeploy.s.sol --sig "wire(address,address)" $ROUTE $KEEPER ... --broadcast
///   Step 9b (optional, v1.1 one-tx sell) keeper relay, deployed BY ITS OWN COLD KEY (routeb-relay-owner), then the
///     owner makes it a keeper. The broadcaster becomes the relay's owner: never the route owner, guardian or pauser
///     (`check` fails), and never the keeper (a leaked keeper could re-add itself as operator after RA-A1 step 1):
///     forge script script/StockRouteBDeploy.s.sol --sig "relay(address,address)" $ROUTE $KEEPER_OPERATOR \
///       --rpc-url $RH_RPC --account routeb-relay-owner --sender $RELAY_OWNER --broadcast
///     cast send $ROUTE "setKeeper(address,bool)" $RELAY true --rpc-url $RH_RPC --account <OWNER>
///   Step 8  verify (read-only): KEEPERS=0x..,0x.. [RELAY_OPERATORS=0x..] [ROUTEB_EXPECT=USDG,SPY] \
///             [SN_PLAN=script/stockroute/out/sn-plan.json  (must be inside contracts/: forge fs_permissions)] \
///             forge script ... --sig "check(address)" $ROUTE
///           It reads every venue id, both pending owners, the whole keeper list, the route count and each router's
///           enrolled S- token (against the Starknet plan) and fails on anything it could not read (audit L-2).
///           Round 3: with a relay keeper, RELAY_OPERATORS=0x.. is required (each must be an operator and none may be
///           the owner, guardian or pauser); an open sale reserve is a FAIL; the code of the route, the guard and the
///           three box implementations must equal the built artifacts (immutables masked): run it from the deployed tree.
///           Run it again after EVERY role change (setKeeper, setPauser, setGuardian, setOperator).
///   Rehearsal of 4+7+9 on the live state, never broadcast: --sig "rehearse()" --sender $OWNER --fork-url $RH_RPC
///     --skip-simulation (must print ALL GREEN; without the flag forge's berlin second pass reports DeployFailed)
contract StockRouteBDeploy is Script {
    // ── Robinhood Chain mainnet (chain id 4663), measured 2026-12-09 (design §15) ──
    uint256 constant CHAIN_ID = 4663;
    address constant USDG = 0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168;
    address constant MAILBOX = 0x3a867fCfFeC2B790970eeBDC9023E75B0a172aa7;
    address constant KYBER = 0x6131B5fae19EA4f9D964eAc0408E4408b66337b5;
    bytes32 constant COLLATERAL_CODE_HASH = 0x144597a7352e41385b1f6dfe7c639fe741d271560091c4f5da3575af7461219e;
    string constant COLLATERAL_HEX = "crosschain/hyperlane/HypERC20Collateral.hex";
    // Layerswap's Robinhood Depository (Sourcify exact match, not a proxy; pulls caller -> whitelisted solver, owner
    // EOA 0xB6103502...f399 can pause / change solvers but cannot take funds). Verified 2026-12-10.
    address constant LS_DEPOSITORY = 0xE226E4825CB215aBaFAd98fdd400583eAb6a594f;

    // ── owner-approved defaults (2026-12-09, design §14 D5-D7); D9/D10 stay open and are not encoded here ──
    uint16 constant MAX_FEE_BPS = 100; // D5: hard cap 1%, permanent
    /// Owner decision 2026-12-11: the platform fee starts at 0.5%. Env ROUTEB_FEE_BPS overrides; the owner changes it
    /// later with `setFeeBps` (0 to MAX_FEE_BPS). An order never pays more than the feeBps in its own signed hash.
    uint16 constant FEE_BPS_DEFAULT = 50;
    uint256 constant MAX_KEEPER_FEE = 1e6; // $1 cap (orders carry $0.25 buy / $0.10 sell)
    uint64 constant RESCUE_DELAY = 2 hours; // D7 (a Layerswap rescue: one deposit, capped by maxLsDeposit)
    // audit L-1: a PAY_TO_EVM rescue is bounded by no cap, so the veto gets 12 h instead of 2 h. Owner decision,
    // permanent: RESCUE_DELAY_EVM env (seconds), within [RESCUE_DELAY, 3 days].
    uint64 constant RESCUE_DELAY_EVM_DEFAULT = 12 hours;
    // audit H1: refund / return / sweep / flush are keeper-only for this long after an order can no longer fill, then
    // open to anyone. 24 h = a full day for the user to see a stuck order and ask for a rescue (which then blocks those
    // exits) before a stranger can push it into the Robinhood -> Starknet lane; and equal to RESCUE_WINDOW. Owner
    // decision, permanent: EXIT_GRACE env (seconds), within [1 hour, 7 days].
    uint64 constant EXIT_GRACE_DEFAULT = 24 hours;
    // audit M-1: share of each route's hourly capacity kept for sales the keeper announced (SStockGuardIsm.setSaleShare;
    // the owner can change it later, instantly; it never changes the total). ROUTEB_SALE_SHARE_BPS overrides.
    uint256 constant SALE_SHARE_BPS_DEFAULT = 8_000;
    uint64 constant MAX_PAUSE = 3 days; // D6
    uint64 constant LOOSEN_DELAY = 2 days; // D6
    uint64 constant WINDOW = 1 hours; // D6: $10k per route per hour
    uint128 constant USDG_CAPACITY = 10_000e6; // D6 for the S-USDG route
    /// `check` refuses a stock route whose hourly bucket exceeds this many shares (18 dp) unless ROUTEB_MAX_SHARES_PER_HOUR
    /// says otherwise: D6 is $10k/h at deploy price (e.g. ~55 NVDA, ~100 SGOV); 100 shares stops a mistyped or
    /// unlimited bucket, and the printed capacity is still read against $10k / price (review C2b).
    uint256 constant STOCK_CAP_CEILING = 100e18;
    uint256 constant GAS_TO_STARKNET = 64_000; // GAS_TO_STARKNET in web/lib/starknet.ts
    uint256 constant SURPLUS_MIN = 500_000; // $0.50
    // Layerswap has no refund-address field: a compromised server could steer a refund. The per-deposit cap bounds
    // that loss to one order's size. Owner decision; $1,000 covers Layerswap's live buy max ($793 on 2026-12-10).
    uint256 constant MAX_LS_DEPOSIT_DEFAULT = 1_000e6;

    function run() external returns (RhStockRoute route) {
        route = _deploy();
    }

    /// Dry run of steps 4, 7 and 9 together, never with --broadcast: deploys the core, two routes (USDG + NVDA, with
    /// placeholder Starknet tokens) and the keeper/venues in forge's local simulation of the live chain, then runs
    /// `check`. Proves the whole sequence executes against the real Mailbox, IGP and pinned collateral bytecode.
    ///   OWNER=.. GUARDIAN=.. FEE_RECIPIENT=.. forge script ... --sig "rehearse()" --sender $OWNER \
    ///     --fork-url $RH_RPC --skip-simulation
    function rehearse() external {
        // review C: placeholder S- tokens must never reach a live chain
        require(
            !vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) && !vm.isContext(VmSafe.ForgeContext.ScriptResume),
            "rehearse() is fork-only: run it without --broadcast"
        );
        RhStockRoute route = _deploy();
        bytes memory code = vm.parseBytes(vm.readFile(COLLATERAL_HEX));
        address nvda = 0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC;
        vm.startBroadcast();
        address ur = route.deployRoute(USDG, bytes32(uint256(keccak256("rehearsal S-USDG")) >> 6), code, address(0), USDG_CAPACITY, WINDOW);
        address nr = route.deployRoute(nvda, bytes32(uint256(keccak256("rehearsal S-NVDA")) >> 6), code, address(0), 50e18, WINDOW);
        route.ISM().setSaleShare(ur, _saleShare());
        route.ISM().setSaleShare(nr, _saleShare());
        address[] memory ks = new address[](1);
        ks[0] = vm.envOr("KEEPER", address(uint160(0xEE9E9)));
        route.setKeeper(ks[0], true);
        route.addVenue(1, Venue(KYBER, KYBER, VENUE_KYBER, true));
        vm.stopBroadcast();
        _check(route, ks, "USDG,NVDA", true);
    }

    function _saleShare() internal view returns (uint16) {
        uint256 bps = vm.envOr("ROUTEB_SALE_SHARE_BPS", SALE_SHARE_BPS_DEFAULT);
        require(bps <= 10_000, "ROUTEB_SALE_SHARE_BPS is in basis points (0-10000)");
        return uint16(bps);
    }

    function _deploy() internal returns (RhStockRoute route) {
        _cancun();
        require(block.chainid == CHAIN_ID, "not Robinhood Chain 4663");
        require(IHypMailboxView(MAILBOX).localDomain() == 4663, "mailbox domain");
        address owner = vm.envAddress("OWNER");
        address guardian = vm.envAddress("GUARDIAN");
        address pauser = vm.envAddress("PAUSER"); // audit L-3: required (the watchdog's pause / rescue-veto key)
        address feeRecipient = vm.envAddress("FEE_RECIPIENT");
        address lsDepository = LS_DEPOSITORY;
        require(lsDepository.code.length != 0, "Layerswap Depository has no code");
        require(!ILayerswapDepository(lsDepository).paused(), "Layerswap Depository is paused");
        require(ILayerswapDepository(lsDepository).getWhitelistedAddresses().length != 0, "Depository has no solver");
        uint256 maxLsDeposit = vm.envOr("MAX_LS_DEPOSIT", MAX_LS_DEPOSIT_DEFAULT);
        require(guardian != owner, "D4: guardian must be a separate key or multisig");
        require(pauser != address(0) && pauser != owner && pauser != guardian, "PAUSER must be its own key");
        // audit L-3: a Safe / multisig owner is supported (see the header). ROUTEB_OWNER_SAFE=1 makes it mandatory.
        if (vm.envOr("ROUTEB_OWNER_SAFE", false)) require(owner.code.length != 0, "ROUTEB_OWNER_SAFE: OWNER has no code");
        uint64 exitGrace = uint64(vm.envOr("EXIT_GRACE", uint256(EXIT_GRACE_DEFAULT)));
        uint64 rescueDelayEvm = uint64(vm.envOr("RESCUE_DELAY_EVM", uint256(RESCUE_DELAY_EVM_DEFAULT)));
        bytes memory code = vm.parseBytes(vm.readFile(COLLATERAL_HEX));
        require(keccak256(code) == COLLATERAL_CODE_HASH, "collateral hex changed");

        RhStockRoute.Config memory c = RhStockRoute.Config({
            usdg: USDG,
            mailbox: MAILBOX,
            feeRecipient: feeRecipient,
            maxFeeBps: MAX_FEE_BPS,
            maxKeeperFee: MAX_KEEPER_FEE,
            lsDepository: lsDepository,
            collateralCodeHash: COLLATERAL_CODE_HASH,
            rescueDelay: RESCUE_DELAY,
            gasToStarknet: GAS_TO_STARKNET,
            surplusMin: SURPLUS_MIN,
            owner: owner,
            guardian: guardian,
            pauser: pauser,
            maxPause: MAX_PAUSE,
            loosenDelay: LOOSEN_DELAY,
            maxLsDeposit: maxLsDeposit,
            exitGrace: exitGrace,
            rescueDelayEvm: rescueDelayEvm,
            feeBps: uint16(vm.envOr("ROUTEB_FEE_BPS", uint256(FEE_BPS_DEFAULT)))
        });
        console2.log("Deploying RhStockRoute (+ SStockGuardIsm + 3 box implementations) with:");
        console2.log("  owner", owner);
        console2.log(owner.code.length != 0 ? "    owner is a contract (Safe / multisig)" : "    owner is an EOA: move to a Safe before listing more than the launch set (audit L-3)");
        console2.log("  exitGrace (s, permanent)", uint256(exitGrace));
        console2.log("  rescueDelayEvm (s, permanent)", uint256(rescueDelayEvm));
        console2.log("  guardian", guardian);
        console2.log("  pauser", pauser);
        console2.log("  feeRecipient (permanent)", feeRecipient);
        console2.log("  platform fee (bps; owner-settable up to 100)", uint256(c.feeBps));
        console2.log("  lsDepository", lsDepository);
        console2.log("  maxLsDeposit (USDG raw, 6 dp)", maxLsDeposit);
        // audit round 3 R3-10: the creation's initcode is over the EIP-3860 standard limit (49,152 bytes) and forge's
        // local simulation does NOT enforce that limit, so a green simulation says nothing about the chain. Ask the
        // node itself, with these exact constructor arguments, right before the broadcast; refuse if it says no.
        _estimateCreation(abi.encodePacked(type(RhStockRoute).creationCode, abi.encode(c)));
        vm.startBroadcast();
        route = new RhStockRoute(c);
        vm.stopBroadcast();
        console2.log("RhStockRoute   ", address(route));
        console2.log("SStockGuardIsm ", address(route.ISM()));
        console2.log("RhBuyBox impl  ", route.BUY_IMPL());
        console2.log("RhSellBox impl ", route.SELL_IMPL());
        console2.log("RhHomeBox impl ", route.HOME_IMPL());
        _predict(route, code);
    }

    /// The standard EIP-3860 initcode limit; Robinhood Chain (an Arbitrum Orbit chain) sets its own, measured to accept
    /// the route's creation on 2026-12-11 (round 2 report). Re-checked by `_estimateCreation` before every broadcast.
    uint256 constant EIP3860_LIMIT = 49_152;

    /// audit round 3 R3-10: `eth_estimateGas` of the route creation on the live node (the --rpc-url / --fork-url), from
    /// the broadcasting sender, with the final constructor arguments. A refusal (vm.rpc reverts on a JSON-RPC error)
    /// stops the script before anything is sent. Prints the estimate and the gas limit to give the transaction.
    function _estimateCreation(bytes memory initcode) internal {
        console2.log("route creation initcode bytes (EIP-3860 standard limit 49152; checked on the node, not locally)", initcode.length);
        string memory params = string.concat('[{"from":"', vm.toString(msg.sender), '","data":"', vm.toString(initcode), '"},"latest"]');
        bytes memory r = vm.rpc("eth_estimateGas", params);
        uint256 gas;
        for (uint256 i; i < r.length; ++i) gas = (gas << 8) | uint8(r[i]);
        require(gas != 0, "eth_estimateGas for the route creation returned nothing: not broadcasting");
        console2.log("  node's eth_estimateGas for the creation", gas);
        console2.log("  give the transaction at least (estimate + 15%)", gas * 115 / 100);
        if (initcode.length > EIP3860_LIMIT) console2.log("  initcode is over the standard limit: the node accepted it today; re-run this right before the broadcast");
    }

    /// Step 5: the Robinhood collateral router every S- token must enroll for domain 4663.
    function predict(address route) external view {
        _predict(RhStockRoute(route), vm.parseBytes(vm.readFile(COLLATERAL_HEX)));
    }

    function _predict(RhStockRoute route, bytes memory code) internal view {
        (string[17] memory tickers, address[17] memory tokens) = _v1();
        for (uint256 i; i < 17; ++i) {
            console2.log(string.concat("router ", tickers[i]), tokens[i], route.routerAddress(code, tokens[i]));
        }
    }

    /// Step 7: one route, after its S- token exists on Starknet and enrolled `predict`'s router.
    function addRoute(address route, address token, bytes32 snToken, uint128 capacity) external returns (address router) {
        _cancun();
        require(block.chainid == CHAIN_ID, "not Robinhood Chain 4663");
        address hook = vm.envOr("ROUTEB_HOOK", address(0)); // D2: 0 = the mailbox default hook (IGP); permanent per route
        uint128 cap = token == USDG && capacity == 0 ? USDG_CAPACITY : capacity;
        require(cap != 0, "capacity (raw units per hour)");
        bytes memory code = vm.parseBytes(vm.readFile(COLLATERAL_HEX));
        console2.log("deployRoute token", token);
        console2.logBytes32(snToken);
        console2.log("capacity per hour (raw)", uint256(cap));
        console2.log("hook", hook);
        RhStockRoute r = RhStockRoute(route);
        SStockGuardIsm g = r.ISM();
        uint16 share = _saleShare();
        console2.log("sale reserve (bps of the capacity)", uint256(share));
        address predicted = r.routerAddress(code, token);
        bytes memory d1 = abi.encodeCall(r.deployRoute, (token, snToken, code, hook, cap, WINDOW));
        bytes memory d2 = abi.encodeCall(g.setSaleShare, (predicted, share));
        if (_ownerIsContract(r)) {
            vm.startPrank(r.owner());
            router = r.deployRoute(token, snToken, code, hook, cap, WINDOW);
            g.setSaleShare(router, share);
            vm.stopPrank();
            _safeBatch("addRoute", route, d1, address(g), d2);
        } else {
            vm.startBroadcast();
            router = r.deployRoute(token, snToken, code, hook, cap, WINDOW);
            g.setSaleShare(router, share);
            vm.stopBroadcast();
        }
        require(router == predicted, "router is not the predicted address");
        console2.log("router", router);
    }

    /// Step 9: the keeper and the ONE venue, Kyber (ids are add-only and a venue can never be removed, so the generic
    /// LI.FI venue the keeper never uses is not enrolled: audit L-4).
    function wire(address route, address keeper) external {
        _cancun();
        require(block.chainid == CHAIN_ID, "not Robinhood Chain 4663");
        RhStockRoute r = RhStockRoute(route);
        require(keeper != r.owner() && keeper != r.guardian() && keeper != r.ISM().pauser(), "keeper must be its own key");
        bool addKyber = r.venue(1).router == address(0);
        bytes memory d1 = abi.encodeCall(r.setKeeper, (keeper, true));
        bytes memory d2 = addKyber ? abi.encodeCall(r.addVenue, (1, Venue(KYBER, KYBER, VENUE_KYBER, true))) : bytes("");
        if (_ownerIsContract(r)) {
            vm.startPrank(r.owner());
            r.setKeeper(keeper, true);
            if (addKyber) r.addVenue(1, Venue(KYBER, KYBER, VENUE_KYBER, true));
            vm.stopPrank();
            _safeBatch("wire", route, d1, route, d2);
        } else {
            vm.startBroadcast();
            r.setKeeper(keeper, true);
            if (addKyber) r.addVenue(1, Venue(KYBER, KYBER, VENUE_KYBER, true));
            vm.stopBroadcast();
        }
    }

    function _ownerIsContract(RhStockRoute r) internal view returns (bool) {
        return r.owner().code.length != 0;
    }

    /// Owner = Safe: nothing is broadcast. The calls were simulated as the Safe above; here they are printed and
    /// written as a Safe Transaction Builder batch (an empty `data2` is left out).
    function _safeBatch(string memory step, address to1, bytes memory data1, address to2, bytes memory data2) internal {
        require(
            !vm.isContext(VmSafe.ForgeContext.ScriptBroadcast) && !vm.isContext(VmSafe.ForgeContext.ScriptResume),
            "the owner is a contract (Safe): run this step without --broadcast and execute the printed batch from the Safe"
        );
        string memory tx1 = string.concat('{"to":"', vm.toString(to1), '","value":"0","data":"', vm.toString(data1), '"}');
        string memory txs = data2.length == 0
            ? tx1
            : string.concat(tx1, ',{"to":"', vm.toString(to2), '","value":"0","data":"', vm.toString(data2), '"}');
        string memory json = string.concat(
            '{"version":"1.0","chainId":"4663","meta":{"name":"STARKPad route B ', step, '"},"transactions":[', txs, "]}"
        );
        string memory path = string.concat("script/stockroute/out/safe-", step, "-", vm.toString(uint256(keccak256(bytes(json))) % 1e8), ".json");
        vm.createDir("script/stockroute/out", true);
        vm.writeFile(path, json);
        console2.log("OWNER IS A SAFE: nothing was sent. Simulated OK as the Safe. Execute this batch from it:");
        console2.log("  file", path);
        console2.log("  to  ", to1);
        if (data1.length <= 1024) console2.logBytes(data1);
        else console2.log("  data: in the file (too long to print)");
        if (data2.length != 0) {
            console2.log("  to  ", to2);
            console2.logBytes(data2);
        }
    }

    /// Step 9b: RhKeeperRelay (Mailbox.process + openAndSell in one transaction; buyMany). Its owner is the broadcaster
    /// (the keeper's cold key or the keeper itself); `operator` is the hot keeper that calls it. The relay holds no
    /// user funds between transactions; the owner must still call route.setKeeper(relay, true).
    function relay(address route, address operator) external returns (RhKeeperRelay k) {
        _cancun();
        require(block.chainid == CHAIN_ID, "not Robinhood Chain 4663");
        RhStockRoute r = RhStockRoute(route);
        // audit round 3 R3-6: the operator (the hot keeper key) is none of the owner, the guardian or the guard's pauser
        require(operator != r.owner() && operator != r.guardian() && operator != r.ISM().pauser(), "operator must be its own key (not owner, guardian or pauser)");
        vm.startBroadcast();
        k = new RhKeeperRelay(RhStockRoute(route), msg.sender);
        if (operator != address(0)) k.setOperator(operator, true);
        vm.stopBroadcast();
        console2.log("RhKeeperRelay", address(k));
        console2.log("  owner", msg.sender);
        console2.log("  operator", operator);
        console2.log("next (owner): setKeeper(relay, true) on", route);
    }

    /// Step 8: read-only verification. Prints one line per check and ALL GREEN only if every one passes AND every
    /// input it needs was given: KEEPERS (the exact keeper list, comma separated) and the Starknet plan file (SN_PLAN,
    /// default script/stockroute/out/sn-plan.json). ROUTEB_EXPECT = the tickers that must have a route now (default:
    /// all 17); a route outside that list, or one missing from it, is a FAIL.
    function check(address routeAddr) external {
        _cancun();
        address[] memory ks = vm.envOr("KEEPERS", ",", new address[](0));
        _check(RhStockRoute(routeAddr), ks, vm.envOr("ROUTEB_EXPECT", string("USDG,AAPL,COIN,COST,CRCL,GOOGL,META,MSFT,MSTR,MU,NVDA,PLTR,QQQ,SGOV,SPY,TSLA,TSM")), false);
    }

    /// forge executes every script call in its own EVM at the project's evm_version (berlin here). Hyperlane's Mailbox
    /// and the pinned collateral bytecode use shanghai/cancun opcodes (PUSH0, MCOPY...) and would fail there with
    /// NotActivated before anything is broadcast. This switches only forge's local execution; nothing is recompiled
    /// and the transactions sent are unchanged. Robinhood Chain runs cancun.
    function _cancun() internal {
        vm.setEvmVersion("cancun");
    }

    /// @param ks the keepers that must be switched on, exactly (empty = not given = FAIL)
    /// @param expect comma-separated tickers that must have a route; every other v1 ticker must have none
    /// @param rehearsal placeholder S- tokens: the enrolment is not compared with a plan, and the verdict says so
    function _check(RhStockRoute r, address[] memory ks, string memory expect, bool rehearsal) internal view {
        address routeAddr = address(r);
        SStockGuardIsm g = r.ISM();
        bool ok = true;
        ok = _ok(ok, r.MAILBOX() == MAILBOX, "route mailbox");
        ok = _ok(ok, r.USDG() == USDG, "route USDG");
        ok = _ok(ok, r.COLLATERAL_CODE_HASH() == COLLATERAL_CODE_HASH, "collateral code hash");
        ok = _ok(ok, r.MAX_FEE_BPS() == MAX_FEE_BPS && r.MAX_KEEPER_FEE() == MAX_KEEPER_FEE, "fee caps");
        console2.log("  platform fee now (bps)", uint256(r.feeBps()));
        console2.log("  fee recipient (permanent)", r.FEE_RECIPIENT());
        ok = _ok(ok, r.feeBps() == uint16(vm.envOr("ROUTEB_FEE_BPS", uint256(FEE_BPS_DEFAULT))), "platform fee (ROUTEB_FEE_BPS, default 50)");
        ok = _ok(ok, r.FEE_RECIPIENT() != address(0) && !r.keeper(r.FEE_RECIPIENT()), "fee recipient (set, not a keeper)");
        ok = _ok(ok, r.RESCUE_DELAY() == RESCUE_DELAY, "rescue delay (Layerswap)");
        ok = _ok(
            ok,
            r.RESCUE_DELAY_EVM() == uint64(vm.envOr("RESCUE_DELAY_EVM", uint256(RESCUE_DELAY_EVM_DEFAULT))),
            "rescue delay (pay to an EVM address)"
        );
        ok = _ok(ok, r.EXIT_GRACE() == uint64(vm.envOr("EXIT_GRACE", uint256(EXIT_GRACE_DEFAULT))), "exit grace (keeper-only window)");
        ok = _ok(ok, r.LS_DEPOSITORY() == LS_DEPOSITORY && LS_DEPOSITORY.code.length != 0, "Layerswap Depository pinned");
        ok = _ok(ok, !ILayerswapDepository(LS_DEPOSITORY).paused(), "Layerswap Depository not paused");
        address[] memory solvers = ILayerswapDepository(LS_DEPOSITORY).getWhitelistedAddresses();
        ok = _ok(ok, solvers.length != 0, "Layerswap Depository has whitelisted solvers");
        for (uint256 i; i < solvers.length; ++i) {
            console2.log("    solver", solvers[i]);
        }
        // round 2 L-4: the exact cap, not just "within the bound" (any value up to $100,000 used to pass)
        ok = _ok(ok, r.maxLsDeposit() == vm.envOr("MAX_LS_DEPOSIT", MAX_LS_DEPOSIT_DEFAULT), "per-deposit cap = MAX_LS_DEPOSIT (default 1000e6)");
        console2.log("    maxLsDeposit", r.maxLsDeposit());
        ok = _ok(ok, r.SURPLUS_MIN() == SURPLUS_MIN && r.GAS_TO_STARKNET() == GAS_TO_STARKNET, "surplus minimum and Starknet gas (permanent)");
        // review C1: every lane id, not just 1. ROUTEB_FAST_LANE=<id> (later, owner decision) allows exactly that one.
        uint256 fastLane = vm.envOr("ROUTEB_FAST_LANE", uint256(0));
        bool lanesOk = r.laneOn(0);
        for (uint256 id = 1; id < 256; ++id) {
            if (id != fastLane && r.laneOf(uint8(id)).buyImpl != address(0)) {
                lanesOk = false;
                console2.log("    unexpected lane", id);
            }
        }
        ok = _ok(ok, lanesOk, fastLane == 0 ? "lane 0 on, no other lane (fast lane not added)" : "lane 0 on, no lane but ROUTEB_FAST_LANE");
        ok = _checkVenues(r) && ok;
        ok = _ok(ok, g.FACTORY() == routeAddr && g.MAILBOX() == MAILBOX, "guard wired to route + mailbox");
        ok = _ok(ok, g.MAX_PAUSE() == MAX_PAUSE && g.LOOSEN_DELAY() == LOOSEN_DELAY, "guard delays");
        ok = _ok(ok, g.moduleType() == 1, "guard is ROUTING");
        // round 2 L-4: a pause stops every release and rescue request; `check` must not print green through one
        ok = _ok(ok, !g.paused(), "guard not paused");
        console2.log("    guard pausedUntil", uint256(g.pausedUntil()));
        // audit round 3 R3-5 / R3-11: KEEPERLESS (7 days) after the last announcement the sale reserve opens to every
        // release. The keeper heartbeats every 6 days, so an open reserve means the heartbeat is failing: a FAIL.
        console2.log("    guard lastExpect", uint256(g.lastExpect()));
        ok = _ok(ok, !g.reserveOpen(), "guard sale reserve closed (a keeper announced within 7 days)");
        console2.log("    guard expectFloor (announcements at or before it are void)", uint256(g.expectFloor()));
        ok = _checkRoles(r, g, ks) && ok;
        ok = _checkRelays(r, g) && ok;
        ok = _ok(ok, RhBoxBase(payable(r.BUY_IMPL())).FACTORY() == routeAddr, "buy impl factory");
        ok = _ok(ok, RhBoxBase(payable(r.SELL_IMPL())).FACTORY() == routeAddr, "sell impl factory");
        ok = _ok(ok, RhBoxBase(payable(r.HOME_IMPL())).FACTORY() == routeAddr, "home impl factory");
        // audit round 3 R3-11: the code on chain is the code built here (immutables masked), for all five contracts
        ok = _ok(ok, _codeIs(routeAddr, "out/RhStockRoute.sol/RhStockRoute.json"), "route code = built RhStockRoute");
        ok = _ok(ok, _codeIs(address(g), "out/SStockGuardIsm.sol/SStockGuardIsm.json"), "guard code = built SStockGuardIsm");
        ok = _ok(ok, _codeIs(r.BUY_IMPL(), "out/RhBuyBox.sol/RhBuyBox.json"), "buy impl code = built RhBuyBox");
        ok = _ok(ok, _codeIs(r.SELL_IMPL(), "out/RhSellBox.sol/RhSellBox.json"), "sell impl code = built RhSellBox");
        ok = _ok(ok, _codeIs(r.HOME_IMPL(), "out/RhHomeBox.sol/RhHomeBox.json"), "home impl code = built RhHomeBox");
        ok = _checkRoutes(r, g, expect, rehearsal) && ok;
        if (!ok) console2.log("NOT GREEN: fix every FAIL above before going live");
        else if (rehearsal) console2.log("ALL GREEN (REHEARSAL: placeholder S- tokens, their enrolment was not compared with a plan)");
        else console2.log("ALL GREEN");
        require(ok, "NOT GREEN"); // a failing check also fails the command (non-zero exit)
    }

    /// audit L-2 / L-4: EVERY venue id is read. Id 1 must be Kyber, checked and enabled; every other id must be empty.
    function _checkVenues(RhStockRoute r) internal view returns (bool ok) {
        Venue memory k = r.venue(1);
        ok = _ok(true, k.router == KYBER && k.approveTarget == KYBER && k.kind == VENUE_KYBER && k.enabled, "venue 1 = Kyber (checked calldata), enabled");
        bool none = true;
        for (uint256 id; id < 256; ++id) {
            if (id == 1) continue;
            Venue memory v = r.venue(uint8(id));
            if (v.router != address(0) || v.approveTarget != address(0)) {
                none = false;
                console2.log("    unexpected venue id / router", id, v.router);
            }
        }
        ok = _ok(ok, none, "no other venue (all 256 ids read)");
    }

    /// audit L-2 / L-3: owner, guardian, pauser and keepers are different addresses; no ownership hand-over is staged;
    /// the keeper list on chain is exactly KEEPERS.
    function _checkRoles(RhStockRoute r, SStockGuardIsm g, address[] memory ks) internal view returns (bool ok) {
        address o = r.owner();
        ok = _ok(true, r.guardian() != o && !r.keeper(r.guardian()) && !r.keeper(o), "guardian separate from owner; neither is a keeper");
        ok = _ok(ok, r.pendingOwner() == address(0), "route: no pending owner");
        ok = _ok(ok, g.pendingOwner() == address(0), "guard: no pending owner");
        // review C2c: the guard's own roles (its guardian can unpause releases and cancel loosens)
        ok = _ok(ok, g.owner() == o, "guard owner = route owner");
        ok = _ok(ok, g.guardian() == r.guardian() && !r.keeper(g.guardian()), "guard guardian = route guardian, not a keeper");
        address p = g.pauser();
        ok = _ok(ok, p != address(0) && p != o && p != r.guardian() && !r.keeper(p), "guard pauser set; not owner, guardian or keeper");
        console2.log("    owner", o);
        console2.log(o.code.length != 0 ? "    owner is a contract (Safe / multisig)" : "    owner is an EOA (audit L-3: use a Safe before listing more than the launch set)");
        if (vm.envOr("ROUTEB_OWNER_SAFE", false)) ok = _ok(ok, o.code.length != 0, "owner is a contract (ROUTEB_OWNER_SAFE)");
        console2.log("    guard pauser", p);
        address[] memory live = r.keepers();
        bool same = ks.length != 0 && live.length == ks.length;
        for (uint256 i; i < live.length; ++i) {
            console2.log("    keeper on chain", live[i]);
            bool found;
            for (uint256 j; j < ks.length; ++j) {
                if (ks[j] == live[i]) found = true;
            }
            if (!found) same = false;
        }
        for (uint256 j; j < ks.length; ++j) {
            if (!r.keeper(ks[j])) same = false;
            for (uint256 m; m < j; ++m) {
                if (ks[m] == ks[j]) same = false;
            }
        }
        if (ks.length == 0) console2.log("    KEEPERS was not given: the keeper list cannot be confirmed");
        ok = _ok(ok, same, "keeper list on chain = KEEPERS, exactly");
    }

    /// round 2 L-4: a keeper that is a contract must be an RhKeeperRelay for THIS route, owned by a key that is none of
    /// the route's owner, guardian or the guard's pauser, with no ownership hand-over staged. Its operators are a
    /// mapping (not listable on chain): each address in RELAY_OPERATORS (comma separated, optional) must be one, and
    /// the full list must be read from its OperatorSet logs.
    function _checkRelays(RhStockRoute r, SStockGuardIsm g) internal view returns (bool ok) {
        ok = true;
        address[] memory live = r.keepers();
        address[] memory ops = _relayOperators();
        address p = g.pauser();
        for (uint256 i; i < live.length; ++i) {
            if (live[i].code.length == 0) continue;
            RhKeeperRelay k = RhKeeperRelay(payable(live[i]));
            address ko;
            bool good;
            try k.ROUTE() returns (RhStockRoute kr) {
                ko = k.owner();
                good = address(kr) == address(r) && k.pendingOwner() == address(0) && ko != address(0)
                    && ko != r.owner() && ko != r.guardian() && ko != g.pauser();
            } catch {}
            console2.log("    keeper is a contract", live[i]);
            console2.log("      relay owner", ko);
            ok = _ok(ok, good, "      relay for this route; owner its own key; no pending owner");
            // audit round 3 R3-6: read on chain, whatever the list says: the owner, the guardian and the pauser are never
            // operators (one hot key that both fills and pauses / vetoes is what the role split exists to prevent)
            bool sep = good && !k.operator(r.owner()) && !k.operator(r.guardian()) && (p == address(0) || !k.operator(p));
            ok = _ok(ok, sep, "      relay: owner, guardian and pauser are not operators");
            for (uint256 j; j < ops.length; ++j) {
                console2.log("      operator", ops[j]);
                bool own = ops[j] != r.owner() && ops[j] != r.guardian() && ops[j] != p;
                ok = _ok(ok, good && own && k.operator(ops[j]), "      relay operator (RELAY_OPERATORS): set, and not owner, guardian or pauser");
            }
            // the operator set is a mapping: the full list comes from OperatorSet logs (routeb-go.mjs web-config checks
            // it against keeperRelayOperator). Without the list nothing is confirmed: FAIL
            ok = _ok(ok, ops.length != 0, "      RELAY_OPERATORS given (its full list: OperatorSet logs, checked by routeb-go.mjs web-config)");
        }
    }

    /// audit round 3 R3-11: `a`'s runtime code equals the artifact's deployedBytecode once every immutable slot (listed
    /// in the artifact's immutableReferences) is zeroed on both sides. Run `check` from the tree that was deployed.
    function _codeIs(address a, string memory artifact) internal view returns (bool) {
        if (!vm.exists(artifact)) {
            console2.log("    artifact missing (build first):", artifact);
            return false;
        }
        string memory json = vm.readFile(artifact);
        bytes memory want = vm.parseJsonBytes(json, ".deployedBytecode.object");
        bytes memory have = a.code;
        if (want.length != have.length || want.length == 0) return false;
        string memory refs = ".deployedBytecode.immutableReferences";
        if (vm.keyExistsJson(json, refs)) {
            string[] memory ids = vm.parseJsonKeys(json, refs);
            for (uint256 i; i < ids.length; ++i) {
                for (uint256 j;; ++j) {
                    string memory at = string.concat(refs, ".", ids[i], "[", vm.toString(j), "]");
                    if (!vm.keyExistsJson(json, string.concat(at, ".start"))) break;
                    uint256 start = vm.parseJsonUint(json, string.concat(at, ".start"));
                    uint256 len = vm.parseJsonUint(json, string.concat(at, ".length"));
                    for (uint256 k = start; k < start + len && k < have.length; ++k) {
                        have[k] = 0;
                        want[k] = 0;
                    }
                }
            }
        }
        return keccak256(have) == keccak256(want);
    }

    /// The relays' operators to check (RELAY_OPERATORS, comma separated). A test harness overrides it.
    function _relayOperators() internal view virtual returns (address[] memory) {
        return vm.envOr("RELAY_OPERATORS", ",", new address[](0));
    }

    /// The Starknet plan (sn-deploy-plan.mjs) the routes are compared with: its path and its text ("" if unreadable).
    function _plan() internal view virtual returns (string memory path, string memory json) {
        path = vm.envOr("SN_PLAN", string("script/stockroute/out/sn-plan.json"));
        json = vm.exists(path) ? vm.readFile(path) : "";
    }

    function _checkRoutes(RhStockRoute r, SStockGuardIsm g, string memory expect, bool rehearsal) internal view returns (bool ok) {
        ok = true;
        address expectHook = vm.envOr("ROUTEB_HOOK", address(0));
        uint256 share = _saleShare();
        (string memory planPath, string memory plan) = rehearsal ? ("", "") : _plan();
        if (!rehearsal) {
            ok = _ok(ok, bytes(plan).length != 0, string.concat("Starknet plan read: ", planPath));
            if (bytes(plan).length != 0) {
                ok = _ok(ok, vm.parseJsonAddress(plan, ".route") == address(r), "the plan was made for this route");
                // round 2 L-4: an --offline plan never read Starknet for address collisions
                bool read = vm.keyExistsJson(plan, ".collisionCheck");
                string memory cc = read ? vm.parseJsonString(plan, ".collisionCheck") : "";
                read = read && bytes(cc).length != 0 && vm.indexOf(cc, "SKIPPED") == type(uint256).max;
                ok = _ok(ok, read, "the plan's collision check was read on Starknet (not --offline)");
            }
        }
        string memory want = string.concat(",", expect, ",");
        (string[17] memory tickers, address[17] memory tokens) = _v1();
        uint256 found;
        for (uint256 i; i < 17; ++i) {
            address router = r.routeOf(tokens[i]);
            bool wanted = vm.indexOf(want, string.concat(",", tickers[i], ",")) != type(uint256).max;
            if (router == address(0)) {
                if (wanted) ok = _ok(ok, false, string.concat("route ", tickers[i], " (expected, not deployed)"));
                else console2.log("  (no route, none expected)", tickers[i]);
                continue;
            }
            ++found;
            ok = _ok(ok, wanted, string.concat("route ", tickers[i], " is in ROUTEB_EXPECT"));
            IHypCollateral c = IHypCollateral(router);
            bool good = c.owner() == address(0) && c.interchainSecurityModule() == address(g) && c.routers(SN_DOMAIN) != 0
                && c.destinationGas(SN_DOMAIN) == GAS_TO_STARKNET && c.feeRecipient() == address(0)
                && c.wrappedToken() == tokens[i] && g.registered(router) && r.isRouter(router);
            ok = _ok(ok, good, string.concat("route ", tickers[i]));
            if (bytes(plan).length != 0) {
                // the plan lists SnRhIsm, ZeroFeeHook, then the 17 tickers in this order
                string memory item = string.concat(".items[", vm.toString(i + 2), "]");
                bool same = vm.parseJsonAddress(plan, string.concat(item, ".token")) == tokens[i]
                    && vm.parseJsonAddress(plan, string.concat(item, ".router")) == router
                    && c.routers(SN_DOMAIN) == bytes32(vm.parseJsonUint(plan, string.concat(item, ".address")));
                ok = _ok(ok, same, string.concat("    enrolled to the planned S- token ", tickers[i]));
            }
            ok = _ok(ok, c.hook() == expectHook, string.concat("    hook (D2: mailbox default) ", tickers[i])); // C2a
            uint256 cap = g.capacityOf(router);
            (,, uint64 window,) = g.bucket(router);
            uint256 ceiling = tokens[i] == USDG ? USDG_CAPACITY : vm.envOr("ROUTEB_MAX_SHARES_PER_HOUR", STOCK_CAP_CEILING);
            ok = _ok(ok, cap != 0 && cap <= ceiling && window == WINDOW, string.concat("    rate limit (D6) ", tickers[i])); // C2b
            ok = _ok(ok, g.saleShareBps(router) == share, string.concat("    sale reserve share ", tickers[i]));
            // round 2 L-4: an owner-queued loosen applies itself after LOOSEN_DELAY (anyone calls applyLoosen)
            (,, uint64 loosenAt) = g.pending(router);
            ok = _ok(ok, loosenAt == 0, string.concat("    no queued loosen ", tickers[i]));
            console2.log(string.concat("    capacity/window ", tickers[i]), cap, uint256(window));
        }
        ok = _ok(ok, r.routeCount() == found, "no route outside the 17 v1 tokens (route count read)");
    }

    function _ok(bool acc, bool cond, string memory what) internal pure returns (bool) {
        console2.log(cond ? "  ok  " : "  FAIL", what);
        return acc && cond;
    }

    /// v1 = S-USDG + the 16 focus tickers (design §6). Re-verify name/decimals/paused on-chain before each addRoute.
    function _v1() internal pure returns (string[17] memory t, address[17] memory a) {
        t = ["USDG", "AAPL", "COIN", "COST", "CRCL", "GOOGL", "META", "MSFT", "MSTR", "MU", "NVDA", "PLTR", "QQQ", "SGOV", "SPY", "TSLA", "TSM"];
        a = [
            USDG,
            0xaF3D76f1834A1d425780943C99Ea8A608f8a93f9,
            0x6330D8C3178a418788dF01a47479c0ce7CCF450b,
            0x4EA005168D7F09a7A0Ba9D1DEf21a479950E44C2,
            0xdF0992E440dD0be65BD8439b609d6D4366bf1CB5,
            0x2e0847E8910a9732eB3fb1bb4b70a580ADAD4FE3,
            0xc0D6457C16Cc70d6790Dd43521C899C87ce02f35,
            0xe93237C50D904957Cf27E7B1133b510C669c2e74,
            0xec262a75e413fAfD0dF80480274532C79D42da09,
            0xfF080c8ce2E5feadaCa0Da81314Ae59D232d4afD,
            0xd0601CE157Db5bdC3162BbaC2a2C8aF5320D9EEC,
            0x894E1EC2D74FFE5AEF8Dc8A9e84686acCB964F2A,
            0xD5f3879160bc7c32ebb4dC785F8a4F505888de68,
            0x92FD66527192E3e61d4DDd13322Aa222DE86F9B5,
            0x117cc2133c37B721F49dE2A7a74833232B3B4C0C,
            0x322F0929c4625eD5bAd873c95208D54E1c003b2d,
            0x58FfE4a942d3885bAa22D7520691F611EF09e7AA
        ];
    }
}
