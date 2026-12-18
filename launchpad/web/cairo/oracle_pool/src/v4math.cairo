//! Uniswap v4-core's swap math, ported to Cairo so a swap here gives exactly what the same swap gives on Arc's v4 pool,
//! to the wei. Ports of v4-core's MIT-licensed libraries (FullMath, UnsafeMath, SqrtPriceMath, SwapMath, TickMath,
//! TickBitmap word logic, BitMath, LiquidityMath; lib/v4-core/src/libraries, SPDX MIT), line for line, overflow checks
//! included. `get_tick_at_sqrt_price` is a binary search for v4's documented result ("the greatest tick for which
//! getSqrtPriceAtTick(tick) <= sqrtPriceX96") instead of its log2 bit trick: same output, more steps.
use core::integer::u512_safe_div_rem_by_u256;
use core::num::traits::WideMul;
use core::num::traits::Pow;

pub const MIN_TICK: i32 = -887272;
pub const MAX_TICK: i32 = 887272;
pub const MIN_SQRT_PRICE: u256 = 4295128739;
pub const MAX_SQRT_PRICE: u256 = 1461446703485210103287273052203988822378723970342;
const MAX_U160: u256 = 0xffffffffffffffffffffffffffffffffffffffff;
const Q96: u256 = 0x1000000000000000000000000;
const MAX_SWAP_FEE: u256 = 1_000_000;

// ── FullMath / UnsafeMath ──

/// floor(a * b / d) with a 512-bit product; reverts if d == 0 or the result exceeds 2^256 (FullMath.mulDiv).
pub fn mul_div(a: u256, b: u256, d: u256) -> u256 {
    let (q, _) = mul_div_rem(a, b, d);
    q
}

/// ceil(a * b / d) (FullMath.mulDivRoundingUp).
pub fn mul_div_rounding_up(a: u256, b: u256, d: u256) -> u256 {
    let (q, r) = mul_div_rem(a, b, d);
    if r > 0 {
        q + 1 // reverts on overflow, as v4's `require(++result > 0)`
    } else {
        q
    }
}

fn mul_div_rem(a: u256, b: u256, d: u256) -> (u256, u256) {
    let nz: NonZero<u256> = d.try_into().expect('MulDiv');
    let (q, r) = u512_safe_div_rem_by_u256(a.wide_mul(b), nz);
    assert(q.limb2 == 0 && q.limb3 == 0, 'MulDiv');
    (u256 { low: q.limb0, high: q.limb1 }, r)
}

/// ceil(x / y), y > 0 (UnsafeMath.divRoundingUp).
pub fn div_rounding_up(x: u256, y: u256) -> u256 {
    let q = x / y;
    if q * y != x {
        q + 1
    } else {
        q
    }
}

/// a * b if it fits in 256 bits.
fn mul_fits(a: u256, b: u256) -> Option<u256> {
    let w = a.wide_mul(b);
    if w.limb2 == 0 && w.limb3 == 0 {
        Option::Some(u256 { low: w.limb0, high: w.limb1 })
    } else {
        Option::None
    }
}

fn to_u160(x: u256) -> u256 {
    assert(x <= MAX_U160, 'SafeCastOverflow');
    x
}

// ── SqrtPriceMath ──

pub fn get_next_sqrt_price_from_amount0_rounding_up(sqrt_p: u256, liquidity: u128, amount: u256, add: bool) -> u256 {
    if amount == 0 {
        return sqrt_p;
    }
    let numerator1: u256 = liquidity.into() * Q96;
    if add {
        if let Option::Some(product) = mul_fits(amount, sqrt_p) {
            // numerator1 + product, if it doesn't overflow (v4: denominator >= numerator1)
            let (denominator, overflow) = core::num::traits::OverflowingAdd::overflowing_add(numerator1, product);
            if !overflow {
                return mul_div_rounding_up(numerator1, sqrt_p, denominator);
            }
        }
        div_rounding_up(numerator1, (numerator1 / sqrt_p) + amount)
    } else {
        let product = mul_fits(amount, sqrt_p);
        let ok = match product {
            Option::Some(p) => numerator1 > p,
            Option::None => false,
        };
        assert(ok, 'PriceOverflow');
        let denominator = numerator1 - product.unwrap();
        to_u160(mul_div_rounding_up(numerator1, sqrt_p, denominator))
    }
}

pub fn get_next_sqrt_price_from_amount1_rounding_down(sqrt_p: u256, liquidity: u128, amount: u256, add: bool) -> u256 {
    let l: u256 = liquidity.into();
    if add {
        let quotient = if amount <= MAX_U160 {
            (amount * Q96) / l
        } else {
            mul_div(amount, Q96, l)
        };
        to_u160(sqrt_p + quotient)
    } else {
        let quotient = if amount <= MAX_U160 {
            div_rounding_up(amount * Q96, l)
        } else {
            mul_div_rounding_up(amount, Q96, l)
        };
        assert(sqrt_p > quotient, 'NotEnoughLiquidity');
        sqrt_p - quotient
    }
}

pub fn get_next_sqrt_price_from_input(sqrt_p: u256, liquidity: u128, amount_in: u256, zero_for_one: bool) -> u256 {
    assert(sqrt_p != 0 && liquidity != 0, 'InvalidPriceOrLiquidity');
    if zero_for_one {
        get_next_sqrt_price_from_amount0_rounding_up(sqrt_p, liquidity, amount_in, true)
    } else {
        get_next_sqrt_price_from_amount1_rounding_down(sqrt_p, liquidity, amount_in, true)
    }
}

pub fn get_next_sqrt_price_from_output(sqrt_p: u256, liquidity: u128, amount_out: u256, zero_for_one: bool) -> u256 {
    assert(sqrt_p != 0 && liquidity != 0, 'InvalidPriceOrLiquidity');
    if zero_for_one {
        get_next_sqrt_price_from_amount1_rounding_down(sqrt_p, liquidity, amount_out, false)
    } else {
        get_next_sqrt_price_from_amount0_rounding_up(sqrt_p, liquidity, amount_out, false)
    }
}

pub fn get_amount0_delta(a: u256, b: u256, liquidity: u128, round_up: bool) -> u256 {
    let (lo, hi) = if a > b { (b, a) } else { (a, b) };
    assert(lo != 0, 'InvalidPrice');
    let numerator1: u256 = liquidity.into() * Q96;
    let numerator2 = hi - lo;
    if round_up {
        div_rounding_up(mul_div_rounding_up(numerator1, numerator2, hi), lo)
    } else {
        mul_div(numerator1, numerator2, hi) / lo
    }
}

pub fn get_amount1_delta(a: u256, b: u256, liquidity: u128, round_up: bool) -> u256 {
    let diff = if a > b { a - b } else { b - a };
    let (q, r) = mul_div_rem(liquidity.into(), diff, Q96);
    if round_up && r > 0 {
        q + 1
    } else {
        q
    }
}

// ── SwapMath ──

/// max(next, limit) going down (zeroForOne), min(next, limit) going up.
pub fn get_sqrt_price_target(zero_for_one: bool, next: u256, limit: u256) -> u256 {
    if zero_for_one {
        if next >= limit { next } else { limit }
    } else {
        if next < limit { next } else { limit }
    }
}

/// SwapMath.computeSwapStep. `remaining` is the magnitude of amountRemaining; `exact_in` its sign (v4: negative).
/// Returns (sqrtPriceNext, amountIn, amountOut, feeAmount).
pub fn compute_swap_step(
    sqrt_cur: u256, sqrt_target: u256, liquidity: u128, remaining: u256, exact_in: bool, fee_pips: u256,
) -> (u256, u256, u256, u256) {
    let zero_for_one = sqrt_cur >= sqrt_target;
    let mut sqrt_next = 0;
    let mut amount_in = 0;
    let mut amount_out = 0;
    let mut fee_amount = 0;
    if exact_in {
        let less_fee = mul_div(remaining, MAX_SWAP_FEE - fee_pips, MAX_SWAP_FEE);
        amount_in =
            if zero_for_one {
                get_amount0_delta(sqrt_target, sqrt_cur, liquidity, true)
            } else {
                get_amount1_delta(sqrt_cur, sqrt_target, liquidity, true)
            };
        if less_fee >= amount_in {
            sqrt_next = sqrt_target;
            fee_amount =
                if fee_pips == MAX_SWAP_FEE {
                    amount_in
                } else {
                    mul_div_rounding_up(amount_in, fee_pips, MAX_SWAP_FEE - fee_pips)
                };
        } else {
            amount_in = less_fee;
            sqrt_next = get_next_sqrt_price_from_input(sqrt_cur, liquidity, less_fee, zero_for_one);
            fee_amount = remaining - amount_in;
        }
        amount_out =
            if zero_for_one {
                get_amount1_delta(sqrt_next, sqrt_cur, liquidity, false)
            } else {
                get_amount0_delta(sqrt_cur, sqrt_next, liquidity, false)
            };
    } else {
        amount_out =
            if zero_for_one {
                get_amount1_delta(sqrt_target, sqrt_cur, liquidity, false)
            } else {
                get_amount0_delta(sqrt_cur, sqrt_target, liquidity, false)
            };
        if remaining >= amount_out {
            sqrt_next = sqrt_target;
        } else {
            amount_out = remaining;
            sqrt_next = get_next_sqrt_price_from_output(sqrt_cur, liquidity, amount_out, zero_for_one);
        }
        amount_in =
            if zero_for_one {
                get_amount0_delta(sqrt_next, sqrt_cur, liquidity, true)
            } else {
                get_amount1_delta(sqrt_cur, sqrt_next, liquidity, true)
            };
        fee_amount = mul_div_rounding_up(amount_in, fee_pips, MAX_SWAP_FEE - fee_pips);
    }
    (sqrt_next, amount_in, amount_out, fee_amount)
}

// ── TickMath ──

fn mul_shift_128(price: u256, c: u256) -> u256 {
    let p = price * c; // price < 2^129 and c < 2^128: no overflow (as in v4)
    p.high.into()
}

pub fn get_sqrt_price_at_tick(tick: i32) -> u256 {
    let abs: u32 = if tick < 0 { (-tick).try_into().unwrap() } else { tick.try_into().unwrap() };
    assert(abs <= 887272, 'InvalidTick');
    let mut price: u256 = if abs & 0x1 != 0 { 0xfffcb933bd6fad37aa2d162d1a594001 } else { 0x100000000000000000000000000000000 };
    if abs & 0x2 != 0 { price = mul_shift_128(price, 0xfff97272373d413259a46990580e213a); }
    if abs & 0x4 != 0 { price = mul_shift_128(price, 0xfff2e50f5f656932ef12357cf3c7fdcc); }
    if abs & 0x8 != 0 { price = mul_shift_128(price, 0xffe5caca7e10e4e61c3624eaa0941cd0); }
    if abs & 0x10 != 0 { price = mul_shift_128(price, 0xffcb9843d60f6159c9db58835c926644); }
    if abs & 0x20 != 0 { price = mul_shift_128(price, 0xff973b41fa98c081472e6896dfb254c0); }
    if abs & 0x40 != 0 { price = mul_shift_128(price, 0xff2ea16466c96a3843ec78b326b52861); }
    if abs & 0x80 != 0 { price = mul_shift_128(price, 0xfe5dee046a99a2a811c461f1969c3053); }
    if abs & 0x100 != 0 { price = mul_shift_128(price, 0xfcbe86c7900a88aedcffc83b479aa3a4); }
    if abs & 0x200 != 0 { price = mul_shift_128(price, 0xf987a7253ac413176f2b074cf7815e54); }
    if abs & 0x400 != 0 { price = mul_shift_128(price, 0xf3392b0822b70005940c7a398e4b70f3); }
    if abs & 0x800 != 0 { price = mul_shift_128(price, 0xe7159475a2c29b7443b29c7fa6e889d9); }
    if abs & 0x1000 != 0 { price = mul_shift_128(price, 0xd097f3bdfd2022b8845ad8f792aa5825); }
    if abs & 0x2000 != 0 { price = mul_shift_128(price, 0xa9f746462d870fdf8a65dc1f90e061e5); }
    if abs & 0x4000 != 0 { price = mul_shift_128(price, 0x70d869a156d2a1b890bb3df62baf32f7); }
    if abs & 0x8000 != 0 { price = mul_shift_128(price, 0x31be135f97d08fd981231505542fcfa6); }
    if abs & 0x10000 != 0 { price = mul_shift_128(price, 0x9aa508b5b7a84e1c677de54f3e99bc9); }
    if abs & 0x20000 != 0 { price = mul_shift_128(price, 0x5d6af8dedb81196699c329225ee604); }
    if abs & 0x40000 != 0 { price = mul_shift_128(price, 0x2216e584f5fa1ea926041bedfe98); }
    if abs & 0x80000 != 0 { price = mul_shift_128(price, 0x48a170391f7dc42444e8fa2); }
    if tick > 0 {
        price = core::num::traits::Bounded::<u256>::MAX / price;
    }
    (price + 0xffffffff) / 0x100000000 // shr(32, add(price, 2^32 - 1))
}

/// TickMath.getTickAtSqrtPrice: the greatest tick whose sqrt price is <= `sqrt_p`, by v4's own log2 approximation
/// (14 squarings) and its one-tick correction. v4's signed 256-bit log is carried here as u256 plus a 2^200 bias (a
/// multiple of 2^128, so the floor shifts stay exact).
pub fn get_tick_at_sqrt_price(sqrt_p: u256) -> i32 {
    assert(sqrt_p >= MIN_SQRT_PRICE && sqrt_p < MAX_SQRT_PRICE, 'InvalidSqrtPrice');
    let price = sqrt_p * 0x100000000; // << 32
    let msb = most_significant_bit(price);
    let mut r = if msb >= 128 { price / pow2(msb - 127) } else { price * pow2(127 - msb) };
    // log_2 = (msb - 128) << 64, then the fraction bits 63..50
    let m: i128 = msb.into();
    let mut log_2: i128 = (m - 128) * 0x10000000000000000;
    let mut inc: i128 = 0x8000000000000000; // 2^63, halved each round down to 2^50
    let mut round: u8 = 0;
    while round < 14 {
        r = (r * r) / 0x80000000000000000000000000000000; // >> 127 (r < 2^129, so r*r < 2^256)
        if r.high != 0 { // r >> 128 == 1
            log_2 += inc;
            r = r / 2;
        }
        inc = inc / 2;
        round += 1;
    };
    // log_sqrt10001 = log_2 * 255738958999603826347141 (Q22.128), biased by 2^200 to stay unsigned
    let bias: u256 = pow2(200);
    let k: u256 = 255738958999603826347141;
    let x: u256 = if log_2 >= 0 {
        let l: u128 = log_2.try_into().unwrap();
        bias + l.into() * k
    } else {
        let l: u128 = (-log_2).try_into().unwrap();
        bias - l.into() * k
    };
    let shift = pow2(128);
    let unbias: i128 = 0x1000000000000000000; // 2^72 = bias >> 128
    let lo_q: u128 = ((x - 3402992956809132418596140100660247210) / shift).try_into().unwrap();
    let hi_q: u128 = ((x + 291339464771989622907027621153398088495) / shift).try_into().unwrap();
    let lo_i: i128 = lo_q.try_into().unwrap();
    let hi_i: i128 = hi_q.try_into().unwrap();
    let tick_low: i32 = (lo_i - unbias).try_into().unwrap();
    let tick_hi: i32 = (hi_i - unbias).try_into().unwrap();
    if tick_low == tick_hi {
        tick_low
    } else if get_sqrt_price_at_tick(tick_hi) <= sqrt_p {
        tick_hi
    } else {
        tick_low
    }
}

// ── TickBitmap (word logic; the words live in the caller's storage) / BitMath / LiquidityMath ──

/// floor(tick / spacing) (TickBitmap.compress).
pub fn compress(tick: i32, spacing: i32) -> i32 {
    let q = tick / spacing;
    if tick % spacing < 0 { q - 1 } else { q }
}

/// (wordPos, bitPos) of a compressed tick (TickBitmap.position).
pub fn position(compressed: i32) -> (i16, u8) {
    let w = if compressed < 0 { (compressed + 1) / 256 - 1 } else { compressed / 256 };
    let b: u8 = (compressed - w * 256).try_into().unwrap();
    (w.try_into().unwrap(), b)
}

pub fn pow2(n: u8) -> u256 {
    2_u256.pow(n.into())
}

pub fn most_significant_bit(x: u256) -> u8 {
    assert(x > 0, 'BitMath');
    let mut r: u8 = 0;
    let mut v: u128 = if x.high != 0 {
        r = 128;
        x.high
    } else {
        x.low
    };
    if v >= 0x10000000000000000 { v = v / 0x10000000000000000; r += 64; }
    if v >= 0x100000000 { v = v / 0x100000000; r += 32; }
    if v >= 0x10000 { v = v / 0x10000; r += 16; }
    if v >= 0x100 { v = v / 0x100; r += 8; }
    if v >= 0x10 { v = v / 0x10; r += 4; }
    if v >= 0x4 { v = v / 0x4; r += 2; }
    if v >= 0x2 { r += 1; }
    r
}

pub fn least_significant_bit(x: u256) -> u8 {
    assert(x > 0, 'BitMath');
    // the lowest set bit of x is the msb of x & (~x + 1) = x & -x
    let low = x & ((~x) + 1);
    most_significant_bit(low)
}

/// TickBitmap.nextInitializedTickWithinOneWord on one word's bits (`word` = the bitmap word the lookup reads).
/// Returns (next, initialized).
pub fn next_in_word(word: u256, tick: i32, spacing: i32, lte: bool) -> (i32, bool) {
    let compressed = compress(tick, spacing);
    if lte {
        let (_, bit) = position(compressed);
        let mask = if bit == 255 { core::num::traits::Bounded::<u256>::MAX } else { pow2(bit + 1) - 1 };
        let masked = word & mask;
        if masked != 0 {
            let msb: i32 = most_significant_bit(masked).into();
            let b: i32 = bit.into();
            ((compressed - (b - msb)) * spacing, true)
        } else {
            let b: i32 = bit.into();
            ((compressed - b) * spacing, false)
        }
    } else {
        let c1 = compressed + 1;
        let (_, bit) = position(c1);
        let mask = ~(pow2(bit) - 1);
        let masked = word & mask;
        let b: i32 = bit.into();
        if masked != 0 {
            let lsb: i32 = least_significant_bit(masked).into();
            ((c1 + (lsb - b)) * spacing, true)
        } else {
            ((c1 + (255 - b)) * spacing, false)
        }
    }
}

/// The word `next_in_word` must read for (tick, lte).
pub fn word_for(tick: i32, spacing: i32, lte: bool) -> i16 {
    let c = compress(tick, spacing);
    let (w, _) = position(if lte { c } else { c + 1 });
    w
}

/// LiquidityMath.addDelta.
pub fn add_delta(x: u128, y: i128) -> u128 {
    if y < 0 {
        let d: u128 = (-y).try_into().unwrap();
        assert(x >= d, 'SafeCastOverflow');
        x - d
    } else {
        let d: u128 = y.try_into().unwrap();
        let (z, o) = core::num::traits::OverflowingAdd::overflowing_add(x, d);
        assert(!o, 'SafeCastOverflow');
        z
    }
}
