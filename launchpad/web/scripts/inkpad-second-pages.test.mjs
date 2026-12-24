// What a person sees and touches on INK Launcher's pages: node --test scripts/inkpad-second-pages.test.mjs
// The sheets are read the way a browser reads them (which rules match, which one wins) on small trees built like the
// pages' own, so a rule for a wide screen that outranks the phone's own rule is seen here without a browser.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import postcss from "postcss";
import parse from "postcss-selector-parser";

const WEB = process.env.WEB ?? path.resolve(import.meta.dirname, ".."); // (WEB=… runs it on another copy)
const SHEETS = ["inkpad.css", "ink-motion.css", "ink-bridge.css"];

/* ── a small tree: n("button.lq-h3[aria-pressed=true]", …) ── */
function n(spec, ...kids) {
  const m = { tag: /^[a-z][a-z0-9]*/i.exec(spec)?.[0] ?? "div", id: /#([\w-]+)/.exec(spec.replace(/\[[^\]]*\]/g, ""))?.[1], cls: [], at: {}, up: null, kids };
  for (const a of spec.matchAll(/\[([\w-]+)(?:=([^\]]*))?\]/g)) m.at[a[1]] = a[2] ?? "";
  m.cls = [...spec.replace(/\[[\w-]+(?:=[^\]]*)?\]/g, "").matchAll(/\.((?:\\.|[\w!:/%-])+)/g)].map((c) => c[1].replace(/\\/g, ""));
  for (const k of kids) k.up = m;
  return m;
}
const page = (...kids) => n("html[data-look=modern][data-snpad][data-inkpad]", n("body", n("div.ink-shell.lq", n("main", ...kids))));
const all = (el) => [el, ...el.kids.flatMap(all)];
const find = (root, sel) => all(root).filter((x) => hits(x, sel));

/* ── which selector matches ── */
const parsed = new Map();
const ast = (sel) => { let a = parsed.get(sel); if (!a) parsed.set(sel, (a = parse().astSync(sel))); return a; };
const hits = (el, sel) => ast(sel).nodes.some((s) => fits(el, s));
const nth = (el, text, fromEnd) => {
  const row = el.up?.kids ?? [el], at = fromEnd ? row.length - row.indexOf(el) : row.indexOf(el) + 1, t = text.replace(/\s/g, "");
  if (t === "odd" || t === "2n+1") return at % 2 === 1;
  if (t === "even" || t === "2n") return at % 2 === 0;
  const m = /^([+-]?\d*)n([+-]\d+)?$/.exec(t);
  if (!m) return at === Number(t);
  const a = m[1] === "" || m[1] === "+" ? 1 : m[1] === "-" ? -1 : Number(m[1]), b = Number(m[2] ?? 0);
  return a === 0 ? at === b : (at - b) / a >= 0 && (at - b) % a === 0;
};
function one(el, x) {
  if (x.type === "tag") return x.value.toLowerCase() === el.tag;
  if (x.type === "universal" || x.type === "comment") return true;
  if (x.type === "class") return el.cls.includes(x.value);
  if (x.type === "id") return el.id === x.value;
  if (x.type === "attribute") {
    const v = x.attribute === "class" ? el.cls.join(" ") : el.at[x.attribute], w = x.value ?? "";
    if (v === undefined) return false;
    return !x.operator || (x.operator === "=" ? v === w : x.operator === "~=" ? v.split(" ").includes(w) : x.operator === "*=" ? v.includes(w) : x.operator === "^=" ? v.startsWith(w) : x.operator === "$=" ? v.endsWith(w) : false);
  }
  const p = x.value, row = el.up?.kids ?? [el];
  if (p === ":is" || p === ":where") return x.nodes.some((s) => fits(el, s));
  if (p === ":not") return !x.nodes.some((s) => fits(el, s));
  if (p === ":has") return x.nodes.some((s) => { const kid = s.nodes[0]?.type === "combinator" && s.nodes[0].value.trim() === ">"; return (kid ? el.kids : all(el).slice(1)).some((k) => fits(k, kid ? parse.selector({ nodes: s.nodes.slice(1).map((y) => y.clone()) }) : s)); });
  if (p === ":first-child") return row[0] === el;
  if (p === ":last-child") return row[row.length - 1] === el;
  if (p === ":only-child") return row.length === 1;
  if (p === ":nth-child" || p === ":nth-last-child") return nth(el, String(x.nodes[0]), p === ":nth-last-child");
  return (el.at.state ?? "").split(" ").includes(p.slice(1)); // (:hover, :disabled, … only where the tree says so; no pseudo-elements)
}
function fits(el, sel) {
  const parts = [[]];
  for (const x of sel.nodes) if (x.type === "combinator") parts.push(x.value.trim() || " ", []); else parts[parts.length - 1].push(x);
  const go = (at, i) => {
    if (!at || !parts[i].every((x) => one(at, x))) return false;
    if (i === 0) return true;
    const by = parts[i - 1], row = at.up?.kids ?? [at], k = row.indexOf(at);
    if (by === ">") return go(at.up, i - 2);
    if (by === "+") return go(row[k - 1], i - 2);
    if (by === "~") return row.slice(0, k).some((b) => go(b, i - 2));
    for (let u = at.up; u; u = u.up) if (go(u, i - 2)) return true;
    return false;
  };
  return go(el, parts.length - 1);
}
/** How much a selector weighs, as one number: ids, then classes, then names. */
function weight(sel) {
  let w = 0;
  for (const x of sel.nodes) {
    if (x.type === "id") w += 1e6; else if (x.type === "class" || x.type === "attribute") w += 1e3; else if (x.type === "tag") w += 1;
    else if (x.type === "pseudo" && x.value !== ":where") w += [":is", ":not", ":has"].includes(x.value) ? Math.max(0, ...x.nodes.map(weight)) : x.value.startsWith("::") ? 1 : 1e3;
  }
  return w;
}

/* ── which screen a rule is for ── */
const wide = (w, more = {}) => ({ w, h: 844, touch: w < 1024, calm: false, ...more });
function shows(query, s) {
  return query.split(",").some((q) => q.split(/\band\b/).every((c) => {
    const t = c.trim().replace(/^\(|\)$/g, "").trim(), no = /^not\b/.test(c.trim()), m = /^(min|max)-(width|height):\s*([\d.]+)px$/.exec(t);
    if (m) { const v = m[2] === "width" ? s.w : s.h; return m[1] === "min" ? v >= Number(m[3]) : v <= Number(m[3]); }
    const yes = { "pointer: coarse": s.touch, "pointer: fine": !s.touch, "hover: none": s.touch, "hover: hover": !s.touch, "prefers-reduced-motion: reduce": s.calm, "prefers-reduced-motion: no-preference": !s.calm, "screen": true, "all": true }[t] ?? false;
    return no ? !yes : yes;
  }));
}
const RULES = [];
for (const f of SHEETS) postcss.parse(fs.readFileSync(path.join(WEB, "app/(inkpad)/ink", f), "utf8")).walkRules((r) => {
  const on = [], card = [];
  for (let p = r.parent; p && p.type !== "root"; p = p.parent) {
    if (p.type !== "atrule" || p.name === "keyframes") return;
    if (p.name === "media") on.push(p.params); else if (p.name === "container") card.push(p.params); else if (p.name !== "supports" || /-moz-/.test(p.params)) return;
  }
  const set = [];
  r.walkDecls((d) => { set.push([d.prop, d.value, !!d.important]); });
  for (const s of ast(r.selector).nodes) RULES.push({ sel: s, text: String(s).trim(), at: RULES.length, w: weight(s), on, card, set, f });
});
/** The value INK's sheets give `el` for `prop` on this screen, and the rule it comes from. (rules that go by the width of the card
 *  something stands in count where the screen says how wide that is: wide(390, { card: 338 })) */
function won(el, prop, screen) {
  let best = null;
  for (const r of RULES) {
    const d = r.set.filter((x) => x[0] === prop).pop();
    if (!d || !r.on.every((q) => shows(q, screen)) || (r.card.length && !(screen.card && r.card.every((q) => shows(q, { ...screen, w: screen.card })))) || (best && (d[2] !== best.d[2] ? !d[2] : r.w < best.r.w)) || !fits(el, r.sel)) continue;
    best = { r, d };
  }
  return best && { value: best.d[1], by: best.r.text };
}
const val = (el, prop, screen) => won(el, prop, screen)?.value;
/** A colour of INK's own (var(--ink-…)), as written where it is set. */
const VARS = Object.fromEntries(RULES.flatMap((r) => r.set.filter((d) => /^--ink-/.test(d[0]) && !r.on.length).map((d) => [d[0], d[1]])));
const paint = (v) => v.replace(/var\((--[\w-]+)\)/g, (_, k) => VARS[k] ?? "");
const light = (hex) => { const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((x) => (x <= 0.03928 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
const contrast = (a, b) => { const [x, y] = [light(a), light(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };

const PHONES = [280, 320, 360, 390, 430, 600, 639], TABLETS = [640, 700, 820, 899];

/* ── the pages ── */
const tools = (k) => page(n("div.lq-desk", ...Array.from({ length: k }, () => n("a.lq-card.lq-tile.lq-rise.f-lit.side", n("span.lq-solid"), n("span.lq-tile-foot")))));

test("Tools on a phone: each tool has a row of its own, with room for its name beside the picture", () => {
  for (const k of [1, 2, 3, 4]) for (const w of PHONES) for (const t of find(tools(k), ".lq-tile")) {
    assert.match(val(t, "grid-column", wide(w)), /^(span 6|1 \/ -1)$/, `${k} tools, ${w} px: ${won(t, "grid-column", wide(w)).by}`);
    assert.equal(val(t, "--w", wide(w)), w < 320 ? "84px" : "112px", `${k} tools, ${w} px: ${won(t, "--w", wide(w)).by}`);
  }
});
test("Tools on a small tablet: the picture is small enough for the name beside it", () => {
  for (const w of [640, 700, 767]) for (const k of [2, 3, 4]) for (const t of find(tools(k), ".lq-tile").slice(0, k & ~1)) assert.equal(val(t, "--w", wide(w)), "104px", `${k} tools, ${w} px: ${won(t, "--w", wide(w)).by}`);
  for (const w of [900, 1000]) for (const t of find(tools(3), ".lq-tile")) assert.equal(val(t, "--w", wide(w)), "96px", `three side by side, ${w} px`);
});
test("Tools on a wider screen: two or four fill their rows in halves, three stand side by side", () => {
  for (const w of [...TABLETS, 1024, 1440]) for (const k of [2, 4]) for (const t of find(tools(k), ".lq-tile")) assert.equal(val(t, "grid-column", wide(w)), "span 3", `${k} tools, ${w} px`);
  for (const t of find(tools(3), ".lq-tile")) assert.equal(val(t, "grid-column", wide(1440)), "span 2");
});

const trade = (side) => page(n("div#trade-panel.trade-panel.glass", n("div[aria-label=Trade side]", n(`i.ink-tb-bead.${side === "buy" ? "bg-acc" : "bg-danger"}[data-side=${side}]`),
  ...["buy", "sell"].map((s) => n(`button[aria-pressed=${s === side}]`, n(`span.relative.${s !== side ? "text-mut" : s === "buy" ? "text-ink" : "text-white"}`))))));

test("Buy or Sell: the word on the lit side can be read on its colour", () => {
  for (const side of ["buy", "sell"]) {
    const t = trade(side), word = find(t, "[aria-pressed=\"true\"] > span")[0], bead = find(t, ".ink-tb-bead")[0];
    const ink = val(word, "color", wide(390)) ?? "#ffffff"; // (no rule of INK's: the class says white)
    for (const on of paint(val(bead, "background", wide(390))).match(/#[0-9a-f]{6}/gi)) assert.ok(contrast(ink, on) >= 4.5, `${side}: ${ink} on ${on} is ${contrast(ink, on).toFixed(2)}:1`);
  }
});
test("Buy or Sell: the bead ends where its switch does, under a finger and under a mouse", () => {
  for (const s of [wide(390), wide(1440)]) {
    const t = trade("buy"), edge = val(find(t, "[aria-label]")[0], "padding", s), bead = val(find(t, ".ink-tb-bead")[0], "inset", s);
    assert.equal(bead.split(" ")[0], edge, `${s.w} px`);
  }
});

const gear = page(n("div#trade-panel.trade-panel", n("div[data-trade-summary]", n("div[data-slippage-gear]", n("button"), n("div.popover-panel.w-64[role=dialog]", n("div.mb-1\\.5"), n("div.flex.gap-1",
  ...[1, 0, 0, 0, 0].map((on) => n(`button.btn-ghost.btn-sm.flex-1[aria-pressed=${on === 1}]`)), n("div.relative.w-14", n("input.input"))))))));

test("Trade settings under a finger: every choice is as wide and as high as a thumb, and the picked one is white", () => {
  const row = find(gear, ".gap-1")[0], box = find(gear, ".popover-panel")[0], s = wide(320);
  const cols = Number(/repeat\((\d+)/.exec(val(row, "grid-template-columns", s) ?? "")?.[1] ?? 6), room = /min\((\d+)px, calc\(100vw - (\d+)px\)\)/.exec(val(box, "width", s) ?? "");
  const width = room ? Math.min(Number(room[1]), 320 - Number(room[2])) : 256, gap = parseFloat(val(row, "gap", s) ?? "4");
  const each = (width - 20 - gap * (cols - 1)) / cols; // (its padding: 10 px a side)
  assert.ok(each >= 44 && gap >= 6, `${each.toFixed(0)} px wide, ${gap} px apart`);
  for (const b of find(gear, ".btn-sm")) assert.equal(val(b, "min-height", s), "44px");
  assert.equal(val(find(gear, "[aria-pressed=\"true\"]")[0], "background", s), "var(--ink-milk)");
});

test("Trade settings on a phone on its side: one row, so that the window stays inside the low sheet", () => {
  const sheet = page(n("div#ink-trade.trade-panel[data-sheet=on]", n("div[data-slippage-gear]", n("button"), n("div.popover-panel.w-64", n("div.flex.gap-1")))));
  const cols = (s) => val(find(sheet, ".gap-1")[0], "grid-template-columns", s) ?? "no rows set";
  assert.match(cols({ w: 844, h: 390, touch: true, calm: false }), /^repeat\(6,/);
  assert.match(cols(wide(390)), /^repeat\(3,/);
});

const cell = (c, ...kids) => n(`span[data-c=${c}]`, ...kids), wells = (of, k, big) => n(`dl.ink-dk-figs${of ? `[data-of=${of}]` : ""}`, ...(big ? [n("div.ink-dk-fig[data-big]")] : []), ...Array.from({ length: k }, () => n("div.ink-dk-fig", n("dt"), n("dd"))));
const row = (tag, on, ...has) => n(`${tag}.ink-dk-row`, tag === "label" ? n(`input[type=checkbox][data-c=lead]${on}`) : cell("lead"), cell("who"), cell("has", ...has.map((c) => cell(c, n("small")))), cell("did", cell("buy"), cell("sell"), cell("entry")), cell("pl", n("b")), n("button.ink-dk-go[data-c=act]"));
const desk = page(n("div[data-ink-bundle-desk][data-open]", n("div[data-desk-open]", n("div.glass.space-y-3.p-4",
  n("div.ink-dk", wells("", 6, true)), n("div.ink-dk", n("label.ink-dk-sort", n("select.input")), n("div.ink-dk-head", cell("who"), cell("coin"), cell("tok")), n("div.ink-dk-rows[data-desk-wallets]", ...["", "[state=checked]"].map((on) => row("label", on, "coin", "tok")))),
  n("div.glass.space-y-3.p-4", n("button.rounded-md.border.px-2"), n("input.w-20[type=text]"))),
  n("div[data-ink-desk-data]", n("section.card.ink-dk", wells("market", 8)), n("section.card.ink-dk.ink-dk-part", n("div.ink-dk-row[data-desk-look-at]", cell("who"), cell("has", cell("tok", n("small")), cell("time", n("small")))), wells("holders", 12), n("ol.ink-dk-rows[data-desk-holders]", row("li", "", "tok", "time")))))));
/** How wide the inside of the Bundler's cards is on a phone: the page's own edge, and the card's. */
const inside = (w) => w - 24 - 28;

test("the Bundler's wallets: a small card each on a phone and beside the chart, one line where there is room; the picked one is violet everywhere", () => {
  const [one, picked] = find(desk, "label.ink-dk-row");
  for (const w of [320, 375, 390, 430]) { const s = wide(w, { card: inside(w) }); assert.equal(val(one, "display", s), "grid"); assert.equal(val(one, "grid-template", s), "\"lead who pl\" auto \"lead has act\" auto \"lead did did\" auto / auto minmax(0, 1fr) auto", `${w} px`); }
  assert.match(val(one, "grid-template", wide(820, { card: 760 })), /^"lead who has pl act" auto "lead who did pl act" auto/); assert.match(val(one, "grid-template", wide(1440, { card: 470 })), /^"lead who pl"/, "the column beside the chart is as wide as a phone");
  const line = wide(1200, { card: 1036 }); assert.match(val(one, "grid-template", line), /^"lead who one two buy sell entry pl act" auto/); assert.equal(val(find(one, "[data-c=\"has\"]")[0], "display", line), "contents"); assert.equal(val(find(one, "small")[0], "display", line), "none", "the names stand once, above");
  for (const s of [wide(390, { card: 338 }), wide(820, { card: 760 }), wide(1440, { card: 470 }), line]) assert.match(val(picked, "background", s), /^rgb\(174 134 255/, `${s.w} px: ${won(picked, "background", s).by}`);
  for (const s of [wide(390, { card: 338 }), wide(1440, { card: 470 })]) assert.equal(val(find(desk, ".ink-dk-head")[0], "display", s), "none"); assert.equal(val(find(desk, ".ink-dk-head")[0], "display", line), "grid");
});
test("both lists in one line: each figure stands under its own name, and no two in one place", () => {
  const s = wide(1200, { card: 1000 }), places = (r) => find(r, "[data-c]").filter((e) => !["has", "did"].includes(e.at["data-c"])).map((e) => [e.at["data-c"], val(e, "grid-area", s)]);
  for (const [r, one, two] of [[find(desk, "label.ink-dk-row")[0], "coin", "tok"], [find(desk, "li.ink-dk-row")[0], "tok", "time"]]) {
    const at = Object.fromEntries(places(r)); assert.deepEqual([at[one], at[two]], ["one", "two"]); assert.deepEqual([at.lead, at.who, at.buy, at.sell, at.entry, at.pl, at.act], ["lead", "who", "buy", "sell", "entry", "pl", "act"]); assert.equal(new Set(Object.values(at)).size, 9);
  }
  // the wallet whose trades are shown has no names above it: it keeps its own
  const alone = find(desk, "[data-desk-look-at]")[0]; assert.match(val(alone, "grid-template", s), /^"lead who has pl act"/); assert.equal(val(find(alone, "small")[0], "display", s), undefined);
});
test("the Bundler's figures: never more beside each other than fit, and no row of them with a hole", () => {
  const [totals, market, crowd] = find(desk, ".ink-dk-figs"), cols = (e, card, w = card + 52) => Number(/repeat\((\d+)/.exec(val(e, "grid-template-columns", wide(w, { card })))[1]);
  for (const [e, k, least] of [[totals, 6, 84], [market, 8, 112], [crowd, 12, 84]]) for (const card of [268, 323, 338, 378, 440, 470, 540, 620, 700, 860, 1000, 1040]) {
    const c = cols(e, card), each = (card - 6 * (c - 1)) / c; assert.equal(k % c, 0, `${k} in rows of ${c} at ${card} px`); assert.ok(each >= least, `${card} px: ${c} of ${each.toFixed(0)} px`);
  }
  assert.equal(val(find(totals, "[data-big]")[0], "grid-column", wide(390)), "1 / -1");
});
test("the Bundler on a wide screen: two columns with a token open, one on everything smaller, and what a thumb presses is large enough", () => {
  const [open, data, go, sort] = ["[data-desk-open]", "[data-ink-desk-data]", ".ink-dk-go", "select"].map((s) => find(desk, s)[0]);
  assert.match(val(open, "grid-template", wide(1440)), /\/ minmax\(432px, 5fr\) minmax\(0, 8fr\)$/); assert.equal(val(data, "grid-area", wide(1440)), "1 / 2 / -1"); for (const w of [320, 390, 820, 1279]) { assert.equal(val(open, "display", wide(w)), undefined, `${w} px`); assert.equal(val(data, "grid-area", wide(w)), undefined); }
  for (const b of [go, sort]) for (const w of [320, 390, 820]) assert.ok(parseFloat(val(b, "min-height", wide(w))) >= 44, `${w} px: ${val(b, "min-height", wide(w))} by ${won(b, "min-height", wide(w)).by}`); assert.equal(val(go, "min-height", wide(1440)), "32px");
});
test("the Bundler on a phone: the inner cards have the phone's edge, and its choices and fields are as high as a thumb", () => {
  const [, inner] = find(desk, ".glass");
  assert.equal(val(inner, "padding", wide(390)), "14px", won(inner, "padding", wide(390)).by);
  for (const w of [390, 820]) for (const t of [find(desk, "button.border")[0], find(desk, "input[type=\"text\"]")[0]]) assert.equal(val(t, "min-height", wide(w)), "44px", `${w} px: ${won(t, "min-height", wide(w)).by}`);
});

test("the outer screen of a folding phone: a token's price stands under its name, and page titles are small enough for their longest word", () => {
  const p = page(n("header.lq-card.lq-tk", n("div.lq-tk-in", n("div"), n("div"), n("div.text-right"))), n("header.lq-page.lq-card.f-lit", n("div.lq-page-in", n("div", n("h1.lq-h2")), n("span.lq-solid"))));
  const [head, title, picture] = [".lq-tk-in", "h1", ".lq-solid"].map((s) => find(p, s)[0]);
  assert.match(val(head, "grid-template-areas", wide(280)), /"coin name" "coin price"/);
  assert.equal(val(title, "font-size", wide(280)), "24px"); assert.equal(val(picture, "--w", wide(280)), "84px");
  assert.match(val(head, "grid-template-areas", wide(320)), /"coin name price"/); // (from 320 px up all stays)
  assert.match(val(title, "font-size", wide(320)), /^clamp\(27px/);
});

test("with the keyboard: the ring round plain words is round, and a button keeps its own shape", () => {
  const p = page(n("a[href=/ink][state=focus-visible]"), n("li.lq-act", n("button.lq-h3[state=focus-visible]")), n("a.lq-btn.lq-btn-glass[state=focus-visible]"));
  for (const x of [find(p, "a")[0], find(p, "button")[0]]) assert.equal(val(x, "border-radius", wide(1440)), "10px", "a square ring");
  assert.equal(val(find(p, ".lq-btn")[0], "border-radius", wide(1440)), "999px");
});

test("fields of several lines: no grey corner to pull, and they grow with what is written", () => {
  const form = page(n("label", n("textarea.input.mt-1.h-20.w-full")), n("section.card", n("textarea.input.mt-1[data-ink-airdrop-list]")), n("div[data-ink-bridge]", n("textarea#ib-list.input.ib-list")));
  for (const t of find(form, "textarea")) for (const s of [wide(390), wide(1440)]) {
    assert.equal(val(t, "resize", s), "none", won(t, "resize", s)?.by ?? "no rule: the browser's own corner");
    assert.equal(val(t, "field-sizing", s), "content");
    assert.ok(parseFloat(val(t, "min-height", s)) >= 80, `${s.w} px: ${val(t, "min-height", s)} high when empty`);
  }
});

/* ── the focus, and the lists that open over the page ── */
const load = (f) => import(pathToFileURL(path.join(WEB, f)).href);

test("Pay with: the list ends above the phone's bar, and the page moves up where there is no room for it", async () => {
  const { listRoom } = await load("lib/inkpad/motion/window.ts");
  assert.equal(typeof listRoom, "function");
  for (let under = 60; under < 760; under += 20) { // (the bar of a 390 x 844 phone begins at 770)
    const { tall, up } = listRoom(under, 770);
    assert.ok(under - up + 4 + tall <= 770, `row ends at ${under}: the list ends at ${under - up + 4 + tall}`);
    assert.ok(tall >= 264 && tall <= 352);
  }
  assert.deepEqual(listRoom(300, 900), { tall: 352, up: 0 });
});

test("a window over the page: Tab goes round inside it, past what a closed fold holds", async () => {
  const { holdWindow } = await load("lib/inkpad/motion/window.ts");
  const tree = page(n("a[href=/ink]"), n("div.win", n("button.x"), n("button.rabby"), n("details", n("summary"), n("div", n("a.more[href=https://one]"), n("a.more[href=https://two]")))));
  const win = find(tree, ".win")[0], keys = [];
  let at = find(tree, "a")[0];
  // as much of a page as the helper asks for
  for (const x of all(tree)) Object.assign(x, {
    focus() { at = x; }, offsetParent: x.up, isConnected: true, contains: (y) => all(x).includes(y),
    querySelector: (s) => find(x, s).find((y) => y !== x) ?? null, querySelectorAll: (s) => find(x, s.replace(/:not\(:disabled\)/g, "")).filter((y) => y !== x),
    closest: (s) => { for (let u = x; u; u = u.up) if (hits(u, s)) return u; return null; },
  });
  const was = [globalThis.document, globalThis.window];
  globalThis.window = {};
  globalThis.document = { get activeElement() { return at; }, body: { style: { overflow: "" } }, addEventListener: (_, f) => keys.push(f), removeEventListener() {} };
  try {
    const free = holdWindow(win, () => {}), tab = (shiftKey) => { let kept = false; keys[0]({ key: "Tab", shiftKey, preventDefault() { kept = true; } }); return kept; };
    find(tree, "summary")[0].focus();
    assert.ok(tab(false), "Tab on the last thing in sight stays in the window");
    assert.ok(at.cls.includes("x"), "and goes to the first");
    assert.ok(tab(true)); assert.equal(at.tag, "summary", "and back again");
    find(tree, "details")[0].at.open = ""; // opened, its links are stops like the rest
    assert.ok(!tab(false), "from the open fold Tab goes on into it");
    find(tree, ".more")[1].focus();
    assert.ok(tab(false)); assert.ok(at.cls.includes("x"));
    free();
    assert.equal(at.tag, "a", "closed, the focus is back where it was");
  } finally { [globalThis.document, globalThis.window] = was; }
});
