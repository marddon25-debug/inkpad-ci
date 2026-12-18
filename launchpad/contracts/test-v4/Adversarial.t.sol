// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// ADVERSARIAL VERIFICATION HARNESS - temporary, deleted at the end of the review.
// Nothing here is imported by the suite under test; every fixture is built from scratch so a
// passing result cannot be an artefact of a helper the authors also wrote.

import "forge-std/Test.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {PoolId} from "v4-core/src/types/PoolId.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";

import {TaxHook} from "../src/v4/TaxHook.sol";
import {HookMiner} from "../src/v4/HookMiner.sol";

contract A_ERC20 is ERC20 {
    constructor() ERC20("A", "A") {}
    function mint(address to, uint256 a) external { _mint(to, a); }
}

contract A_WETH is ERC20 {
    constructor() ERC20("W", "W") {}
    function deposit() external payable { _mint(msg.sender, msg.value); }
}

/// Does nothing at all. No receive, no calls, no way out of anything.
contract Inert {}

/// The REALISTIC counterfactual treasury: a splitter/vesting shape that can move any ERC-20 it
/// is handed and has no path for raw ETH whatsoever - no receive(), no fallback, and no
/// function that can send value. This is the overwhelmingly common shape, and it is the one
/// that makes "ETH in a balance is not un-sent" and "the recipient got its money" different
/// statements.
contract Erc20OnlyTreasury {
    function sweep(address token, address to) external returns (uint256 bal) {
        (, bytes memory d) = token.staticcall(abi.encodeWithSignature("balanceOf(address)", address(this)));
        bal = abi.decode(d, (uint256));
        (bool ok,) = token.call(abi.encodeWithSignature("transfer(address,uint256)", to, bal));
        require(ok, "transfer failed");
    }
}

contract RevertingReceiver {
    receive() external payable { revert("nope"); }
}

/// Accepts ETH but burns every unit of gas it is given first.
contract GasBurner {
    uint256 public x;
    receive() external payable {
        while (true) { x += 1; }
    }
}

/// Refuses, and returns an enormous blob doing it. Aimed squarely at the NEW low-level call:
/// if the caller copies returndata, the callee chooses how much memory the caller pays for.
contract ReturnBomb {
    uint256 public immutable words;
    constructor(uint256 w) { words = w; }
    receive() external payable {
        uint256 n = words * 32;
        assembly { revert(0, n) }
    }
}

/// Accepts the ETH, then spends its 100k re-entering. Two doors are tried: the hook's own
/// redeemEscrow, and the PoolManager itself, which is UNLOCKED at that instant.
contract Reenterer {
    TaxHook public hook;
    IPoolManager public pm;
    uint8 public mode; // 0 = quiet, 1 = re-enter redeemEscrow, 2 = poison the manager's deltas
    bool public fired;
    function arm(TaxHook h, IPoolManager p, uint8 m) external { hook = h; pm = p; mode = m; }
    receive() external payable {
        if (fired) return;
        fired = true;
        if (mode == 1) {
            try hook.redeemEscrow(Currency.wrap(address(0)), address(this)) {} catch {}
        } else if (mode == 2) {
            // Create an unsettled debt inside someone else's unlock. If this sticks, the
            // manager's end-of-unlock settlement check fails and the redemption reverts.
            try pm.take(Currency.wrap(address(0)), address(this), 1) {} catch {}
        }
    }
}

/// An ORDINARY, honest recipient that simply costs more than 100k to pay: a splitter that
/// writes a few cold slots on receipt. It refuses nothing. It is only expensive.
contract ExpensiveReceiver {
    mapping(uint256 => uint256) public ledger;
    uint256 public n;
    receive() external payable {
        // ~5 cold SSTOREs at 22.1k each, comfortably past the cap and nowhere near a loop.
        for (uint256 i; i < 5; ++i) ledger[n * 10 + i] = msg.value + i + 1;
        n++;
    }
}

contract Create2 {
    function predict(bytes32 s, bytes32 h) external view returns (address) {
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), s, h)))));
    }
    function deploy(bytes32 s, bytes memory c) external returns (address a) {
        assembly ("memory-safe") { a := create2(0, add(c, 0x20), mload(c), s) }
        require(a != address(0), "create2");
    }
}

/// Deploys a contract at the treasury address DURING the swap, from inside an ERC-20 transfer.
/// This is how a recipient's code lands mid-transaction rather than between transactions.
contract MidSwapDeployQuote is ERC20 {
    Create2 public immutable f;
    bytes32 public immutable salt;
    bool public armed;
    bytes public initCode;
    constructor(Create2 f_, bytes32 s_) ERC20("Q", "Q") { f = f_; salt = s_; }
    function mint(address to, uint256 a) external { _mint(to, a); }
    function arm(bytes memory c) external { initCode = c; armed = true; }
    function _update(address from, address to, uint256 v) internal override {
        super._update(from, to, v);
        if (armed) { armed = false; f.deploy(salt, initCode); }
    }
}

contract ZZAdversarial is Test {
    PoolManager pm;
    PoolSwapTest swapRouter;
    PoolModifyLiquidityTest lpRouter;
    TaxHook hook;
    A_WETH weth;
    A_ERC20 token;

    address launchpad = address(0xAAA1);
    address platformEoa = address(0xF33);
    address trader = address(0xBEEF);
    address keeper = address(0xCAFE);

    uint16 constant BASE_TAX = 200;
    uint16 constant LAUNCH_TAX = 2500;
    uint32 constant WINDOW = 1 hours;
    uint16 constant PLAT = 100;
    uint256 constant SUPPLY = 1_000_000_000 ether;

    function setUp() public {
        pm = new PoolManager(address(this));
        swapRouter = new PoolSwapTest(pm);
        lpRouter = new PoolModifyLiquidityTest(pm);
        weth = new A_WETH();

        bytes memory creation = abi.encodePacked(type(TaxHook).creationCode, abi.encode(pm, launchpad, address(weth)));
        (address predicted, bytes32 salt) = HookMiner.find(address(this), uint160(0xC4), creation);
        hook = new TaxHook{salt: salt}(pm, launchpad, address(weth));
        require(address(hook) == predicted, "mine");

        token = new A_ERC20();
        token.mint(address(this), 500_000_000 ether);
        token.mint(trader, 50_000_000 ether);
        vm.prank(trader);
        token.approve(address(swapRouter), type(uint256).max);
        token.approve(address(lpRouter), type(uint256).max);
        vm.deal(trader, 5_000 ether);
    }

    function _pol(address treasury_) internal view returns (TaxHook.Policy memory p) {
        p.token = address(token);
        p.treasury = treasury_;
        p.platform = platformEoa;
        p.baseTaxBps = BASE_TAX;
        p.launchTaxBps = LAUNCH_TAX;
        p.launchTaxDuration = WINDOW;
        p.platformFeeBps = PLAT;
        p.totalSupply = SUPPLY;
    }

    /// A just-launched NATIVE pool: token-only liquidity strictly below spot, zero ETH held.
    function _nativePool(address treasury_, uint24 fee, int24 sp) internal returns (PoolKey memory k) {
        k = PoolKey({
            currency0: Currency.wrap(address(0)),
            currency1: Currency.wrap(address(token)),
            fee: fee,
            tickSpacing: sp,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));
        vm.prank(launchpad);
        hook.setPolicy(k, _pol(treasury_));
        uint256 b0 = address(pm).balance;
        lpRouter.modifyLiquidity(
            k, ModifyLiquidityParams({tickLower: -60000, tickUpper: -60, liquidityDelta: 5_000_000 ether, salt: 0}), ""
        );
        // Seeding this pool cost zero ETH: the position sits strictly below spot, so it is
        // token-only. (The manager's TOTAL balance is shared across pools in this harness, so
        // the invariant is the DELTA, not the absolute.)
        assertEq(address(pm).balance, b0, "seeding a fresh native pool costs no ETH");
    }

    function _quoteBelowToken() internal returns (A_ERC20 q) {
        for (uint256 i; i < 400; ++i) {
            q = new A_ERC20();
            if (address(q) > address(token)) return q; // token = currency0
        }
        revert("ordering");
    }

    /// A just-launched ERC-20 pool: token is currency0, token-only liquidity strictly above
    /// spot, so the manager holds not one wei of quote.
    function _erc20Pool(A_ERC20 q, address treasury_, uint24 fee, int24 sp) internal returns (PoolKey memory k) {
        k = PoolKey({
            currency0: Currency.wrap(address(token)),
            currency1: Currency.wrap(address(q)),
            fee: fee,
            tickSpacing: sp,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));
        vm.prank(launchpad);
        hook.setPolicy(k, _pol(treasury_));
        lpRouter.modifyLiquidity(
            k, ModifyLiquidityParams({tickLower: 60, tickUpper: 60000, liquidityDelta: 5_000_000 ether, salt: 0}), ""
        );
        q.mint(trader, 10_000_000 ether);
        vm.prank(trader);
        q.approve(address(swapRouter), type(uint256).max);
        assertEq(q.balanceOf(address(pm)), 0, "fresh erc20 pool holds no quote");
    }

    function _buyNative(PoolKey memory k, int256 amt, uint256 stake) internal {
        vm.prank(trader);
        swapRouter.swap{value: stake}(
            k,
            SwapParams({zeroForOne: true, amountSpecified: amt, sqrtPriceLimitX96: TickMath.MIN_SQRT_PRICE + 1}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    function _sellNative(PoolKey memory k, uint256 tokensIn) internal {
        vm.prank(trader);
        swapRouter.swap(
            k,
            SwapParams({
                zeroForOne: false,
                amountSpecified: -int256(tokensIn),
                sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1
            }),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    /// token = currency0, quote = currency1. Buying the token means oneForZero.
    function _buyErc20(PoolKey memory k, int256 amt) internal {
        vm.prank(trader);
        swapRouter.swap(
            k,
            SwapParams({zeroForOne: false, amountSpecified: amt, sqrtPriceLimitX96: TickMath.MAX_SQRT_PRICE - 1}),
            PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
            ""
        );
    }

    // =========================================================================
    // 3. THE ORDERING ATTACK, REBUILT: launch -> TRADE -> deploy the treasury.
    // =========================================================================

    function test_ADV_ordering_erc20_launch_trade_then_deploy() public {
        Create2 f = new Create2();
        bytes memory ic = type(Inert).creationCode;
        bytes32 s = keccak256("adv.erc20");
        address tre = f.predict(s, keccak256(ic));

        A_ERC20 q = _quoteBelowToken();
        PoolKey memory k = _erc20Pool(q, tre, 3000, 60);

        assertEq(tre.code.length, 0, "no code at trade time");
        _buyErc20(k, int256(1_000 ether)); // exact OUTPUT off a pool holding no quote

        uint256 cid = Currency.wrap(address(q)).toId();
        uint256 owed = hook.escrowedOf(tre, cid);
        emit log_named_uint("ERC20 escrowed for the not-yet-deployed treasury", owed);
        assertGt(owed, 0, "booked");
        assertEq(pm.balanceOf(tre, cid), 0, "no claim pushed onto the empty address");

        assertEq(f.deploy(s, ic), tre, "code lands AFTER the trade");
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(q)), tre), owed, "recovered at face value");
        assertEq(q.balanceOf(tre), owed, "as the real ERC-20");
        assertEq(hook.escrowedOf(tre, cid), 0, "ledger consumed");
    }

    function test_ADV_ordering_native_launch_trade_then_deploy() public {
        Create2 f = new Create2();
        bytes memory ic = type(Inert).creationCode;
        bytes32 s = keccak256("adv.native");
        address tre = f.predict(s, keccak256(ic));

        PoolKey memory k = _nativePool(tre, 3000, 60);
        assertEq(tre.code.length, 0, "no code at trade time");
        _buyNative(k, int256(100 ether), 500 ether); // exact OUTPUT: cut owed in unsettled ETH

        uint256 owed = hook.escrowedOf(tre, 0);
        emit log_named_uint("NATIVE escrowed for the not-yet-deployed treasury (wei)", owed);
        assertGt(owed, 0, "booked");
        assertEq(pm.balanceOf(tre, 0), 0, "no id-0 claim pushed onto the empty address");

        assertEq(f.deploy(s, ic), tre, "code lands AFTER the trade");
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(0)), tre), owed, "recovered at face value");
        assertEq(weth.balanceOf(tre), owed, "as WETH, the form Inert can at least hold");
        assertEq(hook.escrowedOf(tre, 0), 0, "ledger consumed");
    }

    // =========================================================================
    // 4. HUNTING A FIFTH STRANDING PATH
    // =========================================================================

    /// CANDIDATE 5. The one `code.length` read that survived, exercised by the exact population
    /// the round is about. A WARM native pool pays a code-less address by direct `take`, so a
    /// counterfactual treasury is handed RAW ETH. Contrast with the identical recipient on a
    /// COLD pool, which is escrowed and therefore paid in WETH. Same hook, same asset, same
    /// recipient - two different assets, and only one of them is one this shape can spend.
    function test_ADV_fifth_warm_native_pays_a_counterfactual_contract_in_raw_eth() public {
        Create2 f = new Create2();
        bytes memory ic = type(Erc20OnlyTreasury).creationCode;
        bytes32 s = keccak256("adv.warm.native");
        address tre = f.predict(s, keccak256(ic));

        PoolKey memory k = _nativePool(tre, 3000, 60);

        // Trade 1: exact-INPUT buy. Unspecified is the TOKEN side, which the pool is full of,
        // so this pays in kind and - the point - leaves ETH in the manager.
        _buyNative(k, -int256(50 ether), 50 ether);
        assertGt(address(pm).balance, 0, "the pool is now WARM in ETH");
        assertEq(hook.escrowedOf(tre, 0), 0, "nothing booked yet");

        // Trade 2: a SELL. Unspecified is the ETH side and the manager holds ETH, so this is
        // the warm-native branch. The treasury still does not exist.
        assertEq(tre.code.length, 0, "still counterfactual when the ETH cut moves");
        uint256 before = tre.balance;
        _sellNative(k, 1_000 ether);

        uint256 gotEth = tre.balance - before;
        emit log_named_uint("raw ETH sent to the counterfactual address (wei)", gotEth);
        assertGt(gotEth, 0, "paid by direct take, not escrowed");
        assertEq(hook.escrowedOf(tre, 0), 0, "and nothing was booked, so redeemEscrow has no entry");

        // Now the code lands. The balance survives - that part of the comment is true.
        assertEq(f.deploy(s, ic), tre, "the treasury lands after the trade");
        assertEq(tre.balance, gotEth, "CREATE2 preserves a pre-funded balance");

        // ...and here is what "not un-sent" does not cover. This recipient can move any ERC-20
        // it is handed and has no path at all for raw ETH.
        vm.expectRevert(TaxHook.NothingEscrowed.selector);
        hook.redeemEscrow(Currency.wrap(address(0)), tre);

        emit log_named_uint("WARM branch: unspendable raw ETH stuck at the treasury (wei)", gotEth);
    }

    /// The other half of the comparison, on fresh state: the SAME recipient shape, the same
    /// asset, off a COLD pool. It is escrowed, paid in WETH, and can actually spend it.
    function test_ADV_cold_native_pays_the_same_recipient_in_spendable_weth() public {
        Create2 f = new Create2();
        bytes memory ic = type(Erc20OnlyTreasury).creationCode;
        bytes32 s = keccak256("adv.cold.native");
        address tre = f.predict(s, keccak256(ic));
        PoolKey memory k = _nativePool(tre, 500, 10);
        _buyNative(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(tre, 0);
        assertGt(owed, 0, "cold pool books it");
        assertEq(f.deploy(s, ic), tre);
        vm.prank(keeper);
        hook.redeemEscrow(Currency.wrap(address(0)), tre);
        assertEq(weth.balanceOf(tre), owed, "cold: paid in WETH");
        assertEq(Erc20OnlyTreasury(tre).sweep(address(weth), keeper), owed, "and the recipient can spend it");
        assertEq(weth.balanceOf(keeper), owed, "money is out");
        emit log_named_uint("COLD branch: same recipient, spendable WETH (wei)", owed);
    }

    /// `inKind` reads `unspecified.balanceOf(address(_pm))` - the manager's WHOLE balance of the
    /// currency, which on a canonical deployment is every pool's reserves at once. So "the pool
    /// is too cold to pay in kind" is not a property of the launching pool at all. A brand-new
    /// single-sided pool holding zero quote takes the WARM branch as soon as any OTHER pool on
    /// the same manager holds that asset. That is safe (flash accounting settles it inside the
    /// swap) but it decides WHICH branch production actually runs, and therefore how much of the
    /// escrow machinery is ever reached.
    function test_ADV_inKind_is_the_managers_whole_balance_not_the_pools() public {
        Create2 f = new Create2();
        bytes memory ic = type(Inert).creationCode;
        bytes32 s = keccak256("adv.global");
        address tre = f.predict(s, keccak256(ic));

        A_ERC20 q = _quoteBelowToken();

        // Pool A: an ordinary deep two-sided pool on the same quote, owned by nobody in
        // particular. This is what every real deployment has by the thousand.
        PoolKey memory kA = PoolKey({
            currency0: Currency.wrap(address(token)),
            currency1: Currency.wrap(address(q)),
            fee: 10000,
            tickSpacing: 200,
            hooks: IHooks(address(0))
        });
        pm.initialize(kA, TickMath.getSqrtPriceAtTick(0));
        q.mint(address(this), 100_000_000 ether);
        q.approve(address(lpRouter), type(uint256).max);
        lpRouter.modifyLiquidity(
            kA,
            ModifyLiquidityParams({tickLower: -60000, tickUpper: 60000, liquidityDelta: 5_000_000 ether, salt: 0}),
            ""
        );
        assertGt(q.balanceOf(address(pm)), 0, "the manager now holds this quote, from an unrelated pool");

        // Pool B: the launch. Single-sided, holds zero quote of its own.
        PoolKey memory kB = _erc20PoolNoAssert(q, tre, 3000, 60);
        _buyErc20(kB, int256(1_000 ether)); // exact OUTPUT: the shape that used to need escrow

        uint256 cid = Currency.wrap(address(q)).toId();
        emit log_named_uint("escrowed on a cold pool inside a warm manager", hook.escrowedOf(tre, cid));
        emit log_named_uint("paid straight to the treasury instead", q.balanceOf(tre));
        assertEq(hook.escrowedOf(tre, cid), 0, "nothing escrowed: the manager could pay in kind");
        assertGt(q.balanceOf(tre), 0, "the cut went out as the real asset, on the HOT path");
    }

    function _erc20PoolNoAssert(A_ERC20 q, address treasury_, uint24 fee, int24 sp)
        internal
        returns (PoolKey memory k)
    {
        k = PoolKey({
            currency0: Currency.wrap(address(token)),
            currency1: Currency.wrap(address(q)),
            fee: fee,
            tickSpacing: sp,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));
        vm.prank(launchpad);
        hook.setPolicy(k, _pol(treasury_));
        lpRouter.modifyLiquidity(
            k, ModifyLiquidityParams({tickLower: 60, tickUpper: 60000, liquidityDelta: 5_000_000 ether, salt: 0}), ""
        );
        q.mint(trader, 10_000_000 ether);
        vm.prank(trader);
        q.approve(address(swapRouter), type(uint256).max);
    }

    /// Recipient deployed MID-SWAP, from inside the quote token's own transfer.
    function test_ADV_recipient_deployed_mid_swap() public {
        Create2 f = new Create2();
        bytes memory ic = type(Inert).creationCode;
        bytes32 s = keccak256("adv.midswap");
        address tre = f.predict(s, keccak256(ic));

        MidSwapDeployQuote q = new MidSwapDeployQuote(f, s);
        require(address(q) > address(token), "need token as currency0");
        PoolKey memory k = PoolKey({
            currency0: Currency.wrap(address(token)),
            currency1: Currency.wrap(address(q)),
            fee: 3000,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        pm.initialize(k, TickMath.getSqrtPriceAtTick(0));
        vm.prank(launchpad);
        hook.setPolicy(k, _pol(tre));
        lpRouter.modifyLiquidity(
            k, ModifyLiquidityParams({tickLower: 60, tickUpper: 60000, liquidityDelta: 5_000_000 ether, salt: 0}), ""
        );
        q.mint(trader, 10_000_000 ether);
        vm.prank(trader);
        q.approve(address(swapRouter), type(uint256).max);

        q.arm(ic); // the next transfer deploys the treasury
        _buyErc20(k, int256(1_000 ether));
        assertGt(tre.code.length, 0, "the treasury really was deployed inside the swap");

        uint256 cid = Currency.wrap(address(q)).toId();
        uint256 owed = hook.escrowedOf(tre, cid);
        emit log_named_uint("mid-swap deployment, escrowed", owed);
        assertGt(owed, 0, "still booked");
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(q)), tre), owed, "and still recoverable");
        assertEq(q.balanceOf(tre), owed);
    }

    // Each of these needs FRESH state: the escrow branch is only reached while the manager
    // holds no ETH at all, so two of them in one test would silently test nothing.
    function test_ADV_reverting_receiver_settles() public {
        _proveNativeSettles(type(RevertingReceiver).creationCode, keccak256("adv.revert"), 3000, 60, "reverting");
    }

    function test_ADV_gas_burning_receiver_settles() public {
        _proveNativeSettles(type(GasBurner).creationCode, keccak256("adv.burn"), 500, 10, "gas burner");
    }

    /// The returndata bomb, aimed at the NEW low-level call. 6,000 words is ~192KB, about the
    /// most a 100k-gas frame can pay to expand.
    function test_ADV_returndata_bomb_does_not_break_the_wrap() public {
        _proveNativeSettles(
            abi.encodePacked(type(ReturnBomb).creationCode, abi.encode(uint256(6000))),
            keccak256("adv.bomb"),
            100,
            1,
            "return bomb"
        );
    }

    function _proveNativeSettles(bytes memory ic, bytes32 s, uint24 fee, int24 sp, string memory label) internal {
        Create2 f = new Create2();
        address tre = f.predict(s, keccak256(ic));
        PoolKey memory k = _nativePool(tre, fee, sp);
        _buyNative(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(tre, 0);
        assertGt(owed, 0, "booked");
        assertEq(f.deploy(s, ic), tre, "lands after the trade");
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(0)), tre), owed, "settles in ONE call");
        assertEq(weth.balanceOf(tre) + tre.balance, owed, "paid in full");
        assertEq(hook.escrowedOf(tre, 0), 0, "terminal");
        emit log_named_uint(string.concat(label, ": settled wei"), owed);
    }

    /// A recipient that accepts the ETH and spends its gas re-entering. Mode 1 goes back through
    /// redeemEscrow, mode 2 tries to poison the manager's delta accounting from inside someone
    /// else's unlock.
    function test_ADV_reentrant_recipient_redeemEscrow_door() public { _reenter(1); }

    /// CANDIDATE 6, CONFIRMED. The new terminal path hands the recipient 100k gas of arbitrary
    /// execution INSIDE an unlocked PoolManager. A recipient whose `receive()` leaves any
    /// unsettled delta there does not bounce the send - it succeeds - and the manager's
    /// end-of-unlock check then reverts the whole redemption. The wrap never runs, because the
    /// send did not fail; and it would not have helped if it had, because the poisoned delta
    /// outlives it. `escrowedOf` is rolled back with everything else, so the entry survives and
    /// the next call fails identically. That is the "retry whose success condition is empty"
    /// this round set out to abolish, reintroduced through the door the fix opened.
    function test_ADV_reentrant_recipient_delta_poison_bricks_its_own_escrow_permanently() public {
        Create2 f = new Create2();
        bytes memory ic = type(Reenterer).creationCode;
        bytes32 s = keccak256(abi.encode("adv.reenter", uint8(2)));
        address tre = f.predict(s, keccak256(ic));
        PoolKey memory k = _nativePool(tre, 3000, 60);
        _buyNative(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(tre, 0);
        assertGt(owed, 0, "booked");
        assertEq(f.deploy(s, ic), tre);
        Reenterer(payable(tre)).arm(hook, pm, 2);

        // Three years and three attempts later, by three different callers.
        for (uint256 i; i < 3; ++i) {
            vm.warp(block.timestamp + 365 days);
            vm.prank(address(uint160(0xD00D + i)));
            vm.expectRevert(); // CurrencyNotSettled, raised by the manager, not the hook
            hook.redeemEscrow(Currency.wrap(address(0)), tre);
            assertEq(hook.escrowedOf(tre, 0), owed, "the entry survives every attempt, unchanged");
        }
        assertEq(tre.balance, 0, "not one wei reached the recipient");
        assertEq(weth.balanceOf(tre), 0, "and the wrap never ran, because the send did not fail");
        emit log_named_uint("PERMANENTLY LOCKED by a recipient that touches the manager (wei)", owed);

        // It is the recipient's own behaviour and nothing else: disarm it and the same call
        // clears. Which is precisely the shape of remedy the round rejected - the recipient has
        // to change first, and nothing on-chain can make it.
        Reenterer(payable(tre)).arm(hook, pm, 0);
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(0)), tre), owed, "only a recipient change unlocks it");
    }

    function _reenter(uint8 mode) internal {
        Create2 f = new Create2();
        bytes memory ic = type(Reenterer).creationCode;
        bytes32 s = keccak256(abi.encode("adv.reenter", mode));
        address tre = f.predict(s, keccak256(ic));
        PoolKey memory k = _nativePool(tre, 3000, 60);
        _buyNative(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(tre, 0);
        assertGt(owed, 0, "booked");
        assertEq(f.deploy(s, ic), tre);
        Reenterer(payable(tre)).arm(hook, pm, mode);

        uint256 hookClaimsBefore = pm.balanceOf(address(hook), 0);
        vm.prank(keeper);
        uint256 paid = hook.redeemEscrow(Currency.wrap(address(0)), tre);
        assertEq(paid, owed, "paid exactly once");
        assertEq(tre.balance + weth.balanceOf(tre), owed, "and exactly the face value");
        assertEq(hook.escrowedOf(tre, 0), 0, "ledger consumed");
        assertEq(
            pm.balanceOf(address(hook), 0), hookClaimsBefore - owed, "the hook burned exactly this recipient's claim"
        );
        assertTrue(Reenterer(payable(tre)).fired(), "the recipient really did get control");
        emit log_named_uint(string.concat("reenter mode ", vm.toString(mode), ": paid, ETH at recipient"), tre.balance);
        emit log_named_uint(string.concat("reenter mode ", vm.toString(mode), ": paid, WETH at recipient"), weth.balanceOf(tre));
    }

    /// CANDIDATE 7. NATIVE_SEND_GAS is a HARD ceiling on what an honest recipient may cost,
    /// and `redeemEscrow` is permissionless - so a recipient whose `receive()` legitimately
    /// costs more than 100k is converted to WETH by any stranger, with no way to opt out and
    /// no signal that it happened until the event is read. It never refused the ETH.
    function test_ADV_an_expensive_but_willing_receiver_is_force_wrapped() public {
        Create2 f = new Create2();
        bytes memory ic = type(ExpensiveReceiver).creationCode;
        bytes32 s = keccak256("adv.expensive");
        address tre = f.predict(s, keccak256(ic));
        PoolKey memory k = _nativePool(tre, 3000, 60);
        _buyNative(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(tre, 0);
        assertGt(owed, 0, "booked");
        assertEq(f.deploy(s, ic), tre);

        // The premise: it takes ETH perfectly well when it is given room to.
        vm.deal(address(this), 10 ether);
        (bool ok,) = tre.call{value: 1 ether, gas: 400_000}("");
        assertTrue(ok, "an honest, willing, merely expensive recipient");
        assertEq(tre.balance, 1 ether, "and it really holds the ETH");

        vm.prank(keeper);
        hook.redeemEscrow(Currency.wrap(address(0)), tre);
        assertEq(weth.balanceOf(tre), owed, "force-wrapped anyway, purely on the gas ceiling");
        assertEq(tre.balance, 1 ether, "not a wei of the escrow arrived as ETH");
        emit log_named_uint("willing recipient force-wrapped to WETH (wei)", owed);
    }

    /// The good half of the same mechanism, proved rather than assumed: a caller CANNOT starve
    /// the send to force a wrap on a recipient that costs under the cap. EIP-150's 1/64 rule
    /// makes the two conditions mutually exclusive - if enough gas remains to run the wrap, at
    /// least a full NATIVE_SEND_GAS was necessarily forwarded first.
    function test_ADV_a_caller_cannot_gas_starve_a_cheap_recipient_into_a_wrap() public {
        Create2 f = new Create2();
        bytes memory ic = type(PayableCheap).creationCode;
        bytes32 s = keccak256("adv.cheap");
        address tre = f.predict(s, keccak256(ic));
        PoolKey memory k = _nativePool(tre, 3000, 60);
        _buyNative(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(tre, 0);
        assertEq(f.deploy(s, ic), tre);

        // Sweep the gas limit across the whole interesting band. Every outcome must be either
        // "reverted, nothing changed" or "paid in real ETH". Never "wrapped".
        uint256 wrapped;
        uint256 paidEth;
        uint256 reverted;
        for (uint256 g = 60_000; g <= 400_000; g += 10_000) {
            uint256 snap = vm.snapshotState();
            vm.prank(keeper);
            (bool ok,) = address(hook).call{gas: g}(
                abi.encodeWithSelector(hook.redeemEscrow.selector, Currency.wrap(address(0)), tre)
            );
            if (!ok) { reverted++; }
            else if (weth.balanceOf(tre) > 0) { wrapped++; }
            else { assertEq(tre.balance, owed, "paid in ETH"); paidEth++; }
            vm.revertToState(snap);
        }
        emit log_named_uint("gas sweep: reverted", reverted);
        emit log_named_uint("gas sweep: paid in ETH", paidEth);
        emit log_named_uint("gas sweep: force-wrapped", wrapped);
        assertEq(wrapped, 0, "no gas budget turns a cheap willing recipient into a WETH payout");
        assertGt(paidEth, 0, "and with enough gas it is simply paid");
    }

    /// THE UNCOVERED PROTECTION. `_payOut`'s warm-native branch pays only a CODE-LESS address by
    /// direct `take`; anything with code is escrowed instead. Nothing in the repo suite tests
    /// either direction - deleting the branch kills nothing, and widening it to `if (inKind)`
    /// kills nothing - yet widening it BRICKS THE POOL: `take` on native is a raw send, a
    /// contract that refuses ETH makes it revert, and the revert unwinds the whole swap. Every
    /// sell on that pool fails, permanently, for everyone.
    function test_ADV_a_warm_native_pool_is_not_bricked_by_a_treasury_that_refuses_eth() public {
        Create2 f = new Create2();
        bytes memory ic = type(RevertingReceiver).creationCode;
        bytes32 s = keccak256("adv.brick");
        address tre = f.predict(s, keccak256(ic));

        PoolKey memory k = _nativePool(tre, 3000, 60);
        // The treasury lands for real, so from here on it HAS code and refuses ETH.
        assertEq(f.deploy(s, ic), tre);

        // Warm the pool in ETH. The cut here is owed in TOKEN, so it does not touch native.
        _buyNative(k, -int256(50 ether), 50 ether);
        assertGt(address(pm).balance, 0, "warm in ETH");

        // A sell owes its cut in ETH, off a manager that holds ETH, to a contract that will
        // not take it. This must be ESCROWED, not attempted.
        uint256 t0 = token.balanceOf(trader);
        _sellNative(k, 1_000 ether);
        assertLt(token.balanceOf(trader), t0, "the sell went through rather than reverting");

        uint256 owed = hook.escrowedOf(tre, 0);
        assertGt(owed, 0, "the cut was booked instead of being pushed at a contract that refuses it");
        assertEq(tre.balance, 0, "and nothing was sent");
        emit log_named_uint("warm-native cut escrowed for a refusing contract (wei)", owed);

        // ...and it still reaches the recipient.
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(0)), tre), owed, "settled");
        assertEq(weth.balanceOf(tre), owed, "as WETH");
    }

    /// setExempt is the tax-exemption door and its launchpad gate had NOTHING testing it.
    /// An exemption is matched against the SETTLER, so one applied to a public router zeroes
    /// the tax for every trader on that pool, permanently - policies are write-once and there
    /// is no un-exempt path anyone else can reach.
    function test_ADV_setExempt_is_launchpad_only() public {
        A_ERC20 q = _quoteBelowToken();
        PoolKey memory k = _erc20Pool(q, address(0xDEAD), 3000, 60);

        address attacker = address(0xBAD);
        vm.prank(attacker);
        vm.expectRevert(TaxHook.NotLaunchpad.selector);
        hook.setExempt(k, address(swapRouter), true);
        assertFalse(hook.exempt(k.toId(), address(swapRouter)), "no exemption was written");

        // And the tax really is still charged on that route, which is what the gate protects.
        uint256 t0 = q.balanceOf(address(0xDEAD)) + hook.escrowedOf(address(0xDEAD), Currency.wrap(address(q)).toId());
        _buyErc20(k, int256(1_000 ether));
        uint256 t1 = q.balanceOf(address(0xDEAD)) + hook.escrowedOf(address(0xDEAD), Currency.wrap(address(q)).toId());
        assertGt(t1, t0, "the creator tax was charged, so the route was never exempted");
    }

    /// The gas cap's STATED rationale, measured at a realistic transaction gas limit rather
    /// than at Foundry's default (where 1/64 of the limit is still enormous and the fallback
    /// survives an uncapped call anyway, which is why removing the cap kills nothing here).
    /// A keeper sends a normal transaction, not one with a billion gas.
    function test_ADV_the_gas_cap_is_load_bearing_at_a_realistic_tx_limit() public {
        Create2 f = new Create2();
        bytes memory ic = type(GasBurner).creationCode;
        bytes32 s = keccak256("adv.burn.realistic");
        address tre = f.predict(s, keccak256(ic));
        PoolKey memory k = _nativePool(tre, 3000, 60);
        _buyNative(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(tre, 0);
        assertEq(f.deploy(s, ic), tre);

        // 300k is a generous but ordinary keeper transaction.
        vm.prank(keeper);
        (bool ok,) = address(hook).call{gas: 300_000}(
            abi.encodeWithSelector(hook.redeemEscrow.selector, Currency.wrap(address(0)), tre)
        );
        assertTrue(ok, "with the cap, a 300k keeper tx settles a gas-burning recipient");
        assertEq(weth.balanceOf(tre), owed, "in WETH");
        emit log_named_uint("settled at a 300k tx limit against a gas burner (wei)", owed);
    }

    /// Recipient that is the hook itself, and recipient that is the PoolManager.
    function test_ADV_recipient_is_the_hook_or_the_manager() public {
        // The hook. setPolicy sees code, so this is only reachable on an ERC-20 pool.
        A_ERC20 q = _quoteBelowToken();
        PoolKey memory k = _erc20Pool(q, address(hook), 3000, 60);
        _buyErc20(k, int256(1_000 ether));
        uint256 cid = Currency.wrap(address(q)).toId();
        uint256 owed = hook.escrowedOf(address(hook), cid);
        assertGt(owed, 0, "booked under the hook's own name");
        vm.prank(keeper);
        hook.redeemEscrow(Currency.wrap(address(q)), address(hook));
        assertEq(q.balanceOf(address(hook)), owed, "and it lands, with no ledger left behind");
        assertEq(hook.escrowedOf(address(hook), cid), 0);

        // The manager.
        A_ERC20 q2 = _quoteBelowToken();
        PoolKey memory k2 = _erc20Pool(q2, address(pm), 500, 10);
        _buyErc20(k2, int256(1_000 ether));
        uint256 cid2 = Currency.wrap(address(q2)).toId();
        uint256 owed2 = hook.escrowedOf(address(pm), cid2);
        assertGt(owed2, 0, "booked under the manager's name");
        uint256 pmBefore = q2.balanceOf(address(pm));
        vm.prank(keeper);
        hook.redeemEscrow(Currency.wrap(address(q2)), address(pm));
        emit log_named_uint("manager-as-recipient: escrow paid to the manager itself", owed2);
        emit log_named_uint("manager quote balance before", pmBefore);
        emit log_named_uint("manager quote balance after", q2.balanceOf(address(pm)));
        assertEq(hook.escrowedOf(address(pm), cid2), 0, "ledger consumed either way");
    }

    /// A recipient that is deployed and then SELFDESTRUCTs. Post-Cancun that only removes code
    /// inside the creating transaction, so this is the shape that goes contract -> empty.
    function test_ADV_selfdestructing_recipient() public {
        Create2 f = new Create2();
        bytes memory ic = type(SelfNuker).creationCode;
        bytes32 s = keccak256("adv.nuke");
        address tre = f.predict(s, keccak256(ic));
        PoolKey memory k = _nativePool(tre, 3000, 60);
        _buyNative(k, int256(100 ether), 500 ether);
        uint256 owed = hook.escrowedOf(tre, 0);
        assertGt(owed, 0, "booked");
        assertEq(f.deploy(s, ic), tre);
        SelfNuker(payable(tre)).nuke(); // same-tx-as-creation? no: post-Cancun this only sweeps
        emit log_named_uint("code length after selfdestruct", tre.code.length);
        vm.prank(keeper);
        assertEq(hook.redeemEscrow(Currency.wrap(address(0)), tre), owed, "still settles");
        assertEq(tre.balance + weth.balanceOf(tre), owed, "paid in full");
    }
}

/// A payable recipient that costs almost nothing, for the gas-starvation sweep.
contract PayableCheap {
    receive() external payable {}
}

contract SelfNuker {
    receive() external payable {}
    function nuke() external { selfdestruct(payable(address(this))); }
}
