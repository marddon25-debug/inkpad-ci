//! Fixture generator for the web client's lib/sol/padSol.ts (scripts/sol-pad.test.mjs).
//! Uses the program crate's own types (instruction enum, account structs, events, math) and its
//! tests' independent model (tests/common/model.rs), so every byte and number comes from Rust.
//!
//! Regenerate (offline, the program's own Cargo.lock):
//!   cd web/scripts/fixtures/sol-pad/generator
//!   CARGO_TARGET_DIR=/tmp/solfix-target cargo run --offline -q > ../fixtures.json

#[path = "../../../../../../contracts/solana/pad_launch/tests/common/model.rs"]
#[allow(dead_code)]
mod model;

use pad_launch::constants::*;
use pad_launch::events::{ConfigUpdated, Event, FeesClaimed, Graduated, LaunchRulesSet, Launched, Trade};
use pad_launch::instruction::{BuyQuote, CreateArgs, LaunchInstruction, SellQuote};
use pad_launch::math;
use pad_launch::state::{AllowlistHeader, Config, Market};
use borsh::BorshSerialize;
use model::Model;
use solana_program::pubkey::Pubkey;
use std::fmt::Write;
use std::str::FromStr;

fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
}
fn q(s: &str) -> String {
    format!("\"{s}\"")
}
fn key(i: u8) -> Pubkey {
    // Deterministic, distinct keys: sha-free (bytes i, i+1, ...).
    let mut b = [0u8; 32];
    for (k, x) in b.iter_mut().enumerate() {
        *x = i.wrapping_mul(31).wrapping_add(k as u8 * 7);
    }
    Pubkey::new_from_array(b)
}

fn ix_json(name: &str, ix: &LaunchInstruction, args: &str) -> String {
    format!("{{\"name\":{},\"args\":{},\"hex\":{}}}", q(name), args, q(&hex(&borsh::to_vec(ix).unwrap())))
}

fn ev<E: Event + BorshSerialize>(e: &E) -> String {
    let mut b = E::DISCRIMINATOR.to_vec();
    e.serialize(&mut b).unwrap();
    hex(&b)
}

fn state(m: &Model) -> String {
    format!(
        "{{\"v_n\":\"{}\",\"v_t\":\"{}\",\"real_sol\":\"{}\",\"real_tokens\":\"{}\",\"pool_reserve\":\"{}\",\"circulating\":\"{}\",\"burned\":\"{}\",\"graduated\":{},\"creator_fees\":\"{}\",\"treasury_fees\":\"{}\"}}",
        m.v_n, m.v_t, m.real_sol, m.real_tokens, m.pool_reserve, m.circulating, m.burned, m.graduated, m.creator_fees, m.treasury_fees
    )
}

fn main() {
    let mut out = String::from("{");

    // ---------- instructions ----------
    let t = key(1);
    let a = key(2);
    let full = CreateArgs {
        name: "Arc Pad Token".into(),
        symbol: "PAD".into(),
        uri: "https://pad.example/meta/abc.json".into(),
        virtual_sol: 9 * LAMPORTS_PER_SOL,
        max_create_fee: 10_000_000,
        anti_snipe_bps: 3_000,
        anti_snipe_duration_s: 600,
        allowlist_duration_s: 900,
        allowlist_mode: ALLOWLIST_GATE | ALLOWLIST_EXEMPT,
        max_buy_bps: 100,
        max_buy_duration_s: 1_200,
    };
    let maxed = CreateArgs {
        name: "x".repeat(32),
        symbol: "ABCDEFGHI0".into(),
        uri: format!("https://{}", "a".repeat(192)),
        virtual_sol: 0,
        max_create_fee: u64::MAX,
        anti_snipe_bps: 0,
        anti_snipe_duration_s: 0,
        allowlist_duration_s: 0,
        allowlist_mode: 0,
        max_buy_bps: 0,
        max_buy_duration_s: 0,
    };
    let create_args = |c: &CreateArgs| {
        format!(
            "{{\"name\":{},\"symbol\":{},\"uri\":{},\"virtualSol\":\"{}\",\"maxCreateFee\":\"{}\",\"antiSnipeBps\":\"{}\",\"antiSnipeDurationS\":\"{}\",\"allowlistDurationS\":\"{}\",\"allowlistMode\":{},\"maxBuyBps\":\"{}\",\"maxBuyDurationS\":\"{}\"}}",
            q(&c.name), q(&c.symbol), q(&c.uri), c.virtual_sol, c.max_create_fee, c.anti_snipe_bps, c.anti_snipe_duration_s,
            c.allowlist_duration_s, c.allowlist_mode, c.max_buy_bps, c.max_buy_duration_s
        )
    };
    let addrs: Vec<Pubkey> = (10..37).map(key).collect();
    let addrs_json = format!("[{}]", addrs.iter().map(|k| q(&k.to_string())).collect::<Vec<_>>().join(","));
    let ixs = vec![
        ix_json("InitializeConfig", &LaunchInstruction::InitializeConfig { treasury: t }, &format!("{{\"treasury\":{}}}", q(&t.to_string()))),
        ix_json(
            "UpdateConfig",
            &LaunchInstruction::UpdateConfig {
                treasury: None,
                fee_bps: Some(250),
                creator_share_bps: Some(5_000),
                create_fee: Some(10_000_000),
                graduation_fee: None,
                paused: Some(false),
                platform_supply_bps: Some(75),
            },
            "{\"feeBps\":\"250\",\"creatorShareBps\":\"5000\",\"createFee\":\"10000000\",\"paused\":false,\"platformSupplyBps\":\"75\"}",
        ),
        ix_json("UpdateConfigTreasury", &LaunchInstruction::UpdateConfig { treasury: Some(a), fee_bps: None, creator_share_bps: None, create_fee: None, graduation_fee: Some(2 * LAMPORTS_PER_SOL), paused: Some(true), platform_supply_bps: None },
            &format!("{{\"treasury\":{},\"graduationFee\":\"2000000000\",\"paused\":true}}", q(&a.to_string()))),
        ix_json("AllowlistInit", &LaunchInstruction::AllowlistInit, "{}"),
        ix_json("AllowlistAppend", &LaunchInstruction::AllowlistAppend { addresses: addrs.clone() }, &format!("{{\"addresses\":{addrs_json}}}")),
        ix_json("AllowlistAppend1", &LaunchInstruction::AllowlistAppend { addresses: vec![a] }, &format!("{{\"addresses\":[{}]}}", q(&a.to_string()))),
        ix_json("AllowlistClose", &LaunchInstruction::AllowlistClose, "{}"),
        ix_json("Create", &LaunchInstruction::Create(full.clone()), &create_args(&full)),
        ix_json("CreateMaxed", &LaunchInstruction::Create(maxed.clone()), &create_args(&maxed)),
        ix_json("Buy", &LaunchInstruction::Buy { amount_in: 1_234_567_890, min_tokens_out: 42_000_000_000, max_sol_cost: u64::MAX }, "{\"amountIn\":\"1234567890\",\"minTokensOut\":\"42000000000\",\"maxSolCost\":\"18446744073709551615\"}"),
        ix_json("Sell", &LaunchInstruction::Sell { amount: 987_654_321_000, min_sol_out: 1 }, "{\"amount\":\"987654321000\",\"minSolOut\":\"1\"}"),
        ix_json("ClaimFees", &LaunchInstruction::ClaimFees, "{}"),
        ix_json("QuoteBuy", &LaunchInstruction::QuoteBuy { amount_in: 5 * LAMPORTS_PER_SOL, buyer: a }, &format!("{{\"amountIn\":\"5000000000\",\"buyer\":{}}}", q(&a.to_string()))),
        ix_json("QuoteSell", &LaunchInstruction::QuoteSell { amount: 1 }, "{\"amount\":\"1\"}"),
    ];
    write!(out, "\"instructions\":[{}],", ixs.join(",")).unwrap();

    // ---------- PDAs ----------
    let program = Pubkey::from_str("ENuEKmnt2awMaxLvZCDjAn2X53j1FTCkqS9dxEYMRKXx").unwrap();
    let t22 = Pubkey::from_str("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb").unwrap();
    let ata_prog = Pubkey::from_str("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL").unwrap();
    let loader = Pubkey::from_str("BPFLoaderUpgradeab1e11111111111111111111111").unwrap();
    let (config, cb) = Pubkey::find_program_address(&[CONFIG_SEED], &program);
    let (pdata, _) = Pubkey::find_program_address(&[program.as_ref()], &loader);
    let mut pdas = vec![format!("{{\"kind\":\"config\",\"address\":{},\"bump\":{cb}}}", q(&config.to_string())),
        format!("{{\"kind\":\"programData\",\"address\":{}}}", q(&pdata.to_string()))];
    for i in [3u8, 4, 5] {
        let mint = key(i);
        let owner = key(i + 50);
        let (m, mb) = Pubkey::find_program_address(&[MARKET_SEED, mint.as_ref()], &program);
        let (v, vb) = Pubkey::find_program_address(&[VAULT_SEED, mint.as_ref()], &program);
        let (al, ab) = Pubkey::find_program_address(&[ALLOWLIST_SEED, mint.as_ref()], &program);
        let (ata, _) = Pubkey::find_program_address(&[owner.as_ref(), t22.as_ref(), mint.as_ref()], &ata_prog);
        pdas.push(format!(
            "{{\"kind\":\"mint\",\"mint\":{},\"owner\":{},\"market\":{},\"marketBump\":{mb},\"vault\":{},\"vaultBump\":{vb},\"allowlist\":{},\"allowlistBump\":{ab},\"ata\":{}}}",
            q(&mint.to_string()), q(&owner.to_string()), q(&m.to_string()), q(&v.to_string()), q(&al.to_string()), q(&ata.to_string())
        ));
    }
    write!(out, "\"pdas\":[{}],", pdas.join(",")).unwrap();

    // ---------- accounts ----------
    let cfg = Config {
        tag: 1, bump: 254, paused: true, admin: key(6), pending_admin: key(7), treasury: key(8),
        fee_bps: 250, creator_share_bps: 3_333, create_fee: 10_000_000, graduation_fee: 1_500_000_000, launch_count: 77,
        platform_supply_bps: 60,
    };
    let mk = Market {
        tag: 2, bump: 253, vault_bump: 252, graduated: false, mint: key(9), creator: key(10), treasury: key(11), vault: key(12),
        index: 5, fee_bps: 100, creator_share_bps: 2_000, graduation_fee: 0, virtual_sol: 9 * LAMPORTS_PER_SOL,
        virtual_token: VIRTUAL_TOKEN, curve_supply: supply_split(50).1, pool_supply: supply_split(50).2, total_supply: TOTAL_SUPPLY,
        v_n: 10_000_000_000, v_t: 965_700_000_000_000, real_sol: 1_000_000_000, real_tokens: 685_800_000_000_000,
        pool_reserve: supply_split(50).2, circulating: 107_300_000_000_000, burned: 0, k_last: 9_657_000_000_000_000_000_000_000u128,
        creator_fees: 1_111, treasury_fees: 2_222, creator_fees_unclaimed: 333, treasury_fees_unclaimed: 444,
        start_ts: 1_800_000_000, anti_snipe_bps: 3_000, anti_snipe_duration_s: 600, allowlist_until: 1_800_000_900,
        allowlist_len: 3, max_buy_bps: 100, max_buy_until: -5, platform_supply: 5_000_000_000_000,
        allowlist_mode: ALLOWLIST_GATE | ALLOWLIST_EXEMPT, reserved: [7; 23],
    };
    let hdr = AllowlistHeader { tag: 3, bump: 251, sealed: true, padding: 0, len: 3, until: 1_800_000_900, authority: key(10), mint: key(9) };
    let mut al = borsh::to_vec(&hdr).unwrap();
    let mut list = vec![key(20), key(21), key(22)];
    list.sort_by(|x, y| x.to_bytes().cmp(&y.to_bytes()));
    for k in &list {
        al.extend_from_slice(k.as_ref());
    }
    write!(
        out,
        "\"accounts\":{{\"config\":{},\"configFields\":{{\"admin\":{},\"pendingAdmin\":{},\"treasury\":{}}},\"market\":{},\"marketFields\":{{\"mint\":{},\"creator\":{},\"treasury\":{},\"vault\":{},\"kLast\":\"{}\"}},\"allowlist\":{},\"allowlistEntries\":[{}]}},",
        q(&hex(&borsh::to_vec(&cfg).unwrap())), q(&key(6).to_string()), q(&key(7).to_string()), q(&key(8).to_string()),
        q(&hex(&borsh::to_vec(&mk).unwrap())), q(&key(9).to_string()), q(&key(10).to_string()), q(&key(11).to_string()), q(&key(12).to_string()), mk.k_last,
        q(&hex(&al)), list.iter().map(|k| q(&k.to_string())).collect::<Vec<_>>().join(",")
    )
    .unwrap();

    // ---------- return data ----------
    let bq = BuyQuote { tokens_out: 123, sol_in: 456, fee: 7, premium: 8, refund: 9, graduates: true, premium_bps: 2_999, allowed: false, max_tokens: u64::MAX };
    let sq = SellQuote { sol_out: 1_000_001, fee: 10_101 };
    write!(out, "\"returnData\":{{\"buy\":{},\"sell\":{}}},", q(&hex(&borsh::to_vec(&bq).unwrap())), q(&hex(&borsh::to_vec(&sq).unwrap()))).unwrap();

    // ---------- events ----------
    let trade = Trade { market: key(1), trader: key(2), is_buy: true, sol_amount: 11, token_amount: 22, fee: 33, premium: 44, v_n: 55, v_t: 66, real_sol: 77, real_tokens: 88, graduated: false, timestamp: 1_800_000_123 };
    let grad = Graduated { market: key(1), pool_sol: 1, pool_tokens: 2, burned: 3, graduation_fee: 4 };
    let launched = Launched { market: key(1), mint: key(2), creator: key(3), name: "Arc".into(), symbol: "ARC".into(), uri: "https://x".into(), index: 9, virtual_sol: 9 * LAMPORTS_PER_SOL, virtual_token: VIRTUAL_TOKEN, fee_bps: 100, creator_share_bps: 0, graduation_fee: 0, treasury: key(4), create_fee: 0, timestamp: 1_800_000_000, platform_supply: 5_000_000_000_000 };
    let rules = LaunchRulesSet { market: key(1), start_ts: 1, anti_snipe_bps: 2, anti_snipe_duration_s: 3, allowlist_until: 4, allowlist_len: 5, max_buy_bps: 6, max_buy_until: 7 };
    let claimed = FeesClaimed { market: key(1), creator_amount: 5, treasury_amount: 6 };
    let updated = ConfigUpdated { config: key(1), admin: key(2), pending_admin: key(3), treasury: key(4), fee_bps: 250, creator_share_bps: 5_000, create_fee: 7, graduation_fee: 8, paused: true, platform_supply_bps: 50 };
    write!(out, "\"events\":{{\"Trade\":{},\"Graduated\":{},\"Launched\":{},\"LaunchRulesSet\":{},\"FeesClaimed\":{},\"ConfigUpdated\":{}}},",
        q(&ev(&trade)), q(&ev(&grad)), q(&ev(&launched)), q(&ev(&rules)), q(&ev(&claimed)), q(&ev(&updated))).unwrap();

    // ---------- math ----------
    let mut mrows = vec![];
    for (amt, bps) in [(0u64, 100u64), (1, 100), (10_000, 100), (10_001, 100), (u64::MAX, 0), (123_456_789_012, 250), (u64::MAX, 9_999)] {
        mrows.push(format!("{{\"fn\":\"feeOn\",\"a\":\"{amt}\",\"b\":\"{bps}\",\"out\":\"{}\"}}", math::fee_on(amt, bps).unwrap()));
    }
    for (net, bps) in [(0u64, 0u64), (1, 100), (99, 250), (12_345, 500), (1_000_000_007, 3_000), (25_500_000_000, 100)] {
        mrows.push(format!("{{\"fn\":\"grossForNet\",\"a\":\"{net}\",\"b\":\"{bps}\",\"out\":\"{}\"}}", math::gross_for_net(net, bps).unwrap()));
    }
    for (s, e, d) in [(3_000u64, 0u64, 3_600u64), (3_000, 1_800, 3_600), (3_000, 3_599, 3_600), (3_000, 3_600, 3_600), (3_000, 0, 0), (2_500, 7, 600)] {
        mrows.push(format!("{{\"fn\":\"linearDecay\",\"a\":\"{s}\",\"b\":\"{e}\",\"c\":\"{d}\",\"out\":\"{}\"}}", math::linear_decay(s, e, d).unwrap()));
    }
    for (ri, ro, ai) in [(30_000_000_000u64, VIRTUAL_TOKEN, 1_000_000_000u64), (9_000_000_000, VIRTUAL_TOKEN, 1), (1_000, 1_000_000, 10)] {
        let (o, ni, no) = math::swap_out(ri, ro, ai).unwrap();
        mrows.push(format!("{{\"fn\":\"swapOut\",\"a\":\"{ri}\",\"b\":\"{ro}\",\"c\":\"{ai}\",\"out\":[\"{o}\",\"{ni}\",\"{no}\"]}}"));
    }
    for (ri, ro, ao) in [(30_000_000_000u64, VIRTUAL_TOKEN, CURVE_SUPPLY), (9_000_000_000, VIRTUAL_TOKEN, 123_456_789)] {
        let (need, ni) = math::input_for_output(ri, ro, ao).unwrap();
        mrows.push(format!("{{\"fn\":\"inputForOutput\",\"a\":\"{ri}\",\"b\":\"{ro}\",\"c\":\"{ao}\",\"out\":[\"{need}\",\"{ni}\"]}}"));
    }
    write!(out, "\"math\":[{}],", mrows.join(",")).unwrap();

    // ---------- model sequences (the program tests' independent model) ----------
    let mut seqs = vec![];
    // 1. trade.rs deterministic fuzz shape: 2.5% fee, 33.33% creator share, floor virtual SOL.
    {
        let mut m = Model::new(MIN_VIRTUAL_SOL, 250, 3_333, 0);
        let mut held = [0u64; 5];
        let mut seed = 0x9e37_79b9_7f4a_7c15u64;
        let mut rnd = move || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let mut steps = vec![];
        for _ in 0..120 {
            let u = (rnd() % 5) as usize;
            if held[u] > 0 && rnd() % 2 == 0 {
                let amount = match rnd() % 3 {
                    0 => held[u],
                    1 => 1 + rnd() % held[u],
                    _ => held[u] / 2 + 1,
                }
                .min(held[u]);
                let s = m.sell(amount);
                held[u] -= amount;
                steps.push(format!("{{\"op\":\"sell\",\"amount\":\"{amount}\",\"solOut\":\"{}\",\"fee\":\"{}\",\"gross\":\"{}\",\"state\":{}}}", s.sol_out, s.fee, s.gross, state(&m)));
            } else {
                let payment = match rnd() % 3 {
                    0 => 2 + rnd() % 10_000,
                    1 => rnd() % (3 * LAMPORTS_PER_SOL),
                    _ => LAMPORTS_PER_SOL / 10 + rnd() % LAMPORTS_PER_SOL,
                };
                if m.quote_buy(payment, 0).tokens == 0 {
                    continue;
                }
                let b = m.buy(payment, 0);
                held[u] += b.tokens;
                steps.push(format!("{{\"op\":\"buy\",\"payment\":\"{payment}\",\"premiumBps\":\"0\",\"tokens\":\"{}\",\"solIn\":\"{}\",\"fee\":\"{}\",\"premium\":\"{}\",\"refund\":\"{}\",\"graduates\":{},\"state\":{}}}", b.tokens, b.sol_in, b.fee, b.premium, b.refund, b.graduates, state(&m)));
            }
        }
        seqs.push(format!("{{\"name\":\"fuzz\",\"virtualSol\":\"{}\",\"feeBps\":\"250\",\"shareBps\":\"3333\",\"gradFee\":\"0\",\"platformBps\":\"50\",\"steps\":[{}]}}", MIN_VIRTUAL_SOL, steps.join(",")));
    }
    // 2. premium buys, graduation with refund and a graduation fee, then pool trades.
    for (vs, fee, share, gfee, prem) in [(MIN_VIRTUAL_SOL, 100u64, 0u64, 0u64, 2_999u64), (DEFAULT_VIRTUAL_SOL, 100, 5_000, 2 * LAMPORTS_PER_SOL, 1_500), (MIN_VIRTUAL_SOL, 500, 10_000, MAX_GRADUATION_FEE, 0)] {
        let mut m = Model::new(vs, fee, share, gfee);
        let mut steps = vec![];
        let mut bal = 0u64;
        let buys: [(u64, u64); 4] = [(LAMPORTS_PER_SOL, prem), (3 * LAMPORTS_PER_SOL + 7, prem / 2), (vs * 5, prem / 3), (LAMPORTS_PER_SOL / 2, 0)];
        for (p, pb) in buys {
            let b = m.buy(p, pb);
            bal += b.tokens;
            steps.push(format!("{{\"op\":\"buy\",\"payment\":\"{p}\",\"premiumBps\":\"{pb}\",\"tokens\":\"{}\",\"solIn\":\"{}\",\"fee\":\"{}\",\"premium\":\"{}\",\"refund\":\"{}\",\"graduates\":{},\"state\":{}}}", b.tokens, b.sol_in, b.fee, b.premium, b.refund, b.graduates, state(&m)));
            if b.graduates {
                let g = m.graduation.clone().unwrap();
                steps.push(format!("{{\"op\":\"graduation\",\"poolSol\":\"{}\",\"poolTokens\":\"{}\",\"burned\":\"{}\"}}", g.pool_sol, g.pool_tokens, g.burned));
            }
        }
        for amount in [bal / 10, bal / 3, 1_000_000] {
            let s = m.sell(amount);
            bal -= amount;
            steps.push(format!("{{\"op\":\"sell\",\"amount\":\"{amount}\",\"solOut\":\"{}\",\"fee\":\"{}\",\"gross\":\"{}\",\"state\":{}}}", s.sol_out, s.fee, s.gross, state(&m)));
        }
        seqs.push(format!("{{\"name\":\"graduate-{vs}-{fee}-{share}-{gfee}\",\"virtualSol\":\"{vs}\",\"feeBps\":\"{fee}\",\"shareBps\":\"{share}\",\"gradFee\":\"{gfee}\",\"platformBps\":\"50\",\"steps\":[{}]}}", steps.join(",")));
    }
    // 3. Platform supply sold back: buys, the treasury dumps its whole supply first, then every
    //    buyer sells everything (the last sells are capped at the real reserve), then the curve
    //    is bought to graduation. At 0, 0.5% and 1%.
    for pbps in [0u64, 50, MAX_PLATFORM_SUPPLY_BPS] {
        let vs = MIN_VIRTUAL_SOL;
        let mut m = Model::with_platform(vs, 100, 2_000, 0, pbps);
        let cut = supply_split(pbps).0;
        let mut steps = vec![];
        let sell = |m: &mut Model, amount: u64, steps: &mut Vec<String>| {
            let s = m.sell(amount);
            steps.push(format!("{{\"op\":\"sell\",\"amount\":\"{amount}\",\"solOut\":\"{}\",\"fee\":\"{}\",\"gross\":\"{}\",\"state\":{}}}", s.sol_out, s.fee, s.gross, state(m)));
        };
        let buy = |m: &mut Model, p: u64, steps: &mut Vec<String>| -> u64 {
            let b = m.buy(p, 0);
            steps.push(format!("{{\"op\":\"buy\",\"payment\":\"{p}\",\"premiumBps\":\"0\",\"tokens\":\"{}\",\"solIn\":\"{}\",\"fee\":\"{}\",\"premium\":\"{}\",\"refund\":\"{}\",\"graduates\":{},\"state\":{}}}", b.tokens, b.sol_in, b.fee, b.premium, b.refund, b.graduates, state(m)));
            if b.graduates {
                let g = m.graduation.clone().unwrap();
                steps.push(format!("{{\"op\":\"graduation\",\"poolSol\":\"{}\",\"poolTokens\":\"{}\",\"burned\":\"{}\"}}", g.pool_sol, g.pool_tokens, g.burned));
            }
            b.tokens
        };
        let t1 = buy(&mut m, 2 * LAMPORTS_PER_SOL, &mut steps);
        let t2 = buy(&mut m, 3 * LAMPORTS_PER_SOL + 11, &mut steps);
        if cut > 0 {
            sell(&mut m, cut, &mut steps);
        }
        sell(&mut m, t2, &mut steps);
        if m.quote_sell(t1).sol_out > 0 {
            sell(&mut m, t1, &mut steps); // capped at the reserve when cut > 0
        }
        buy(&mut m, 60 * LAMPORTS_PER_SOL, &mut steps); // graduates, the sold-back supply included
        seqs.push(format!("{{\"name\":\"platform-sellback-{pbps}\",\"virtualSol\":\"{vs}\",\"feeBps\":\"100\",\"shareBps\":\"2000\",\"gradFee\":\"0\",\"platformBps\":\"{pbps}\",\"steps\":[{}]}}", steps.join(",")));
    }
    write!(out, "\"sequences\":[{}],", seqs.join(",")).unwrap();

    // ---------- supply splits (src/constants.rs supply_split) ----------
    let splits: Vec<String> = [0u64, 1, 50, 75, 100]
        .iter()
        .map(|&b| {
            let (p, c, q) = supply_split(b);
            format!("{{\"bps\":\"{b}\",\"platform\":\"{p}\",\"curve\":\"{c}\",\"pool\":\"{q}\",\"virtualToken\":\"{}\"}}", virtual_token_for(b))
        })
        .collect();
    write!(out, "\"splits\":[{}]", splits.join(",")).unwrap();
    out.push('}');
    println!("{out}");
}
