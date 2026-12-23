// How INK draws its price chart: round candles, round volume bars, a drop of ink for every trade, and round tags on the
// axes in place of the library's square ones. Only the drawing is here; what is drawn comes from components/PriceChart.tsx
// (which is loaded on its own, after the page: nothing else may import this file).
import {
  customSeriesDefaultOptions,
  type AutoscaleInfo, type CustomData, type CustomSeriesOptions, type CustomSeriesPricePlotValues, type CustomSeriesWhitespaceData,
  type ICustomSeriesPaneRenderer, type ICustomSeriesPaneView, type ISeriesPrimitive, type ISeriesPrimitivePaneRenderer, type ISeriesPrimitivePaneView,
  type PaneRendererCustomData, type PriceToCoordinateConverter, type PrimitiveHoveredItem, type SeriesAttachedParameter, type SeriesPrimitivePaneViewZOrder, type Time,
} from "lightweight-charts";
import { inkBarWidth, inkClock, inkDropSize, inkPlace } from "./chartShapes";

type Canvas = Parameters<ISeriesPrimitivePaneRenderer["draw"]>[0];

export const INK_CHART = {
  up: "#62e09e", down: "#ff9090", quiet: "rgba(198,176,255,0.42)",
  volUp: "rgba(170,132,255,0.62)", volDown: "rgba(170,132,255,0.30)",
  text: "#c9b8fb", grid: "rgba(196,170,255,0.10)", cross: "rgba(220,206,255,0.5)", line: "#c8b2ff", nowLine: "rgba(255,255,255,0.42)",
  milk: "#ffffff", letter: "#4a14c8", tag: "#7132f5",
} as const;

/** The site's own letters on the canvas (they are loaded with the page, so the chart never waits for them). InkpadTheme wrote
 *  their name on the page itself; read there, nothing has to be worked out for it. */
export const inkChartFont = (el: Element | null): string =>
  (typeof document !== "undefined" ? document.body?.style.getPropertyValue("--font-sans").trim() : "") || (el && typeof getComputedStyle === "function" ? getComputedStyle(el).fontFamily : "") || "system-ui, sans-serif";

export interface InkBar extends CustomData<Time> { open: number; high: number; low: number; close: number }
export interface InkVol extends CustomData<Time> { value: number }

class Candles implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, InkBar> | null = null;
  draw(target: Canvas, yOf: PriceToCoordinateConverter): void {
    target.useBitmapCoordinateSpace(({ context: c, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
      const d = this.data, seen = d?.visibleRange;
      if (!d || !seen) return;
      const wick = Math.max(1, Math.round(1.3 * hr));
      let w = Math.max(1, Math.round(inkBarWidth(d.barSpacing) * hr));
      if ((w - wick) % 2) w += w > wick ? -1 : 1; // (the wick stands in the middle of the body)
      const paths = { up: new Path2D(), down: new Path2D(), quiet: new Path2D() };
      for (let i = Math.max(0, seen.from); i < Math.min(d.bars.length, seen.to); i++) {
        const b = d.bars[i], o = b.originalData;
        const yo = yOf(o.open), yc = yOf(o.close), yh = yOf(o.high), yl = yOf(o.low);
        if (yo === null || yc === null || yh === null || yl === null) continue;
        // a bucket nobody traded in is a quiet dash: the candles that moved the price stand out
        const still = o.high === o.low;
        const p = still ? paths.quiet : o.close >= o.open ? paths.up : paths.down;
        const x = Math.round(b.x * hr), top = Math.round(Math.min(yo, yc) * vr), tall = Math.max(Math.round((still ? 1.5 : 2.5) * vr), Math.round(Math.abs(yo - yc) * vr));
        if (!still) p.roundRect(x - (wick >> 1), Math.round(yh * vr), wick, Math.max(1, Math.round((yl - yh) * vr)), wick / 2);
        p.roundRect(x - (w >> 1), top, w, tall, Math.min(w / 2, tall / 2, 5 * hr));
      }
      c.fillStyle = INK_CHART.quiet; c.fill(paths.quiet);
      c.fillStyle = INK_CHART.up; c.fill(paths.up);
      c.fillStyle = INK_CHART.down; c.fill(paths.down);
    });
  }
}

class Volume implements ICustomSeriesPaneRenderer {
  data: PaneRendererCustomData<Time, InkVol> | null = null;
  draw(target: Canvas, yOf: PriceToCoordinateConverter): void {
    target.useBitmapCoordinateSpace(({ context: c, horizontalPixelRatio: hr, verticalPixelRatio: vr }) => {
      const d = this.data, seen = d?.visibleRange, y0 = yOf(0);
      if (!d || !seen || y0 === null) return;
      const w = Math.max(1, Math.round(inkBarWidth(d.barSpacing) * hr)), low = Math.round(y0 * vr), r = Math.min(w / 2, 4 * hr);
      const by = new Map<string, Path2D>();
      for (let i = Math.max(0, seen.from); i < Math.min(d.bars.length, seen.to); i++) {
        const b = d.bars[i], v = b.originalData.value, y = v > 0 ? yOf(v) : null;
        if (y === null) continue;
        const tall = Math.max(Math.round(2 * vr), low - Math.round(y * vr)), color = b.originalData.color ?? INK_CHART.volUp;
        let p = by.get(color);
        if (!p) by.set(color, (p = new Path2D()));
        p.roundRect(Math.round(b.x * hr) - (w >> 1), low - tall, w, tall, [Math.min(r, tall), Math.min(r, tall), 0, 0]);
      }
      for (const [color, p] of by) { c.fillStyle = color; c.fill(p); }
    });
  }
}

class View<D extends CustomData<Time>> implements ICustomSeriesPaneView<Time, D, CustomSeriesOptions> {
  constructor(private r: ICustomSeriesPaneRenderer & { data: PaneRendererCustomData<Time, D> | null }, private values: (d: D) => CustomSeriesPricePlotValues, private empty: (d: D) => boolean) {}
  renderer() { return this.r; }
  update(data: PaneRendererCustomData<Time, D>) { this.r.data = data; }
  priceValueBuilder(d: D) { return this.values(d); }
  isWhitespace(d: D | CustomSeriesWhitespaceData<Time>): d is CustomSeriesWhitespaceData<Time> { return this.empty(d as D); }
  defaultOptions(): CustomSeriesOptions { return { ...customSeriesDefaultOptions }; }
}
export const inkCandles = () => new View<InkBar>(new Candles(), (d) => [d.high, d.low, d.close], (d) => d.close === undefined);
export const inkVolume = () => new View<InkVol>(new Volume(), (d) => [0, d.value], (d) => d.value === undefined);

/** One drop on the chart: the buys (under the bar) or the sells (over it) of one candle. */
export interface InkMark { id: string; time: Time; buy: boolean; color: string; size: number; high: number; low: number; text?: string }

const view = (z: SeriesPrimitivePaneViewZOrder, draw: (t: Canvas) => void): readonly ISeriesPrimitivePaneView[] => {
  const renderer: ISeriesPrimitivePaneRenderer = { draw };
  return [{ zOrder: () => z, renderer: () => renderer }];
};
const pill = (c: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number, fill: string) => { c.beginPath(); c.roundRect(x, y, w, h, Math.min(r, h / 2, w / 2)); c.fillStyle = fill; c.fill(); };

/** Everything on the chart that is not a bar: the trades' drops, the price now, and the tags under the pointer. */
export class InkOverlay implements ISeriesPrimitive<Time> {
  /** The newest price, and what is left of its candle ("04:12"; empty where there is no clock). */
  now: { price: number; left: string } | null = null;
  /** Where the pointer is: the price its line stands on, and the moment under it. */
  cross: { price: number; time: number } | null = null;
  private marks: readonly InkMark[] = [];
  private spots: { id: string; x: number; y: number; r: number }[] = [];
  private at: SeriesAttachedParameter<Time> | null = null;
  constructor(private o: { font: string; price: (p: number) => string; seconds: () => boolean }) {}
  attached(p: SeriesAttachedParameter<Time>) { this.at = p; }
  detached() { this.at = null; }
  redraw() { this.at?.requestUpdate(); }
  setMarks(m: readonly InkMark[]) { this.marks = m; this.redraw(); }

  // (the library keeps these lists by identity: they are made once)
  private pane = view("normal", (t) => this.drops(t));
  private prices = view("top", (t) => this.priceTags(t));
  private times = view("top", (t) => this.timeTag(t));
  paneViews() { return this.pane; }
  priceAxisPaneViews() { return this.prices; }
  timeAxisPaneViews() { return this.times; }
  /** Room over and under the bars for their drops. */
  autoscaleInfo(): AutoscaleInfo | null {
    return this.marks.length ? ({ priceRange: null, margins: { above: 26, below: 26 } } as unknown as AutoscaleInfo) : null;
  }
  hitTest(x: number, y: number): PrimitiveHoveredItem | null {
    let best: PrimitiveHoveredItem | null = null, near = Infinity;
    for (const s of this.spots) { const d = Math.hypot(s.x - x, s.y - y); if (d <= s.r + 5 && d < near) { near = d; best = { externalId: s.id, zOrder: "normal" }; } }
    return best;
  }

  private drops(target: Canvas) {
    const at = this.at;
    this.spots = [];
    if (!at || !this.marks.length) return;
    const scale = at.chart.timeScale(), spacing = scale.options().barSpacing;
    target.useMediaCoordinateSpace(({ context: c, mediaSize: { width, height } }) => {
      c.save();
      c.textAlign = "center"; c.textBaseline = "middle"; c.font = `700 10px ${this.o.font}`;
      const said = { up: Infinity, down: Infinity }; // (where the last words on each side begin: the newest are written first)
      for (let i = this.marks.length - 1; i >= 0; i--) {
        const m = this.marks[i], x = scale.timeToCoordinate(m.time);
        if (x === null || x < -20 || x > width + 20) continue;
        const edge = at.series.priceToCoordinate(m.buy ? m.low : m.high);
        if (edge === null) continue;
        const r = inkDropSize(m.size, spacing), s = m.buy ? 1 : -1; // (a buy's drop hangs under the bar, its tip up; a sell's stands over it)
        const tip = edge + s * (r < 3 ? 3 : 5), y = tip + s * r * 1.75;
        if (y < -r || y > height + r) continue;
        c.beginPath();
        c.moveTo(x, tip);
        c.bezierCurveTo(x + r * 0.3, tip + s * r * 0.75, x + r, y - s * r * 0.62, x + r, y);
        c.arc(x, y, r, 0, Math.PI, s < 0);
        c.bezierCurveTo(x - r, y - s * r * 0.62, x - r * 0.3, tip + s * r * 0.75, x, tip);
        c.fillStyle = m.color; c.fill();
        if (r >= 4) { c.beginPath(); c.arc(x - r * 0.32, y - r * 0.2, r * 0.24, 0, Math.PI * 2); c.fillStyle = "rgba(255,255,255,0.75)"; c.fill(); }
        this.spots.push({ id: m.id, x, y, r });
        const side = m.buy ? "down" : "up", w = m.text ? c.measureText(m.text).width + 14 : 0;
        if (m.text && x + w / 2 + 3 < said[side]) {
          said[side] = x - w / 2;
          const ty = y + s * (r + 11);
          pill(c, x - w / 2, ty - 8, w, 16, 8, "rgba(20,7,52,0.86)");
          c.fillStyle = m.color; c.fillText(m.text, x, ty + 0.5);
        }
      }
      c.restore();
    });
  }

  private priceTags(target: Canvas) {
    const at = this.at;
    if (!at) return;
    target.useMediaCoordinateSpace(({ context: c, mediaSize: { width, height } }) => {
      c.save();
      c.textAlign = "center"; c.textBaseline = "middle";
      const w = width - 4, mid = 2 + w / 2;
      const y = this.now ? at.series.priceToCoordinate(this.now.price) : null;
      if (this.now && y !== null && y > -8 && y < height + 8) {
        const two = !!this.now.left, h = two ? 34 : 22, top = inkPlace(y, h, height);
        pill(c, 2, top, w, h, 12, INK_CHART.milk);
        c.fillStyle = INK_CHART.letter; c.font = `750 11.5px ${this.o.font}`; c.fillText(this.o.price(this.now.price), mid, two ? top + 12 : top + h / 2 + 0.5, w - 6);
        if (two) { c.globalAlpha = 0.72; c.font = `600 10px ${this.o.font}`; c.fillText(this.now.left, mid, top + 24.5, w - 6); c.globalAlpha = 1; }
      }
      const cy = this.cross ? at.series.priceToCoordinate(this.cross.price) : null;
      if (this.cross && cy !== null) {
        const top = inkPlace(cy, 22, height);
        pill(c, 2, top, w, 22, 11, INK_CHART.tag);
        c.fillStyle = "#fff"; c.font = `650 11.5px ${this.o.font}`; c.fillText(this.o.price(this.cross.price), mid, top + 11.5, w - 6);
      }
      c.restore();
    });
  }

  private timeTag(target: Canvas) {
    const at = this.at, cross = this.cross;
    const x = at && cross ? at.chart.timeScale().timeToCoordinate(cross.time as Time) : null;
    if (!cross || x === null) return;
    target.useMediaCoordinateSpace(({ context: c, mediaSize: { width, height } }) => {
      c.save();
      c.font = `650 11px ${this.o.font}`; c.textAlign = "center"; c.textBaseline = "middle";
      const text = inkClock(cross.time, this.o.seconds()), w = c.measureText(text).width + 22, h = Math.min(22, height - 4), left = inkPlace(x, w, width);
      pill(c, left, 2, w, h, h / 2, INK_CHART.tag);
      c.fillStyle = "#fff"; c.fillText(text, left + w / 2, 2 + h / 2 + 0.5);
      c.restore();
    });
  }
}
