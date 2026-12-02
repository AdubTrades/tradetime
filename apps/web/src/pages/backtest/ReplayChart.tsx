import { ArrowRightFromLine, Magnet, Minus, MousePointer2, RectangleHorizontal, Settings2, TrendingDown, TrendingUp, type LucideIcon } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { DateTime } from 'luxon';
import {
  CandlestickSeries,
  ColorType,
  createChart,
  createSeriesMarkers,
  CrosshairMode,
  HistogramSeries,
  LineStyle,
  TickMarkType,
  type IChartApi,
  type IPriceLine,
  type ISeriesApi,
  type ISeriesMarkersPluginApi,
  type Time,
  type UTCTimestamp,
} from 'lightweight-charts';
import {
  currentZone,
  isIntraday,
  type Bar,
  type BacktestInstrument,
  type ChartStyle,
  type HorizontalLine,
  type LineTools,
  type RiskRewardDrawing,
  type Shape,
  type SimSpec,
  type Timeframe,
} from '@tc/domain';
import { cn } from '../../components/ui';
import { ChartSettings, chartLook } from './ChartSettings';
import { LineLayer, type DrawTool } from './LineLayer';
import { ShapeLayer } from './ShapeLayer';

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();

function palette() {
  return {
    bg: css('--bg-card'),
    text: css('--text-muted'),
    grid: css('--border-subtle'),
    border: css('--border'),
    up: css('--positive'),
    down: css('--negative'),
    crosshair: css('--text-faint'),
  };
}

const decimals = (tick: number) => Math.max(0, (String(tick).split('.')[1] ?? '').length);

const MAGNET_KEY = 'tc-backtest-magnet';

/** Trend line icon: a line between two points. */
const TrendIcon = (({ size = 16, strokeWidth = 1.75 }: { size?: number; strokeWidth?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" aria-hidden>
    <path d="M7 17 17 7" />
    <circle cx="5" cy="19" r="2" />
    <circle cx="19" cy="5" r="2" />
  </svg>
)) as unknown as LucideIcon;

/** Fib retracement icon (lucide has none): three levels and the diagonal between the two points. */
const FibIcon = (({ size = 16, strokeWidth = 1.75 }: { size?: number; strokeWidth?: number }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={strokeWidth} strokeLinecap="round" aria-hidden>
    <path d="M3 5h18M3 12h18M3 19h18" />
    <path d="M5 19 19 5" strokeDasharray="2 3" />
  </svg>
)) as unknown as LucideIcon;

/** A trading level on the chart: a position's entry, stop or target, or a working order. */
export interface ChartPriceLine {
  price: number;
  kind: 'entry' | 'stop' | 'target' | 'order';
  title: string;
  /** A working order's bracket: shown lighter. */
  faint?: boolean;
  /** Set when the line can be dragged to a new price. */
  drag?: LevelRef;
}
/** What a draggable level belongs to. */
export interface LevelRef {
  what: 'stop' | 'target' | 'order';
  owner: 'position' | 'order';
  id: string;
}
/** A fill, on the bar it happened in. */
export interface ChartMarker {
  time: number;
  side: 'buy' | 'sell';
  text: string;
}

/** A TradingView-style candle chart with volume and drawing tools, redrawn as the replay moves. Times show in the user's zone. */
export function ReplayChart({
  bars,
  tf,
  inst,
  lines,
  onLinesChange,
  tools,
  onToolsChange,
  shapes,
  onShapesChange,
  specs,
  onPlaceOrder,
  balance,
  snapshotRef,
  snapshotCaption = '',
  zone = currentZone(),
  priceLines = [],
  markers = [],
  onLevelMove,
  describeLevel,
}: {
  bars: Bar[] | null;
  tf: Timeframe;
  inst: BacktestInstrument;
  lines: HorizontalLine[];
  onLinesChange: (lines: HorizontalLine[]) => void;
  tools: LineTools;
  onToolsChange: (tools: LineTools) => void;
  shapes: Shape[];
  onShapesChange: (shapes: Shape[]) => void;
  specs: Record<string, SimSpec>;
  /** Turn a long/short tool into a working order. */
  onPlaceOrder?: (rr: RiskRewardDrawing) => void;
  /** Practice account balance, for long/short tools sized as a % of it. */
  balance: number;
  /** Filled with a function that captures the chart (with a caption band) as a JPEG. */
  snapshotRef?: React.MutableRefObject<(() => Promise<Blob | null>) | null>;
  /** The caption's first part, e.g. "NQ practice · Mon 27 Oct 2026 14:30". */
  snapshotCaption?: string;
  /** Time zone for the time axis and crosshair (the user's own, or e.g. New York). */
  zone?: string;
  priceLines?: ChartPriceLine[];
  markers?: ChartMarker[];
  /** A level was dragged to a new price. */
  onLevelMove?: (ref: LevelRef, price: number) => void;
  /** The label while dragging, e.g. "SL −$300.00". */
  describeLevel?: (ref: LevelRef, price: number) => string;
}) {
  const [ready, setReady] = useState<{ chart: IChartApi; series: ISeriesApi<'Candlestick'>; host: HTMLDivElement } | null>(null);
  const [tool, setTool] = useState<DrawTool>('cursor');
  const [selected, setSelected] = useState<string | null>(null);
  const [magnet, setMagnet] = useState(() => {
    try {
      return localStorage.getItem(MAGNET_KEY) === '1';
    } catch {
      return false;
    }
  });
  // Bumped when the app switches light/dark, so the theme's colours are read again.
  const [theme, setTheme] = useState(0);
  // Chart settings: while the window is open, the chart shows the draft.
  const [styleDraft, setStyleDraft] = useState<{ style: ChartStyle | null } | null>(null);
  const chartStyle = styleDraft ? styleDraft.style : (tools.chartStyle ?? null);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const look = useMemo(() => chartLook(palette(), chartStyle), [chartStyle, theme]);
  const background = look.bg;
  const levelLines = useRef<IPriceLine[]>([]);
  const fillMarkers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const el = useRef<HTMLDivElement>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const levels = useRef({ priceLines, onLevelMove, describeLevel, tool });
  levels.current = { priceLines, onLevelMove, describeLevel, tool };
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const volume = useRef<ISeriesApi<'Histogram'> | null>(null);
  const shown = useRef<{ key: string; look: unknown; first: number; count: number } | null>(null);
  const [legend, setLegend] = useState<Bar | null>(null);
  const intraday = isIntraday(tf);
  const intradayRef = useRef(intraday);
  intradayRef.current = intraday;
  const zoneRef = useRef(zone);
  zoneRef.current = zone;

  useEffect(() => {
    const c = palette();
    // Intraday bars are real moments (shown in the chart's time zone); daily and up are labelled by their UTC date.
    const fmt = (t: Time, f: string) =>
      DateTime.fromSeconds(t as number, {
        zone: intradayRef.current ? zoneRef.current : 'utc',
      }).toFormat(f);
    const api = createChart(el.current!, {
      autoSize: true,
      layout: {
        background: { color: c.bg },
        textColor: c.text,
        fontFamily: 'Geist, system-ui, sans-serif',
        fontSize: 11,
        attributionLogo: false,
      },
      grid: { vertLines: { color: c.grid }, horzLines: { color: c.grid } },
      crosshair: {
        mode: CrosshairMode.Normal,
        vertLine: { color: c.crosshair, labelBackgroundColor: c.text },
        horzLine: { color: c.crosshair, labelBackgroundColor: c.text },
      },
      rightPriceScale: { borderColor: c.border },
      timeScale: {
        borderColor: c.border,
        timeVisible: true,
        secondsVisible: false,
        rightOffset: 12,
        tickMarkFormatter: (t: Time, type: TickMarkType) =>
          type === TickMarkType.Year
            ? fmt(t, 'yyyy')
            : type === TickMarkType.Month
              ? fmt(t, 'LLL')
              : type === TickMarkType.DayOfMonth
                ? fmt(t, 'd')
                : type === TickMarkType.TimeWithSeconds
                  ? fmt(t, 'HH:mm:ss')
                  : fmt(t, 'HH:mm'),
      },
      localization: {
        timeFormatter: (t: Time) => fmt(t, intradayRef.current ? 'ccc d LLL yy  HH:mm:ss' : 'ccc d LLL yy'),
      },
    });
    candles.current = api.addSeries(CandlestickSeries, {
      upColor: c.up,
      downColor: c.down,
      wickUpColor: c.up,
      wickDownColor: c.down,
      borderVisible: false,
    });
    candles.current.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: 0.22 } });
    volume.current = api.addSeries(HistogramSeries, {
      priceScaleId: 'vol',
      priceFormat: { type: 'volume' },
      lastValueVisible: false,
      priceLineVisible: false,
    });
    api.priceScale('vol').applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
    api.subscribeCrosshairMove((param) => {
      const d = param.seriesData.get(candles.current!) as
        | {
            time: number;
            open: number;
            high: number;
            low: number;
            close: number;
          }
        | undefined;
      setLegend(d ? { t: d.time, o: d.open, h: d.high, l: d.low, c: d.close, v: 0 } : null);
    });
    chart.current = api;
    fillMarkers.current = createSeriesMarkers(candles.current, []);
    setReady({ chart: api, series: candles.current, host: el.current! });

    // Follow light/dark changes.
    const observer = new MutationObserver(() => {
      const p = palette();
      api.applyOptions({
        layout: { background: { color: p.bg }, textColor: p.text },
        grid: { vertLines: { color: p.grid }, horzLines: { color: p.grid } },
        rightPriceScale: { borderColor: p.border },
        timeScale: { borderColor: p.border },
      });
      setTheme((t) => t + 1);
    });
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['class'],
    });
    return () => {
      observer.disconnect();
      setReady(null);
      levelLines.current = [];
      fillMarkers.current = null;
      api.remove();
      chart.current = null;
    };
  }, []);

  // The chart's look: the theme's colours with the user's chart settings on top.
  useEffect(() => {
    if (!ready) return;
    ready.chart.applyOptions({
      layout: {
        textColor: look.text?.muted ?? palette().text,
        background: look.gradientTo ? { type: ColorType.VerticalGradient, topColor: look.bg, bottomColor: look.gradientTo } : { type: ColorType.Solid, color: look.bg },
      },
      grid: { vertLines: { visible: look.vertGrid, color: look.text?.grid ?? palette().grid }, horzLines: { visible: look.horzGrid, color: look.text?.grid ?? palette().grid } },
    });
    ready.series.applyOptions({
      upColor: look.upBody,
      downColor: look.downBody,
      borderVisible: look.borders,
      borderUpColor: look.upBorder,
      borderDownColor: look.downBorder,
      wickVisible: look.wicks,
      wickUpColor: look.upWick,
      wickDownColor: look.downWick,
    });
  }, [ready, look]);

  // A new time zone: nudge the chart to redraw its time labels (the formatters read the zone when they run).
  useEffect(() => {
    chart.current?.timeScale().applyOptions({ visible: true });
    chart.current?.applyOptions({ crosshair: {} });
  }, [zone]);

  useEffect(() => {
    candles.current?.applyOptions({
      priceFormat: {
        type: 'price',
        precision: decimals(inst.tickSize),
        minMove: inst.tickSize,
      },
    });
    chart.current?.applyOptions({
      timeScale: { secondsVisible: tf === '30s' },
    });
  }, [inst, tf]);

  useEffect(() => {
    if (!bars || !candles.current || !volume.current) return;
    const candle = (b: Bar) => ({
      time: b.t as UTCTimestamp,
      open: b.o,
      high: b.h,
      low: b.l,
      close: b.c,
    });
    const vol = (b: Bar) => ({
      time: b.t as UTCTimestamp,
      value: b.v,
      color: `${(b.c >= b.o ? look.upBody : look.downBody).slice(0, 7)}55`,
    });
    const key = `${inst.id}/${tf}`;
    const prev = shown.current;
    const last = bars.at(-1);
    // Each replay step only changes the last bar or adds one, so update in place instead of redrawing everything.
    if (prev && prev.key === key && prev.look === look && last && bars[0]?.t === prev.first && bars.length - prev.count <= 1 && bars.length >= prev.count) {
      for (const b of bars.slice(Math.max(0, prev.count - 1))) {
        candles.current.update(candle(b));
        volume.current.update(vol(b));
      }
    } else {
      candles.current.setData(bars.map(candle));
      volume.current.setData(bars.map(vol));
      if (!prev || prev.key !== key) chart.current?.timeScale().scrollToRealTime();
    }
    shown.current = { key, look, first: bars[0]?.t ?? 0, count: bars.length };
  }, [bars, inst, tf, look]);

  // Trading levels: redrawn whenever they change (there are only a handful).
  useEffect(() => {
    const series = candles.current;
    if (!series) return;
    for (const l of levelLines.current) series.removePriceLine(l);
    const p = palette();
    const colour = { entry: css('--text-secondary'), stop: p.down, target: p.up, order: '#2962ff' };
    levelLines.current = priceLines.map((l) =>
      series.createPriceLine({
        price: l.price,
        color: l.faint ? `${colour[l.kind]}88` : colour[l.kind],
        lineWidth: 1,
        lineStyle: l.kind === 'entry' ? LineStyle.Solid : LineStyle.Dashed,
        axisLabelVisible: true,
        title: l.title,
      }),
    );
  }, [priceLines, theme]);

  useEffect(() => {
    const p = palette();
    fillMarkers.current?.setMarkers(
      markers.map((m) => ({
        time: m.time as UTCTimestamp,
        position: m.side === 'buy' ? 'belowBar' : 'aboveBar',
        shape: m.side === 'buy' ? 'arrowUp' : 'arrowDown',
        color: m.side === 'buy' ? p.up : p.down,
        text: m.text,
      })),
    );
  }, [markers, theme]);

  // Drag stops, targets and working orders. Listening on the wrapper (capture) runs before the drawing layer and the
  // chart, so grabbing a level never moves a drawn line or pans the chart.
  useEffect(() => {
    const box = wrap.current;
    if (!ready || !box) return;
    const { chart: api, series, host } = ready;
    const tick = inst.tickSize;
    const dp = Math.max(0, (String(tick).split('.')[1] ?? '').length);
    const local = (e: MouseEvent) => {
      const r = host.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const levelAt = (x: number, y: number) => {
      if (levels.current.tool !== 'cursor' || x < 0 || x > host.clientWidth) return -1;
      let best = -1;
      let bestD = 6;
      levels.current.priceLines.forEach((l, i) => {
        if (!l.drag) return;
        const ly = series.priceToCoordinate(l.price);
        if (ly !== null && Math.abs(ly - y) < bestD) {
          best = i;
          bestD = Math.abs(ly - y);
        }
      });
      return best;
    };
    let swallow = false;
    const onDown = (e: PointerEvent) => {
      if (e.button !== 0) return;
      const { x, y } = local(e);
      const i = levelAt(x, y);
      if (i < 0) return;
      const level = levels.current.priceLines[i]!;
      const line = levelLines.current[i];
      if (!line || !level.drag) return;
      e.preventDefault();
      e.stopPropagation();
      swallow = true;
      api.applyOptions({ handleScroll: false, handleScale: false });
      let price = level.price;
      const move = (ev: PointerEvent) => {
        const raw = series.coordinateToPrice(local(ev).y);
        if (raw === null) return;
        price = Number((Math.round(raw / tick) * tick).toFixed(dp));
        line.applyOptions({ price, title: levels.current.describeLevel?.(level.drag!, price) ?? level.title });
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        api.applyOptions({ handleScroll: true, handleScale: true });
        if (price !== level.price) levels.current.onLevelMove?.(level.drag!, price);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    };
    const onMouseDown = (e: MouseEvent) => {
      if (swallow) {
        e.stopPropagation();
        swallow = false;
      }
    };
    const onHover = (e: PointerEvent) => {
      if (e.buttons) return;
      const { x, y } = local(e);
      if (levelAt(x, y) >= 0) box.dataset.level = '1';
      else delete box.dataset.level;
    };
    box.addEventListener('pointerdown', onDown, true);
    box.addEventListener('mousedown', onMouseDown, true);
    box.addEventListener('pointermove', onHover, true);
    return () => {
      box.removeEventListener('pointerdown', onDown, true);
      box.removeEventListener('mousedown', onMouseDown, true);
      box.removeEventListener('pointermove', onHover, true);
    };
  }, [ready, inst]);

  const show = legend ?? bars?.at(-1) ?? null;
  const dp = decimals(inst.tickSize);

  // Snapshot: the chart as drawn (candles, volume, axes, drawings, trade lines) under a caption band with the session,
  // replay time, symbol, timeframe and the latest bar's prices.
  const captionRef = useRef('');
  const lastBar = bars?.at(-1);
  captionRef.current = [snapshotCaption, `${inst.id} · ${tf}`, lastBar ? `O ${lastBar.o.toFixed(dp)}  H ${lastBar.h.toFixed(dp)}  L ${lastBar.l.toFixed(dp)}  C ${lastBar.c.toFixed(dp)}` : '']
    .filter(Boolean)
    .join('   ·   ');
  useEffect(() => {
    if (!snapshotRef) return;
    snapshotRef.current = async () => {
      const api = chart.current;
      if (!api) return null;
      // Include the top layer, where the drawings are (lines, rays, trend lines…); the crosshair stays out.
      const shot = api.takeScreenshot(true, false);
      // At most 1600px wide: sharp enough to read, and about half the storage of a full Retina capture.
      const scale = Math.min(1, 1600 / shot.width);
      const w = Math.round(shot.width * scale);
      const h = Math.round(shot.height * scale);
      const ratio = w / Math.max(1, el.current?.clientWidth ?? w);
      const band = Math.round(30 * ratio);
      const out = document.createElement('canvas');
      out.width = w;
      out.height = h + band;
      const ctx = out.getContext('2d')!;
      const p = palette();
      ctx.fillStyle = p.bg;
      ctx.fillRect(0, 0, out.width, out.height);
      ctx.fillStyle = css('--text');
      ctx.font = `500 ${Math.round(12 * ratio)}px Geist, system-ui, sans-serif`;
      ctx.textBaseline = 'middle';
      ctx.fillText(captionRef.current, Math.round(10 * ratio), band / 2);
      ctx.strokeStyle = p.border;
      ctx.beginPath();
      ctx.moveTo(0, band - 0.5);
      ctx.lineTo(out.width, band - 0.5);
      ctx.stroke();
      ctx.drawImage(shot, 0, band, w, h);
      return new Promise<Blob | null>((resolve) => out.toBlob(resolve, 'image/jpeg', 0.88));
    };
    return () => {
      snapshotRef.current = null;
    };
  }, [snapshotRef]);
  const up = show ? show.c >= show.o : true;
  const Muted = ({ children }: { children: React.ReactNode }) => (
    <span className="text-muted" style={look.text ? { color: look.text.muted } : undefined}>
      {children}
    </span>
  );
  const toggleMagnet = () =>
    setMagnet((m) => {
      try {
        localStorage.setItem(MAGNET_KEY, m ? '0' : '1');
      } catch {
        // Only a convenience.
      }
      return !m;
    });

  return (
    <div className="absolute inset-0 flex">
      <div role="toolbar" aria-label="Drawing tools" aria-orientation="vertical" className="flex w-11 shrink-0 flex-col items-center gap-1 border-r border-border py-2">
        <ToolButton icon={MousePointer2} label="Cursor (Esc)" active={tool === 'cursor'} onClick={() => setTool('cursor')} />
        <ToolButton icon={ArrowRightFromLine} label="Horizontal ray (Alt+J)" active={tool === 'hray'} onClick={() => setTool(tool === 'hray' ? 'cursor' : 'hray')} />
        <ToolButton icon={Minus} label="Horizontal line (Alt+H)" active={tool === 'hline'} onClick={() => setTool(tool === 'hline' ? 'cursor' : 'hline')} />
        <ToolButton icon={TrendIcon} label="Trend line (Alt+T)" active={tool === 'trend'} onClick={() => setTool(tool === 'trend' ? 'cursor' : 'trend')} />
        <ToolButton icon={RectangleHorizontal} label="Rectangle (Alt+Shift+R)" active={tool === 'rect'} onClick={() => setTool(tool === 'rect' ? 'cursor' : 'rect')} />
        <ToolButton icon={FibIcon} label="Fib retracement" active={tool === 'fib'} onClick={() => setTool(tool === 'fib' ? 'cursor' : 'fib')} />
        <ToolButton icon={TrendingUp} label="Long position" active={tool === 'long'} onClick={() => setTool(tool === 'long' ? 'cursor' : 'long')} />
        <ToolButton icon={TrendingDown} label="Short position" active={tool === 'short'} onClick={() => setTool(tool === 'short' ? 'cursor' : 'short')} />
        <div className="my-1 w-6 border-t border-border" />
        <ToolButton icon={Magnet} label={magnet ? 'Magnet on: snaps to open, high, low and close' : 'Magnet off'} active={magnet} onClick={toggleMagnet} />
        <ToolButton icon={Settings2} label="Chart settings: background, candles, grid" active={!!styleDraft} onClick={() => setStyleDraft(styleDraft ? null : { style: tools.chartStyle ?? null })} />
        {styleDraft && (
          <ChartSettings
            style={styleDraft.style}
            look={look}
            onChange={(style) => setStyleDraft({ style })}
            onOk={() => {
              onToolsChange({ ...tools, chartStyle: styleDraft.style });
              setStyleDraft(null);
            }}
            onCancel={() => setStyleDraft(null)}
          />
        )}
      </div>
      <div ref={wrap} className="group/levels relative min-w-0 flex-1">
        <div
          ref={el}
          className="absolute inset-0 group-data-[level]/levels:[&_*]:cursor-ns-resize! [&[data-cursor=crosshair]_*]:cursor-crosshair! [&[data-cursor=pointer]_*]:cursor-pointer! [&[data-cursor=move]_*]:cursor-move!"
        />
        {ready && bars && (
          <LineLayer
            chart={ready.chart}
            series={ready.series}
            host={ready.host}
            bars={bars}
            tf={tf}
            inst={inst}
            lines={lines}
            onLinesChange={onLinesChange}
            tools={tools}
            onToolsChange={onToolsChange}
            tool={tool}
            setTool={setTool}
            magnet={magnet}
            background={background}
            selected={selected}
            setSelected={setSelected}
          />
        )}
        {ready && bars && (
          <ShapeLayer
            chart={ready.chart}
            series={ready.series}
            host={ready.host}
            bars={bars}
            tf={tf}
            inst={inst}
            shapes={shapes}
            onShapesChange={onShapesChange}
            tools={tools}
            onToolsChange={onToolsChange}
            tool={tool}
            setTool={setTool}
            magnet={magnet}
            selected={selected}
            setSelected={setSelected}
            specs={specs}
            colours={{ profit: css('--positive'), loss: css('--negative'), text: look.text?.strong ?? css('--text'), muted: look.text?.muted ?? css('--text-muted'), background }}
            onPlaceOrder={onPlaceOrder}
            balance={balance}
          />
        )}
        <div className="pointer-events-none absolute top-2.5 left-3 z-10 flex items-center gap-3 font-mono text-[12px]">
          <span className="font-sans font-semibold text-text" style={look.text ? { color: look.text.strong } : undefined}>
            {inst.id} · {tf}
          </span>
          {show && (
            <span style={{ color: up ? look.upBody : look.downBody }}>
              <Muted>O</Muted> {show.o.toFixed(dp)} <Muted>H</Muted> {show.h.toFixed(dp)} <Muted>L</Muted> {show.l.toFixed(dp)} <Muted>C</Muted> {show.c.toFixed(dp)}
            </span>
          )}
        </div>
        {!bars && <p className="absolute inset-0 grid place-items-center text-sm text-muted">Loading prices…</p>}
      </div>
    </div>
  );
}

function ToolButton({ icon: Icon, label, active, onClick }: { icon: LucideIcon; label: string; active: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn('flex h-8 w-8 items-center justify-center rounded-md transition', active ? 'bg-nav-active text-text' : 'text-muted hover:bg-hover hover:text-text')}
    >
      <Icon size={16} strokeWidth={1.75} />
    </button>
  );
}
