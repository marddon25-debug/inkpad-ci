// SPDX-License-Identifier: MIT
pragma solidity 0.8.26;

// Independent evidence for frozen-hook audit findings. Passing tests reproduce current
// failure modes; they do not certify or repair them. No production test helpers are used.
import {Test} from "forge-std/Test.sol";
import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {PoolManager} from "v4-core/src/PoolManager.sol";
import {IPoolManager} from "v4-core/src/interfaces/IPoolManager.sol";
import {IHooks} from "v4-core/src/interfaces/IHooks.sol";
import {PoolKey} from "v4-core/src/types/PoolKey.sol";
import {Currency} from "v4-core/src/types/Currency.sol";
import {SwapParams, ModifyLiquidityParams} from "v4-core/src/types/PoolOperation.sol";
import {StateLibrary} from "v4-core/src/libraries/StateLibrary.sol";
import {TickMath} from "v4-core/src/libraries/TickMath.sol";
import {PoolSwapTest} from "v4-core/src/test/PoolSwapTest.sol";
import {PoolModifyLiquidityTest} from "v4-core/src/test/PoolModifyLiquidityTest.sol";
import {TaxHook} from "../src/v4/TaxHook.sol";
import {HookMiner} from "../src/v4/HookMiner.sol";

contract QPAAsset is ERC20 {
    constructor() ERC20("Audit fixture", "FIX") {}

    function mint(address to, uint256 amount) external {
        _mint(to, amount);
    }

    function deposit() external payable {
        _mint(msg.sender, msg.value);
    }
}

interface IQPARecipient {
    function onPayout() external;
}

/// Behavioral model, not a USDC/USDT implementation or live-token fork. Ordinary ERC20s
/// do not call recipients; the separately armed callback models a malicious quote asset.
contract QPAQuote is QPAAsset {
    error Blacklisted(address account);
    mapping(address => bool) public blacklisted;
    address public callbackSender;
    address public callbackRecipient;

    function setBlacklisted(address account, bool blocked) external {
        blacklisted[account] = blocked;
    }

    function setCallback(address from, address to) external {
        callbackSender = from;
        callbackRecipient = to;
    }

    function _update(address from, address to, uint256 amount) internal override {
        if (blacklisted[from]) revert Blacklisted(from);
        if (blacklisted[to]) revert Blacklisted(to);
        super._update(from, to, amount);
        if (from == callbackSender && to == callbackRecipient && to != address(0)) {
            IQPARecipient(to).onPayout();
        }
    }
}

contract QPARecipient is IQPARecipient {
    TaxHook public immutable hook;
    IPoolManager public immutable manager;
    Currency public immutable quote;
    uint8 public mode;
    uint256 public callbacks;
    bytes4 public nestedFailure;

    constructor(TaxHook h, IPoolManager m, Currency q) {
        hook = h;
        manager = m;
        quote = q;
    }

    function setMode(uint8 m) external {
        mode = m;
    }

    function onPayout() external {
        require(msg.sender == Currency.unwrap(quote), "only quote fixture");
        callbacks++;
        if (mode == 1) {
            (bool ok, bytes memory reason) =
                address(hook).call(abi.encodeCall(hook.redeemEscrow, (quote, address(this))));
            require(!ok, "unexpected second redemption");
            if (reason.length >= 4) nestedFailure = bytes4(reason);
        } else if (mode == 2) {
            // The transfer succeeds, but leaves this recipient's 1-unit debt unsettled.
            // The ordinary caller/router cannot settle an arbitrary recipient's delta.
            manager.take(quote, address(0xD00D), 1);
        }
    }
}

contract QuotePayoutAdversarialTest is Test {
    using StateLibrary for IPoolManager;

    PoolManager manager;
    PoolSwapTest swapRouter;
    PoolModifyLiquidityTest liquidityRouter;
    TaxHook hook;
    QPAAsset token;
    QPAQuote quote;
    PoolKey key;
    bool tokenIs0;
    address constant LAUNCHPAD = address(0xA001);
    address constant TRADER = address(0xB001);
    address constant CREATOR = address(0xC001);
    address constant PLATFORM = address(0xF001);
    address constant KEEPER = address(0xE001);

    function setUp() public {
        manager = new PoolManager(address(this));
        swapRouter = new PoolSwapTest(manager);
        liquidityRouter = new PoolModifyLiquidityTest(manager);
        QPAAsset wrappedNative = new QPAAsset();
        bytes memory initCode =
            abi.encodePacked(type(TaxHook).creationCode, abi.encode(manager, LAUNCHPAD, address(wrappedNative)));
        (address expected, bytes32 salt) = HookMiner.find(address(this), uint160(0xC4), initCode);
        hook = new TaxHook{salt: salt}(manager, LAUNCHPAD, address(wrappedNative));
        assertEq(address(hook), expected);
        token = new QPAAsset();
        quote = new QPAQuote();
        tokenIs0 = address(token) < address(quote);
        token.mint(address(this), 500_000_000 ether);
        token.mint(TRADER, 50_000 ether);
        quote.mint(TRADER, 50_000 ether);
        token.approve(address(liquidityRouter), type(uint256).max);
        vm.startPrank(TRADER);
        token.approve(address(swapRouter), type(uint256).max);
        quote.approve(address(swapRouter), type(uint256).max);
        vm.stopPrank();
    }

    function _pool(address creator) internal {
        key = PoolKey({
            currency0: Currency.wrap(tokenIs0 ? address(token) : address(quote)),
            currency1: Currency.wrap(tokenIs0 ? address(quote) : address(token)),
            fee: 3000,
            tickSpacing: 60,
            hooks: IHooks(address(hook))
        });
        manager.initialize(key, TickMath.getSqrtPriceAtTick(0));
        TaxHook.Policy memory policy;
        policy.token = address(token);
        policy.treasury = creator;
        policy.platform = PLATFORM;
        policy.baseTaxBps = 200;
        policy.launchTaxBps = 2500;
        policy.launchTaxDuration = 1 hours;
        policy.platformFeeBps = 100;
        policy.totalSupply = 1_000_000_000 ether;
        vm.prank(LAUNCHPAD);
        hook.setPolicy(key, policy);
        liquidityRouter.modifyLiquidity(
            key,
            ModifyLiquidityParams({
                tickLower: tokenIs0 ? int24(60) : int24(-60000),
                tickUpper: tokenIs0 ? int24(60000) : int24(-60),
                liquidityDelta: 5_000_000 ether,
                salt: 0
            }),
            ""
        );
        assertEq(quote.balanceOf(address(manager)), 0, "single-sided pool is genuinely cold");
    }

    function _trade(bool buy, int256 amount) internal returns (bool ok, bytes memory reason) {
        bool zeroForOne = buy ? !tokenIs0 : tokenIs0;
        vm.prank(TRADER);
        return address(swapRouter)
            .call(
                abi.encodeCall(
                    swapRouter.swap,
                    (
                        key,
                        SwapParams({
                        zeroForOne: zeroForOne,
                        amountSpecified: amount,
                        sqrtPriceLimitX96: zeroForOne ? TickMath.MIN_SQRT_PRICE + 1 : TickMath.MAX_SQRT_PRICE - 1
                    }),
                        PoolSwapTest.TestSettings({takeClaims: false, settleUsingBurn: false}),
                        bytes("")
                    )
                )
            );
    }

    function _successfulTrade(bool buy, int256 amount) internal {
        (bool ok, bytes memory reason) = _trade(buy, amount);
        if (!ok) assembly ("memory-safe") { revert(add(reason, 32), mload(reason)) }
    }

    function _warm() internal {
        _successfulTrade(true, -int256(50 ether)); // exact-input buy pays tax in token, not quote
        assertGt(quote.balanceOf(address(manager)), 0);
    }

    function _state(address creator) internal view returns (bytes32) {
        (uint160 price, int24 tick, uint24 protocolFee, uint24 lpFee) =
            IPoolManager(address(manager)).getSlot0(key.toId());
        uint256 cid = Currency.wrap(address(quote)).toId();
        return keccak256(
            abi.encode(
                price,
                tick,
                protocolFee,
                lpFee,
                hook.policyOf(key),
                token.balanceOf(TRADER),
                quote.balanceOf(TRADER),
                token.balanceOf(address(manager)),
                quote.balanceOf(address(manager)),
                quote.balanceOf(creator),
                quote.balanceOf(PLATFORM),
                token.balanceOf(creator),
                token.balanceOf(PLATFORM),
                manager.balanceOf(address(hook), cid),
                hook.escrowedOf(creator, cid),
                hook.escrowedOf(PLATFORM, cid)
            )
        );
    }

    function _contains(bytes memory data, bytes4 selector) internal pure returns (bool) {
        for (uint256 i; i + 4 <= data.length; ++i) {
            bytes4 found;
            assembly ("memory-safe") { found := mload(add(add(data, 32), i)) }
            if (found == selector) return true;
        }
        return false;
    }

    function _blockedSwap(address blockedRecipient, bool buy) internal {
        _pool(CREATOR);
        _warm();
        quote.setBlacklisted(blockedRecipient, true);
        bytes32 beforeState = _state(CREATOR);
        (bool ok, bytes memory reason) = _trade(buy, buy ? int256(10 ether) : -int256(1 ether));
        assertFalse(ok, "blacklisted fee recipient reverts entire hot-path trade");
        assertTrue(_contains(reason, QPAQuote.Blacklisted.selector), "failure originates in quote blacklist");
        assertEq(_state(CREATOR), beforeState, "trade, cuts, claims and volume all roll back");
        assertEq(hook.escrowedOf(blockedRecipient, Currency.wrap(address(quote)).toId()), 0, "no fallback escrow");
        quote.setBlacklisted(blockedRecipient, false);
        _successfulTrade(buy, buy ? int256(10 ether) : -int256(1 ether));
        assertGt(quote.balanceOf(blockedRecipient), 0, "same trade succeeds once issuer removes block");
    }

    function test_blacklistedCreator_revertsWarmExactOutputBuy() public {
        _blockedSwap(CREATOR, true);
    }

    function test_blacklistedPlatform_revertsWarmExactOutputBuy() public {
        _blockedSwap(PLATFORM, true);
    }

    function test_blacklistedCreator_revertsWarmExactInputSell() public {
        _blockedSwap(CREATOR, false);
    }

    function test_blacklistedPlatform_revertsWarmExactInputSell() public {
        _blockedSwap(PLATFORM, false);
    }

    function test_coldQuoteTradeEscrowsBlockedCreator_butRedemptionNeedsIssuerChange() public {
        _pool(CREATOR);
        quote.setBlacklisted(CREATOR, true);
        _successfulTrade(true, int256(100 ether));
        Currency currency = Currency.wrap(address(quote));
        uint256 owed = hook.escrowedOf(CREATOR, currency.toId());
        uint256 platformOwed = hook.escrowedOf(PLATFORM, currency.toId());
        uint256 claims = manager.balanceOf(address(hook), currency.toId());
        assertGt(owed, 0);
        assertEq(claims, owed + platformOwed, "fully backed hook claims");
        emit log_named_uint("blocked creator quote escrow (raw fixture units)", owed);
        for (uint256 i; i < 3; ++i) {
            vm.warp(block.timestamp + 365 days);
            vm.prank(address(uint160(0xE100 + i)));
            (bool ok, bytes memory reason) = address(hook).call(abi.encodeCall(hook.redeemEscrow, (currency, CREATOR)));
            assertFalse(ok, "time and different callers cannot clear issuer restriction");
            assertTrue(_contains(reason, QPAQuote.Blacklisted.selector));
            assertEq(hook.escrowedOf(CREATOR, currency.toId()), owed);
            assertEq(manager.balanceOf(address(hook), currency.toId()), claims, "failed payout does not burn claims");
            assertEq(quote.balanceOf(CREATOR), 0);
        }
        vm.prank(KEEPER);
        assertEq(hook.redeemEscrow(currency, PLATFORM), platformOwed, "healthy recipient remains independently payable");
        quote.setBlacklisted(CREATOR, false);
        vm.prank(KEEPER);
        assertEq(hook.redeemEscrow(currency, CREATOR), owed);
        assertEq(quote.balanceOf(CREATOR), owed);
        assertEq(hook.escrowedOf(CREATOR, currency.toId()), 0);
        assertEq(manager.balanceOf(address(hook), currency.toId()), 0);
    }

    function test_coldTradeSucceeds_butItsNextHotQuoteTradeIsBlocked() public {
        _pool(CREATOR);
        quote.setBlacklisted(CREATOR, true);
        _successfulTrade(true, int256(100 ether));
        bytes32 beforeState = _state(CREATOR);
        (bool ok, bytes memory reason) = _trade(true, int256(10 ether));
        assertFalse(ok);
        assertTrue(_contains(reason, QPAQuote.Blacklisted.selector));
        assertEq(_state(CREATOR), beforeState, "old escrow survives new swap failure");
        // This is payout-direction-specific, not a claim that every possible trade reverts.
        _successfulTrade(true, -int256(10 ether));
        assertGt(token.balanceOf(CREATOR), 0, "exact-input buy still pays unrestricted token-side fees");
    }

    function test_unrelatedManagerQuoteBalanceMakesFreshPoolBlacklistSensitive() public {
        _pool(CREATOR);
        // Balance comes from outside this launching pool. A manager donation has the same
        // branch-selecting effect as reserves held for an unrelated pool, without LP helpers.
        quote.mint(address(manager), 1_000 ether);
        quote.setBlacklisted(CREATOR, true);
        bytes32 beforeState = _state(CREATOR);
        (bool ok, bytes memory reason) = _trade(true, int256(100 ether));
        assertFalse(ok);
        assertTrue(_contains(reason, QPAQuote.Blacklisted.selector));
        assertEq(_state(CREATOR), beforeState);
        assertEq(hook.escrowedOf(CREATOR, Currency.wrap(address(quote)).toId()), 0);
    }

    function test_maliciousQuoteRecipientCannotDoubleRedeemSameEscrow() public {
        QPARecipient recipient = new QPARecipient(hook, manager, Currency.wrap(address(quote)));
        _pool(address(recipient));
        _successfulTrade(true, int256(100 ether));
        uint256 cid = Currency.wrap(address(quote)).toId();
        uint256 owed = hook.escrowedOf(address(recipient), cid);
        uint256 beforeClaims = manager.balanceOf(address(hook), cid);
        quote.setCallback(address(manager), address(recipient));
        recipient.setMode(1);
        vm.prank(KEEPER);
        assertEq(hook.redeemEscrow(Currency.wrap(address(quote)), address(recipient)), owed);
        assertEq(recipient.callbacks(), 1);
        assertEq(recipient.nestedFailure(), TaxHook.NothingEscrowed.selector);
        assertEq(quote.balanceOf(address(recipient)), owed, "paid exactly once");
        assertEq(manager.balanceOf(address(hook), cid), beforeClaims - owed);
        assertEq(hook.escrowedOf(address(recipient), cid), 0);
    }

    function test_maliciousQuoteRecipientCanPoisonEscrowSettlement_withoutStealing() public {
        QPARecipient recipient = new QPARecipient(hook, manager, Currency.wrap(address(quote)));
        _pool(address(recipient));
        _successfulTrade(true, int256(100 ether));
        Currency currency = Currency.wrap(address(quote));
        uint256 owed = hook.escrowedOf(address(recipient), currency.toId());
        quote.setCallback(address(manager), address(recipient));
        recipient.setMode(2);
        bytes32 beforeState = _state(address(recipient));
        vm.prank(KEEPER);
        (bool ok, bytes memory reason) =
            address(hook).call(abi.encodeCall(hook.redeemEscrow, (currency, address(recipient))));
        assertFalse(ok);
        assertEq(
            bytes4(reason), IPoolManager.CurrencyNotSettled.selector, "successful transfer poisons final settlement"
        );
        assertEq(_state(address(recipient)), beforeState);
        assertEq(quote.balanceOf(address(0xD00D)), 0, "attempted extra take is reverted too");
        recipient.setMode(0);
        vm.prank(KEEPER);
        assertEq(
            hook.redeemEscrow(currency, address(recipient)), owed, "same backing pays once recipient stops poisoning"
        );
    }

    function test_maliciousQuoteRecipientCanPoisonWarmSellSettlement_withoutStealing() public {
        QPARecipient recipient = new QPARecipient(hook, manager, Currency.wrap(address(quote)));
        _pool(address(recipient));
        _warm();
        quote.setCallback(address(manager), address(recipient));
        recipient.setMode(2);
        bytes32 beforeState = _state(address(recipient));
        (bool ok, bytes memory reason) = _trade(false, -int256(1 ether));
        assertFalse(ok);
        assertEq(bytes4(reason), IPoolManager.CurrencyNotSettled.selector);
        assertEq(_state(address(recipient)), beforeState);
        assertEq(quote.balanceOf(address(0xD00D)), 0);
        recipient.setMode(0);
        _successfulTrade(false, -int256(1 ether));
        assertGt(quote.balanceOf(address(recipient)), 0);
    }
}
