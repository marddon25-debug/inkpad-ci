// Pure math for the pad. Everything here is a free function so it can be unit- and fuzz-tested
// directly, and the TypeScript quoter (lib/starknet/pad/curve.ts) mirrors it line for line.
//
// THE CURVE IS PUMP.FUN'S. Constant product on virtual reserves, with pump.fun's exact
// rounding (program + @pump-fun/pump-sdk, read 2026-10-11):
//   buy  cost   = amount * vQ / (vT - amount) + 1            (floor, then +1: pool's favour)
//   buy  tokens = input  * vT / (vQ + input)                 (floor)
//   sell gross  = amount * vQ / (vT + amount)                (floor)
//   fee(x, bps) = ceil(x * bps / 10_000), charged per fee leg (protocol, creator, ...)
//   buys pay cost + fees ON TOP; sells receive gross - fees.
// The curve completes when the real token reserve reaches zero.

use core::integer::{u512, u512_safe_div_rem_by_u256};
use core::num::traits::{Sqrt, WideMul};
use crate::ekubo::{MAX_SQRT_RATIO, MAX_TICK_MAGNITUDE, MIN_SQRT_RATIO, i129};

pub const BPS: u256 = 10_000;

// pump.fun mainnet Global (initial_virtual_token_reserves, initial_real_token_reserves,
// token_total_supply) at 6 decimals. Immutable here: no admin can change the curve shape.
pub const TOKEN_DECIMALS: u8 = 6;
pub const TOTAL_SUPPLY: u256 = 1_000_000_000_000_000; // 1,000,000,000.000000
pub const INITIAL_VIRTUAL_TOKEN_RESERVES: u256 = 1_073_000_000_000_000; // 1,073,000,000
pub const INITIAL_REAL_TOKEN_RESERVES: u256 = 793_100_000_000_000; // 793,100,000 on the curve
// Kept back for the Ekubo pool at migration: 206,900,000.
pub const MIGRATION_TOKEN_RESERVE: u256 = TOTAL_SUPPLY - INITIAL_REAL_TOKEN_RESERVES;

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct BuyBreakdown {
    // tokens leaving the curve
    pub tokens: u256,
    // quote added to the curve (moves virtual + real quote reserves)
    pub curve_cost: u256,
    pub protocol_fee: u256,
    pub creator_fee: u256,
    // anti-snipe premium (0 outside a launch's disclosed window)
    pub premium_fee: u256,
    // what the buyer pays in total
    pub total: u256,
}

#[derive(Copy, Drop, Serde, PartialEq, Debug)]
pub struct SellBreakdown {
    pub tokens: u256,
    // quote leaving the curve
    pub gross: u256,
    pub protocol_fee: u256,
    pub creator_fee: u256,
    // what the seller receives
    pub net: u256,
}

pub fn ceil_div(a: u256, b: u256) -> u256 {
    assert(b != 0, 'DIV_ZERO');
    let q = a / b;
    if q * b == a {
        q
    } else {
        q + 1
    }
}

pub fn fee(amount: u256, bps: u16) -> u256 {
    ceil_div(amount * bps.into(), BPS)
}

pub fn min_u256(a: u256, b: u256) -> u256 {
    if a < b {
        a
    } else {
        b
    }
}

// Quote needed to take `amount` tokens off the curve, before fees (pump.fun buy quote).
pub fn buy_cost(v_quote: u256, v_token: u256, amount: u256) -> u256 {
    assert(amount < v_token, 'AMOUNT_GE_VTOKEN');
    amount * v_quote / (v_token - amount) + 1
}

// Tokens bought by `input` quote added to the curve (pump.fun buy-by-quote quote).
pub fn tokens_for_input(v_quote: u256, v_token: u256, input: u256) -> u256 {
    input * v_token / (v_quote + input)
}

// Gross quote paid out for `amount` tokens returned to the curve.
pub fn sell_gross(v_quote: u256, v_token: u256, amount: u256) -> u256 {
    amount * v_quote / (v_token + amount)
}

pub fn buy_breakdown(
    v_quote: u256,
    v_token: u256,
    real_token: u256,
    amount: u256,
    protocol_bps: u16,
    creator_bps: u16,
    premium_bps: u16,
) -> BuyBreakdown {
    let tokens = min_u256(amount, real_token);
    if tokens == 0 {
        return BuyBreakdown {
            tokens: 0,
            curve_cost: 0,
            protocol_fee: 0,
            creator_fee: 0,
            premium_fee: 0,
            total: 0,
        };
    }
    let curve_cost = buy_cost(v_quote, v_token, tokens);
    let protocol_fee = fee(curve_cost, protocol_bps);
    let creator_fee = fee(curve_cost, creator_bps);
    let premium_fee = fee(curve_cost, premium_bps);
    BuyBreakdown {
        tokens,
        curve_cost,
        protocol_fee,
        creator_fee,
        premium_fee,
        total: curve_cost + protocol_fee + creator_fee + premium_fee,
    }
}

// Spend-at-most-`quote_in` buy. The SDK's own formula is input = (amount - 1) * 1e4 / (1e4 + B);
// the pad keeps 4 raw units of headroom instead of 1 so that cost (+1) and up to three ceil'd fee
// legs can never push the total above `quote_in` (proof in tests/test_math.cairo). 4 raw units of
// an 18-decimal quote is 4e-18 STRK.
pub fn exact_in_input(quote_in: u256, total_bps: u16) -> u256 {
    if quote_in <= 4 {
        return 0;
    }
    (quote_in - 4) * BPS / (BPS + total_bps.into())
}

pub fn buy_exact_in_breakdown(
    v_quote: u256,
    v_token: u256,
    real_token: u256,
    quote_in: u256,
    protocol_bps: u16,
    creator_bps: u16,
    premium_bps: u16,
) -> BuyBreakdown {
    let input = exact_in_input(quote_in, protocol_bps + creator_bps + premium_bps);
    let tokens = tokens_for_input(v_quote, v_token, input);
    buy_breakdown(v_quote, v_token, real_token, tokens, protocol_bps, creator_bps, premium_bps)
}

pub fn sell_breakdown(
    v_quote: u256, v_token: u256, real_quote: u256, amount: u256, protocol_bps: u16, creator_bps: u16,
) -> SellBreakdown {
    // Solvency clamp: the curve can only pay out what THIS launch collected. With pump.fun's
    // rounding (buys round up, sells round down) this never binds; it is a backstop.
    let gross = min_u256(sell_gross(v_quote, v_token, amount), real_quote);
    let protocol_fee = fee(gross, protocol_bps);
    let creator_fee = fee(gross, creator_bps);
    let fees = protocol_fee + creator_fee;
    let net = if gross > fees {
        gross - fees
    } else {
        0
    };
    SellBreakdown { tokens: amount, gross, protocol_fee, creator_fee, net }
}

// Disclosed anti-snipe premium: starts at `launch_fee_bps` and falls linearly to 0 over
// `window` seconds after the launch block. 0 when the creator did not enable it.
pub fn premium_bps(launch_fee_bps: u16, window: u64, created_at: u64, now: u64) -> u16 {
    if launch_fee_bps == 0 || window == 0 || now >= created_at + window {
        return 0;
    }
    let elapsed = if now > created_at {
        now - created_at
    } else {
        0
    };
    let left: u256 = (window - elapsed).into();
    let bps: u256 = launch_fee_bps.into() * left / window.into();
    bps.try_into().unwrap()
}

pub fn pow2(n: u32) -> u256 {
    assert(n < 256, 'POW2_RANGE');
    let mut r: u256 = 1;
    // binary exponentiation keeps this at <= 8 multiplications
    let mut base: u256 = 2;
    let mut e = n;
    while e != 0 {
        if e % 2 == 1 {
            r = r * base;
        }
        e = e / 2;
        if e != 0 {
            base = base * base;
        }
    }
    r
}

pub fn bit_length(x: u256) -> u32 {
    let mut n: u32 = 0;
    let mut v = x;
    while v != 0 {
        v = v / 2;
        n += 1;
    }
    n
}

// floor-ish sqrt(num / den) * 2^128: Ekubo's sqrt_ratio for price token1/token0 = num/den.
// num and den must be in (0, 2^128). Relative error < 2^-120 for ratios near 1, about 2^-65 for
// very small ratios; the pool is set to exactly this value, so it has no economic effect.
pub fn sqrt_ratio_x128(num: u256, den: u256) -> u256 {
    assert(num != 0 && den != 0, 'RATIO_ZERO');
    assert(num.high == 0 && den.high == 0, 'RATIO_RANGE');
    let bl_n = bit_length(num);
    let bl_d = bit_length(den);
    // pick an even shift s so x = num * 2^s / den sits around 2^251..2^253
    let mut s: u32 = 252 + bl_d - bl_n;
    if s % 2 == 1 {
        s -= 1;
    }
    let prod: u512 = if s < 128 {
        num.wide_mul(pow2(s))
    } else {
        let a: u512 = num.wide_mul(pow2(s - 128));
        assert(a.limb3 == 0, 'RATIO_SHIFT');
        u512 { limb0: 0, limb1: a.limb0, limb2: a.limb1, limb3: a.limb2 }
    };
    let den_nz: NonZero<u256> = den.try_into().unwrap();
    let (q, _) = u512_safe_div_rem_by_u256(prod, den_nz);
    assert(q.limb2 == 0 && q.limb3 == 0, 'RATIO_OVERFLOW');
    let x = u256 { low: q.limb0, high: q.limb1 };
    let sq: u256 = x.sqrt().into();
    let half = s / 2;
    if half <= 128 {
        sq * pow2(128 - half)
    } else {
        sq / pow2(half - 128)
    }
}

// A tick near `sqrt_ratio` (within ~1.4M ticks). The pad only uses it as a starting point:
// the pool price is then moved to the exact ratio through zero liquidity, which costs nothing.
pub fn tick_estimate(sqrt_ratio: u256) -> i129 {
    assert(sqrt_ratio >= MIN_SQRT_RATIO && sqrt_ratio <= MAX_SQRT_RATIO, 'SQRT_RATIO_RANGE');
    let bl = bit_length(sqrt_ratio); // floor(log2) = bl - 1
    // ticks per doubling of sqrt_ratio = 2 * ln 2 / ln 1.000001 = 1386294.36
    let (mag, sign) = if bl >= 129 {
        ((bl - 129).into() * 1386294_u128, false)
    } else {
        ((129 - bl).into() * 1386294_u128, true)
    };
    let capped = if mag > MAX_TICK_MAGNITUDE {
        MAX_TICK_MAGNITUDE
    } else {
        mag
    };
    i129 { mag: capped, sign: if capped == 0 {
        false
    } else {
        sign
    } }
}
