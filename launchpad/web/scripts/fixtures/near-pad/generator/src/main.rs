//! Prints fixtures.json for scripts/near-pad.test.mjs. Every expected value comes from the
//! NEAR pad's own `pad_common` crate (math.rs, validate.rs); `compute_buy` / `compute_sell`
//! are the market's methods (token/src/lib.rs) copied verbatim onto that math, because they are
//! methods of the contract struct and cannot be called without a NEAR runtime.
use pad_common::types::{LaunchRules, TokenMeta};
use pad_common::*;
use serde_json::{json, Value};

struct Lcg(u64);
impl Lcg {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        self.0 >> 11
    }
    fn below(&mut self, n: u128) -> u128 {
        let v = ((self.next() as u128) << 64) | self.next() as u128;
        v % n
    }
}

fn s(v: u128) -> Value {
    Value::String(v.to_string())
}

// token/src/lib.rs compute_buy, verbatim on `pad_common::math` (fields as arguments).
fn compute_buy(v_n: u128, v_t: u128, real_t: u128, fee_bps: u16, payment: u128, premium_bps: u16) -> Value {
    let fee = math::fee_on(payment, fee_bps);
    let premium = math::fee_on(payment - fee, premium_bps);
    let near_in = payment - fee - premium;
    let (tokens_out, new_n, new_t) = math::swap_out(v_n, v_t, near_in);
    let left = real_t;
    if tokens_out >= left {
        let (need, need_n) = math::input_for_output(v_n, v_t, left);
        let after_fee = math::gross_for_net(need, premium_bps);
        let gross = math::gross_for_net(after_fee, fee_bps);
        assert!(need <= near_in && gross <= payment, "internal: sell-out quote");
        return json!({"tokensOut": s(left), "nearIn": s(need), "fee": s(gross - after_fee), "premium": s(after_fee - need),
            "refund": s(payment - gross), "newVN": s(need_n), "newVT": s(v_t - left), "graduates": true});
    }
    json!({"tokensOut": s(tokens_out), "nearIn": s(near_in), "fee": s(fee), "premium": s(premium), "refund": "0",
        "newVN": s(new_n), "newVT": s(new_t), "graduates": false})
}

// token/src/lib.rs compute_sell + the `gross <= real_n` refusal (quote_sell answers zero).
fn compute_sell(v_n: u128, v_t: u128, real_n: u128, fee_bps: u16, amount: u128) -> Value {
    let (gross, new_t, new_n) = math::swap_out(v_t, v_n, amount);
    if gross > real_n {
        return Value::Null;
    }
    let fee = math::fee_on(gross, fee_bps);
    json!({"nearOut": s(gross - fee), "gross": s(gross), "fee": s(fee), "newVN": s(new_n), "newVT": s(new_t)})
}

fn main() {
    let mut r = Lcg(0x5eed_a5c0_1234_9876);
    let bps_set: [u16; 9] = [0, 1, 10, 50, 99, 100, 300, 3000, 9999];

    // fee_on / gross_for_net
    let mut fees = vec![];
    for i in 0..200 {
        let amount = match i % 4 { 0 => r.below(1_000), 1 => r.below(ONE_NEAR), 2 => r.below(1_000 * ONE_NEAR), _ => r.below(MAX_VIRTUAL_NEAR * 10) };
        let bps = bps_set[i % bps_set.len()];
        fees.push(json!({"amount": s(amount), "bps": bps, "fee": s(math::fee_on(amount, bps)), "grossForNet": s(math::gross_for_net(amount, bps))}));
    }

    // swap_out / input_for_output
    let mut swaps = vec![];
    for i in 0..200 {
        let rin = 1 + r.below(if i % 2 == 0 { 1_000 * ONE_NEAR } else { VIRTUAL_TOKEN * 2 });
        let rout = 1 + r.below(if i % 2 == 0 { VIRTUAL_TOKEN * 2 } else { 1_000 * ONE_NEAR });
        let amt = r.below(rin * 3 + 1);
        let (o, ni, no) = math::swap_out(rin, rout, amt);
        let want = r.below(rout);
        let (inp, nin) = math::input_for_output(rin, rout, want);
        swaps.push(json!({"rIn": s(rin), "rOut": s(rout), "amountIn": s(amt), "out": s(o), "newIn": s(ni), "newOut": s(no),
            "wantOut": s(want), "inputFor": s(inp), "inputNewIn": s(nin)}));
    }

    // compute_buy: random reserves on a real curve (virtual NEAR, some sold), every fee/premium pair.
    let mut buys = vec![];
    let virtuals = [ABS_MIN_VIRTUAL_NEAR, ONE_NEAR, 30 * ONE_NEAR, 190 * ONE_NEAR, 800 * ONE_NEAR, 20_000 * ONE_NEAR];
    for i in 0..400 {
        let vn0 = virtuals[i % virtuals.len()];
        let raise = validate::curve_raise(vn0);
        let fee_bps = [0u16, 30, 100][i % 3];
        let premium_bps = [0u16, 0, 1, 1500, 3000][i % 5];
        // A state reached by buying `spent` NEAR (net) from the start of the curve.
        let spent = if i % 7 == 0 { 0 } else { r.below(raise) };
        let (sold, v_n, v_t) = math::swap_out(vn0, VIRTUAL_TOKEN, spent);
        let real_t = CURVE_SUPPLY.saturating_sub(sold);
        if real_t == 0 { continue; }
        let payment = match i % 5 { 0 => r.below(1_000_000), 1 => r.below(ONE_NEAR), 2 => r.below(raise + 1), 3 => raise * 2 + r.below(raise + 1), _ => r.below(raise / 3 + 1) };
        buys.push(json!({"vN": s(v_n), "vT": s(v_t), "realT": s(real_t), "feeBps": fee_bps, "premiumBps": premium_bps, "payment": s(payment),
            "result": compute_buy(v_n, v_t, real_t, fee_bps, payment, premium_bps)}));
    }

    // compute_sell on states reached by buying.
    let mut sells = vec![];
    for i in 0..300 {
        let vn0 = virtuals[i % virtuals.len()];
        let raise = validate::curve_raise(vn0);
        let fee_bps = [0u16, 30, 100][i % 3];
        let spent = 1 + r.below(raise);
        let (sold, v_n, v_t) = math::swap_out(vn0, VIRTUAL_TOKEN, spent);
        let real_n = v_n - vn0;
        let amount = match i % 4 { 0 => r.below(sold + 1), 1 => sold, 2 => sold + 1 + r.below(1_000_000), _ => r.below(1_000_000) };
        sells.push(json!({"vN": s(v_n), "vT": s(v_t), "realN": s(real_n), "feeBps": fee_bps, "amount": s(amount),
            "result": compute_sell(v_n, v_t, real_n, fee_bps, amount)}));
    }

    let raises: Vec<Value> = [ABS_MIN_VIRTUAL_NEAR, ONE_NEAR, 7 * ONE_NEAR / 3, 190 * ONE_NEAR, 800 * ONE_NEAR, MAX_VIRTUAL_NEAR]
        .iter().map(|v| json!({"virtualNear": s(*v), "raise": s(validate::curve_raise(*v))})).collect();

    let decays: Vec<Value> = [(3000u16, 0u64, 1000u64), (3000, 999, 1000), (3000, 1000, 1000), (3000, 5, 0), (1, 999, 1000), (2999, 1234, 3_600_000), (3000, 3_599_999, 3_600_000), (17, 77, 100)]
        .iter().map(|(a, e, d)| json!({"start": a, "elapsed": e, "duration": d, "value": math::linear_decay(*a, *e, *d)})).collect();

    let symbols = ["PEPE", "a1", "ABCDEFGHIJ", "", "ABCDEFGHIJK", "PE PE", "PEPE$", "near", "wNear", "USDC", "usdt", "stNEAR", "LiNEAR", "\u{0420}EPE", "PEP\u{0415}", "P\u{200b}EPE", "Ｐepe", "x"];
    let names = ["Pepe the Frog", "a", " Pepe", "Pepe ", "Pe  pe", "Pepe\u{200b}", "P\u{0435}pe", "Pepe\tFrog", "Pepe\u{00a0}Frog", "~!#$%^&*()_+{}|:<>?", "émoji", "x".repeat(32).leak(), "x".repeat(33).leak()];
    let urls = ["https://example.com/a.png", "ipfs://bafy", "ar://abc", "https://", "ipfs://", "http://example.com", "javascript:alert(1)", "data:image/svg+xml;base64,AAAA",
        "https://real.com@evil.com/x", "https://exa mple.com", "https://ex\u{0430}mple.com", "https://x.com/<script>", "https://x.com/a\"b", "https://x.com/a'b", "https://x.com/a`b",
        "https://x.com/{a}", "https://x.com/a|b", "https://x.com/a^b", "https://x.com/a\\b", "HTTPS://example.com", "https://x.com/%20ok?q=1#f"];
    let long_ok = format!("https://{}", "a".repeat(504));
    let long_bad = format!("https://{}", "a".repeat(505));
    let descs = ["", "line one\nline two", "tab\there", "emoji \u{1f600}", "cr\r\nlf", "plain ~ text"];
    let long_desc_ok = "x".repeat(1000);
    let long_desc_bad = "x".repeat(1001);

    let mut validators = json!({
        "symbols": symbols.iter().map(|x| json!({"s": x, "ok": validate::valid_symbol(x)})).collect::<Vec<_>>(),
        "names": names.iter().map(|x| json!({"s": x, "ok": validate::valid_name(x)})).collect::<Vec<_>>(),
        "urls": urls.iter().chain([long_ok.as_str(), long_bad.as_str()].iter()).map(|x| json!({"s": x, "ok": validate::valid_url(x)})).collect::<Vec<_>>(),
        "descriptions": descs.iter().chain([long_desc_ok.as_str(), long_desc_bad.as_str()].iter()).map(|x| json!({"s": x, "ok": validate::valid_description(x)})).collect::<Vec<_>>(),
    });
    let metas = [
        ("Pepe", "PEPE", "", None), ("Pepe", "NEAR", "", None), ("P\u{0435}pe", "PEPE", "", None), ("Pepe", "PEPE", "tab\t", None),
        ("Pepe", "PEPE", "", Some("http://x.com/a.png")), ("Pepe", "PEPE", "ok", Some("ipfs://bafy")),
    ];
    validators["metadata"] = Value::Array(metas.iter().map(|(n, sy, d, i)| {
        let m = TokenMeta { name: n.to_string(), symbol: sy.to_string(), description: d.to_string(), icon: i.map(|x| x.to_string()), reference: None };
        json!({"meta": {"name": n, "symbol": sy, "description": d, "icon": i}, "error": validate::metadata(&m).err()})
    }).collect());
    let acc = |x: &str| x.parse::<near_sdk::AccountId>().unwrap();
    let rules = [
        LaunchRules::default(),
        LaunchRules { anti_snipe_bps: 3000, anti_snipe_duration_ms: 3_600_000, ..Default::default() },
        LaunchRules { anti_snipe_bps: 3001, anti_snipe_duration_ms: 3_600_000, ..Default::default() },
        LaunchRules { anti_snipe_bps: 100, anti_snipe_duration_ms: 0, ..Default::default() },
        LaunchRules { anti_snipe_bps: 100, anti_snipe_duration_ms: 3_600_001, ..Default::default() },
        LaunchRules { allowlist: vec![acc("a.testnet")], allowlist_duration_ms: 1, ..Default::default() },
        LaunchRules { allowlist: vec![acc("a.testnet"), acc("a.testnet")], allowlist_duration_ms: 1, ..Default::default() },
        LaunchRules { allowlist: vec![], allowlist_duration_ms: 1, ..Default::default() },
        LaunchRules { allowlist: vec![acc("a.testnet")], allowlist_duration_ms: 86_400_001, ..Default::default() },
        LaunchRules { max_buy_bps: 9, max_buy_duration_ms: 1, ..Default::default() },
        LaunchRules { max_buy_bps: 10, max_buy_duration_ms: 86_400_001, ..Default::default() },
        LaunchRules { max_buy_bps: 10_000, max_buy_duration_ms: 86_400_000, ..Default::default() },
        LaunchRules { max_buy_bps: 10_001, max_buy_duration_ms: 1, ..Default::default() },
        LaunchRules { max_buy_bps: 50, max_buy_duration_ms: 0, ..Default::default() },
    ];
    validators["rules"] = Value::Array(rules.iter().map(|x| json!({"rules": x, "error": validate::rules(x).err()})).collect());

    let out = json!({
        "constants": {"ONE_NEAR": s(ONE_NEAR), "TOTAL_SUPPLY": s(TOTAL_SUPPLY), "CURVE_SUPPLY": s(CURVE_SUPPLY), "POOL_SUPPLY": s(POOL_SUPPLY),
            "VIRTUAL_TOKEN": s(VIRTUAL_TOKEN), "ABS_MIN_VIRTUAL_NEAR": s(ABS_MIN_VIRTUAL_NEAR), "MAX_VIRTUAL_NEAR": s(MAX_VIRTUAL_NEAR),
            "HOLDER_STORAGE_DEPOSIT": s(HOLDER_STORAGE_DEPOSIT), "MAX_ANTI_SNIPE_BPS": MAX_ANTI_SNIPE_BPS, "MAX_ANTI_SNIPE_DURATION_MS": MAX_ANTI_SNIPE_DURATION_MS,
            "MAX_RULE_WINDOW_MS": MAX_RULE_WINDOW_MS, "MAX_ALLOWLIST_LEN": MAX_ALLOWLIST_LEN, "MIN_MAX_BUY_BPS": MIN_MAX_BUY_BPS},
        "fees": fees, "swaps": swaps, "buys": buys, "sells": sells, "raises": raises, "decays": decays, "validators": validators,
    });
    println!("{}", serde_json::to_string_pretty(&out).unwrap());
}
