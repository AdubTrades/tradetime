import { useEffect, useRef, useState } from 'react';
import type { IChartApi, ISeriesApi } from 'lightweight-charts';
import {
  DEFAULT_LINE_LABEL,
  DEFAULT_FIB_LEVELS,
  DEFAULT_FIB_STYLE,
  DEFAULT_RECT_STYLE,
  DEFAULT_TREND_LABEL,
  DEFAULT_TREND_STYLE,
  newId,
  sortTemplates,
  riskDollars,
  sizeForRisk,
  timeframesFor,
  type Bar,
  type BacktestInstrument,
  type LineTools,
  type RiskRewardDrawing,
  type Shape,
  type SimSpec,
  type Timeframe,
} from '@tc/domain';
import { chartCoords } from './chartCoords';
import type { DrawTool } from './LineLayer';
import { ShapesPrimitive, type RiskRewardText, type ShapePart } from './shapesPrimitive';
import { ShapeSettings } from './ShapeSettings';
import { DrawingToolbar } from './DrawingToolbar';

const MAGNET_PX = 30;
const decimals = (tick: number) => Math.max(0, (String(tick).split('.')[1] ?? '').length);
const money = (n: number) => `${n < 0 ? '−' : '+'}$${Math.abs(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

/** Marks an event a drawing layer has used, so the next layer leaves it alone. */
export const claim = (e: Event) => ((e as Event & { tcClaimed?: boolean }).tcClaimed = true);
export const claimed = (e: Event) => !!(e as Event & { tcClaimed?: boolean }).tcClaimed;

/** Size for a long/short tool: whole contracts, or coins for spot crypto, from its dollar or % risk. */
export function riskRewardSize(rr: RiskRewardDrawing, spec: SimSpec | undefined, crypto: boolean, balance: number): number {
  return spec ? sizeForRisk(riskDollars(rr, balance), rr.entry, rr.stop, spec.pointValue, crypto ? 0.0001 : 1) : 0;
}

/** R as TradingView-free shorthand: 2 → "2R", 1.5 → "1.5R", 2.05 → "2.05R". */
export const formatR = (r: number) => `${Number(r.toFixed(2))}R`;

/**
 * Rectangles and long/short tools on the replay chart. Rectangle: drag (or click two corners) to draw; drag the body to
 * move, a corner to resize. Long/short: click to place; drag the entry, stop and target handles, the right-hand handle
 * for its width, or the body to move it. Double-click for settings, right-click for the menu, Delete to remove.
 */
export function ShapeLayer({
  chart,
  series,
  host,
  bars,
  tf,
  inst,
  shapes,
  onShapesChange,
  tools,
  onToolsChange,
  tool,
  setTool,
  magnet,
  selected,
  setSelected,
  specs,
  colours,
  onPlaceOrder,
  balance,
}: {
  chart: IChartApi;
  series: ISeriesApi<'Candlestick'>;
  host: HTMLDivElement;
  bars: Bar[];
  tf: Timeframe;
  inst: BacktestInstrument;
  shapes: Shape[];
  onShapesChange: (shapes: Shape[]) => void;
  tools: LineTools;
  onToolsChange: (tools: LineTools) => void;
  tool: DrawTool;
  setTool: (t: DrawTool) => void;
  magnet: boolean;
  selected: string | null;
  setSelected: (id: string | null) => void;
  specs: Record<string, SimSpec>;
  colours: ShapesPrimitive['colours'];
  onPlaceOrder?: (rr: RiskRewardDrawing) => void;
  /** The practice account's balance, for tools sized as a % of it. */
  balance: number;
}) {
  const [prim] = useState(() => new ShapesPrimitive());
  /** True while a shape is being drawn or dragged. */
  const drawing = useRef(false);
  const [editing, setEditing] = useState<Shape | null>(null);
  // The right-click menu, or just the templates when opened from the floating bar.
  const [menu, setMenu] = useState<{ x: number; y: number; id: string; templatesOnly?: boolean } | null>(null);
  const dp = decimals(inst.tickSize);

  const describe = (rr: RiskRewardDrawing): RiskRewardText => {
    const spec = specs[rr.symbol];
    const qty = riskRewardSize(rr, spec, inst.kind === 'crypto', balance);
    const pv = spec?.pointValue ?? 0;
    const dir = rr.kind === 'long' ? 1 : -1;
    const tPts = (rr.target - rr.entry) * dir;
    const sPts = (rr.entry - rr.stop) * dir;
    const pct = (p: number) => `${((p / rr.entry) * 100).toFixed(2)}%`;
    return {
      target: `${tPts.toFixed(dp)} pts (${pct(tPts)}) · ${money(tPts * qty * pv)}`,
      stop: `${sPts.toFixed(dp)} pts (${pct(sPts)}) · ${money(-sPts * qty * pv)}`,
      // Just the size to trade and the R, e.g. "6   2.05R".
      middle: `${qty}   ${sPts > 0 ? formatR(tPts / sPts) : '–'}`,
    };
  };

  const st = useRef({ shapes, onShapesChange, tools, onToolsChange, tool, setTool, magnet, bars, tf, inst, selected, setSelected, editing });
  st.current = { shapes, onShapesChange, tools, onToolsChange, tool, setTool, magnet, bars, tf, inst, selected, setSelected, editing };

  useEffect(() => {
    series.attachPrimitive(prim);
    return () => series.detachPrimitive(prim);
  }, [series, prim]);

  useEffect(() => {
    prim.shapes = shapes;
    // Once the saved list has caught up with a finished drag, drop the preview (no flash of the old version).
    const pv = prim.preview;
    if (pv && !drawing.current && JSON.stringify(shapes.find((x) => x.id === pv.id)) === JSON.stringify(pv)) prim.preview = null;
    prim.bars = bars;
    prim.tf = tf;
    prim.kind = inst.kind;
    prim.selected = selected;
    prim.tickSize = inst.tickSize;
    prim.colours = colours;
    prim.describe = describe;
    prim.update();
  });

  useEffect(() => {
    setEditing(null);
    setMenu(null);
    prim.preview = null;
  }, [inst.id, prim]);

  useEffect(() => {
    const tick = inst.tickSize;
    const round = (p: number) => Number((Math.round(p / tick) * tick).toFixed(decimals(tick)));
    const local = (e: MouseEvent) => {
      const r = host.getBoundingClientRect();
      return { x: e.clientX - r.left, y: e.clientY - r.top };
    };
    const inPane = (x: number) => x >= 0 && x <= chart.timeScale().width();
    const logicalAt = (x: number) => chart.timeScale().coordinateToLogical(x) ?? 0;
    const priceAt = (x: number, y: number) => {
      const raw = series.coordinateToPrice(y);
      if (raw === null) return null;
      if (st.current.magnet) {
        const { bars } = st.current;
        const bar = bars[Math.min(bars.length - 1, Math.max(0, Math.round(logicalAt(x))))];
        let best: { p: number; d: number } | null = null;
        for (const p of bar ? [bar.o, bar.h, bar.l, bar.c] : []) {
          const py = series.priceToCoordinate(p);
          if (py !== null && Math.abs(py - y) <= MAGNET_PX && (!best || Math.abs(py - y) < best.d)) best = { p, d: Math.abs(py - y) };
        }
        if (best) return best.p;
      }
      return round(raw);
    };
    const coords = () => chartCoords(st.current.bars, st.current.tf, st.current.inst.kind);
    /**
     * Keep the crosshair (and its price label) on the mouse while drawing or dragging: the chart stops following the
     * mouse itself once a drag is ours. Past the last bar, the crosshair's vertical line stays on the last bar.
     */
    const showCrosshair = (x: number, y: number) => {
      const price = series.coordinateToPrice(y);
      const time = chart.timeScale().coordinateToTime(x) ?? series.data().at(-1)?.time;
      if (price !== null && time !== undefined) chart.setCrosshairPosition(price, time, series);
    };
    const hideCrosshair = () => chart.clearCrosshairPosition();
    let swallowMouse = false;
    const stop = (e: Event) => {
      e.preventDefault();
      e.stopPropagation();
      claim(e);
      swallowMouse = true;
    };
    const commit = (shape: Shape) => {
      prim.preview = shape; // shown until the saved list includes it
      drawing.current = false;
      const list = st.current.shapes;
      st.current.onShapesChange(list.some((s) => s.id === shape.id) ? list.map((s) => (s.id === shape.id ? shape : s)) : [...list, shape]);
    };
    // A rectangle being drawn by clicking two corners.
    let pending: { id: string; kind: 'rect' | 'fib' | 'trend'; t1: number; p1: number } | null = null;
    /** A rectangle or Fib from two points, in the look of the last one. */
    /** The replay's current bar: a new drawing is shown from now on, wherever its points are (even past the last bar). */
    const drawnNow = () => {
      const c = coords();
      return c.timeAt(c.last);
    };
    /** `flat` (Shift held): a trend line keeps the first point's price, so it's exactly horizontal. */
    const twoPoint = (kind: 'rect' | 'fib' | 'trend', id: string, t1: number, p1: number, t2: number, p2: number, flat = false): Shape => {
      const tools = st.current.tools;
      const drawnAt = drawnNow();
      if (kind === 'trend') {
        const last = tools.trendLast;
        return { id, kind, t1, p1, t2, p2: flat ? p1 : p2, style: last?.style ?? DEFAULT_TREND_STYLE, label: { ...(last?.label ?? DEFAULT_TREND_LABEL), text: '' }, hiddenOn: [], drawnAt };
      }
      if (kind === 'fib') {
        const last = tools.fibLast;
        return { id, kind, t1, p1, t2, p2, levels: last?.levels ?? DEFAULT_FIB_LEVELS, style: last?.style ?? DEFAULT_FIB_STYLE, text: '', hiddenOn: [], drawnAt };
      }
      return { id, kind, t1, p1, t2, p2, style: tools.rectLast ?? DEFAULT_RECT_STYLE, label: { ...DEFAULT_LINE_LABEL, align: 'left', place: 'above' }, hiddenOn: [], drawnAt };
    };

    const follow = (onMove: (x: number, y: number, shift: boolean) => Shape | null) => {
      let latest: Shape | null = null;
      drawing.current = true;
      chart.applyOptions({ handleScroll: false, handleScale: false });
      const move = (ev: PointerEvent) => {
        const p = local(ev);
        showCrosshair(p.x, p.y);
        const next = onMove(p.x, p.y, ev.shiftKey);
        if (!next) return;
        latest = next;
        prim.preview = next;
        prim.update();
      };
      const up = () => {
        window.removeEventListener('pointermove', move);
        window.removeEventListener('pointerup', up);
        chart.applyOptions({ handleScroll: true, handleScale: true });
        hideCrosshair();
        drawing.current = false;
        if (latest) commit(latest);
      };
      window.addEventListener('pointermove', move);
      window.addEventListener('pointerup', up);
    };

    const onPointerDown = (e: PointerEvent) => {
      if (e.button !== 0 || claimed(e)) return;
      setMenu(null);
      const { x, y } = local(e);
      if (!inPane(x)) return;
      const s = st.current;
      const c = coords();

      if (s.tool === 'rect' || s.tool === 'fib' || s.tool === 'trend' || pending) {
        const price = priceAt(x, y);
        if (price === null) return;
        stop(e);
        const time = c.timeAt(logicalAt(x));
        if (pending) {
          commit(twoPoint(pending.kind, pending.id, pending.t1, pending.p1, time, price, e.shiftKey));
          s.setSelected(pending.id);
          pending = null;
          s.setTool('cursor');
          return;
        }
        const id = newId();
        const kind = s.tool === 'fib' ? 'fib' : s.tool === 'trend' ? 'trend' : 'rect';
        const base = { id, t1: time, p1: price };
        let moved = false;
        drawing.current = true;
        const startX = x;
        const startY = y;
        chart.applyOptions({ handleScroll: false, handleScale: false });
        const move = (ev: PointerEvent) => {
          const p = local(ev);
          showCrosshair(p.x, p.y);
          if (Math.hypot(p.x - startX, p.y - startY) > 4) moved = true;
          const p2 = priceAt(p.x, p.y);
          if (p2 === null) return;
          prim.preview = twoPoint(kind, id, base.t1, base.p1, coords().timeAt(logicalAt(p.x)), p2, ev.shiftKey);
          prim.update();
        };
        const up = (ev: PointerEvent) => {
          window.removeEventListener('pointermove', move);
          window.removeEventListener('pointerup', up);
          chart.applyOptions({ handleScroll: true, handleScale: true });
          hideCrosshair();
          const p = local(ev);
          const p2 = priceAt(p.x, p.y);
          if (moved && p2 !== null) {
            commit(twoPoint(kind, id, base.t1, base.p1, coords().timeAt(logicalAt(p.x)), p2, ev.shiftKey));
            st.current.setSelected(id);
            st.current.setTool('cursor');
          } else {
            // A click without dragging: the next click places the opposite corner.
            pending = { id, kind, t1: base.t1, p1: base.p1 };
          }
        };
        window.addEventListener('pointermove', move);
        window.addEventListener('pointerup', up);
        return;
      }

      if (s.tool === 'long' || s.tool === 'short') {
        const entry = priceAt(x, y);
        if (entry === null) return;
        stop(e);
        const dist = Math.abs((series.coordinateToPrice(y + 40) ?? entry) - entry) || inst.tickSize * 20;
        const d = round(dist);
        const dir = s.tool === 'long' ? 1 : -1;
        const l = logicalAt(x);
        const rr: RiskRewardDrawing = {
          id: newId(),
          kind: s.tool,
          t1: c.timeAt(l),
          t2: c.timeAt(l + 25),
          entry,
          stop: round(entry - dir * d),
          target: round(entry + dir * d * 2),
          symbol: inst.trades.at(-1)!,
          riskMode: s.tools.riskMode ?? 'usd',
          riskUsd: s.tools.riskUsd ?? 200,
          riskPct: s.tools.riskPct ?? 1,
          drawnAt: drawnNow(),
          hiddenOn: [],
        };
        commit(rr);
        s.setSelected(rr.id);
        s.setTool('cursor');
        return;
      }

      if (s.tool !== 'cursor') return;
      const hit = prim.shapeAt(x, y);
      if (!hit) {
        if (s.selected && s.shapes.some((sh) => sh.id === s.selected)) s.setSelected(null);
        return;
      }
      stop(e);
      s.setSelected(hit.shape.id);
      const start = hit.shape;
      const l0 = logicalAt(x);
      const p0 = series.coordinateToPrice(y) ?? 0;
      const lt1 = c.logicalOf(start.t1);
      const lt2 = c.logicalOf(start.t2);
      follow((mx, my, shift) => drag(start, hit.part, logicalAt(mx) - l0, (series.coordinateToPrice(my) ?? p0) - p0, mx, my, lt1, lt2, shift));
    };

    /** A shape moved by a drag of `part`: `dl` bars and `dp` price from where it started. */
    /** `level` (Shift held): dragging a trend line's end keeps it level with the other end. */
    const drag = (s0: Shape, part: ShapePart, dl: number, dpx: number, mx: number, my: number, lt1: number, lt2: number, level = false): Shape | null => {
      const c = coords();
      const at = priceAt(mx, my);
      const shift = (p: number) => round(p + dpx);
      const t = (l: number) => c.timeAt(l);
      if (s0.kind === 'rect' || s0.kind === 'fib' || s0.kind === 'trend') {
        if (part === 'body') return { ...s0, t1: t(lt1 + dl), t2: t(lt2 + dl), p1: shift(s0.p1), p2: shift(s0.p2) };
        if (at === null) return null;
        const tm = t(logicalAt(mx));
        const flat = level && s0.kind === 'trend';
        if (part === 'a') return { ...s0, t1: tm, p1: flat ? s0.p2 : at };
        if (part === 'b') return { ...s0, t2: tm, p2: flat ? s0.p1 : at };
        if (part === 'c') return { ...s0, t1: tm, p2: at };
        return { ...s0, t2: tm, p1: at };
      }
      if (part === 'body') return { ...s0, t1: t(lt1 + dl), t2: t(lt2 + dl), entry: shift(s0.entry), stop: shift(s0.stop), target: shift(s0.target) };
      if (part === 'end') return { ...s0, t2: t(Math.max(lt1 + 1, logicalAt(mx))) };
      if (at === null) return null;
      const long = s0.kind === 'long';
      if (part === 'entry') return { ...s0, entry: at, t1: t(Math.min(lt2 - 1, logicalAt(mx))) };
      if (part === 'stop') return (long ? at < s0.entry : at > s0.entry) ? { ...s0, stop: at } : null;
      return (long ? at > s0.entry : at < s0.entry) ? { ...s0, target: at } : null;
    };

    const onMouseDown = (e: MouseEvent) => {
      if (swallowMouse) {
        e.stopPropagation();
        swallowMouse = false;
      }
    };

    const onHover = (e: PointerEvent) => {
      if (e.buttons) return;
      const { x, y } = local(e);
      if (pending) {
        const p2 = priceAt(x, y);
        if (p2 !== null) {
          const s = st.current;
          prim.preview = twoPoint(pending.kind, pending.id, pending.t1, pending.p1, coords().timeAt(logicalAt(x)), p2, e.shiftKey);
          prim.update();
        }
        return;
      }
      const hit = st.current.tool === 'cursor' && inPane(x) && !host.parentElement?.dataset.level ? prim.shapeAt(x, y) : null;
      const id = hit?.shape.id ?? null;
      if (id !== prim.hovered) {
        prim.hovered = id;
        prim.update();
      }
      if (hit && !host.dataset.cursor) host.dataset.cursor = hit.part === 'body' ? 'pointer' : 'move';
    };

    const onDblClick = (e: MouseEvent) => {
      if (claimed(e)) return;
      const { x, y } = local(e);
      const hit = prim.shapeAt(x, y);
      if (!hit) return;
      e.stopPropagation();
      claim(e);
      st.current.setSelected(hit.shape.id);
      setEditing(hit.shape);
    };

    const onContextMenu = (e: MouseEvent) => {
      if (claimed(e)) return;
      const { x, y } = local(e);
      const hit = prim.shapeAt(x, y);
      if (!hit) return;
      e.preventDefault();
      claim(e);
      st.current.setSelected(hit.shape.id);
      setMenu({ x, y, id: hit.shape.id });
    };

    host.addEventListener('pointerdown', onPointerDown, true);
    host.addEventListener('mousedown', onMouseDown, true);
    host.addEventListener('pointermove', onHover);
    host.addEventListener('dblclick', onDblClick, true);
    host.addEventListener('contextmenu', onContextMenu, true);
    return () => {
      host.removeEventListener('pointerdown', onPointerDown, true);
      host.removeEventListener('mousedown', onMouseDown, true);
      host.removeEventListener('pointermove', onHover);
      host.removeEventListener('dblclick', onDblClick, true);
      host.removeEventListener('contextmenu', onContextMenu, true);
    };
  }, [chart, series, host, prim, inst]);

  // Delete removes the selected shape; Alt+Shift+R picks the rectangle.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
      const s = st.current;
      if (e.altKey && e.shiftKey && e.code === 'KeyR') {
        e.preventDefault();
        s.setTool('rect');
      } else if (e.altKey && !e.shiftKey && e.code === 'KeyT') {
        e.preventDefault();
        s.setTool('trend');
      } else if ((e.key === 'Delete' || e.key === 'Backspace') && s.selected && !s.editing && s.shapes.some((sh) => sh.id === s.selected)) {
        e.preventDefault();
        prim.preview = null;
        s.onShapesChange(s.shapes.filter((sh) => sh.id !== s.selected));
        s.setSelected(null);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const update = (shape: Shape) => onShapesChange(shapes.map((s) => (s.id === shape.id ? shape : s)));
  const current = editing ? shapes.find((s) => s.id === editing.id) : null;
  const menuShape = menu ? shapes.find((s) => s.id === menu.id) : null;
  const item = 'flex w-full px-3 py-1.5 text-left hover:bg-hover';
  const selectedShape = selected ? shapes.find((s) => s.id === selected) : null;
  const templateCount = (shape: Shape) => (shape.kind === 'rect' ? tools.rectTemplates : shape.kind === 'trend' ? tools.trendTemplates : shape.kind === 'fib' ? tools.fibTemplates : [])?.length ?? 0;

  return (
    <>
      {selectedShape && !editing && (
        <DrawingToolbar
          host={host}
          // The long/short tools have no templates.
          onTemplates={selectedShape.kind === 'long' || selectedShape.kind === 'short' ? undefined : (at) => setMenu(menu?.templatesOnly ? null : { ...at, id: selectedShape.id, templatesOnly: true })}
          onSettings={() => {
            setMenu(null);
            setEditing(selectedShape);
          }}
        />
      )}
      {menu && menuShape && (
        <div
          role="menu"
          className="absolute z-30 max-h-[70%] w-52 overflow-y-auto rounded-md border border-border bg-card py-1 text-[13px] shadow-menu"
          style={{
            left: Math.min(menu.x, host.clientWidth - 220),
            top: Math.min(
              menu.y,
              Math.max(
                0,
                host.clientHeight -
                  140 -
                  (menuShape.kind === 'rect'
                    ? (tools.rectTemplates?.length ?? 0)
                    : menuShape.kind === 'fib'
                      ? (tools.fibTemplates?.length ?? 0)
                      : menuShape.kind === 'trend'
                        ? (tools.trendTemplates?.length ?? 0)
                        : 0) *
                    30,
              ),
            ),
          }}
          onPointerDown={(e) => e.stopPropagation()}
        >
          {/* Rectangle templates, one click to apply (like the line templates). */}
          {menuShape.kind === 'rect' &&
            sortTemplates(tools.rectTemplates ?? []).map((t) => (
              <button
                key={t.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  const next = { ...menuShape, style: t.style, label: t.label };
                  update(next);
                  onToolsChange({ ...tools, rectLast: t.style });
                  setMenu(null);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-hover"
              >
                <span className="h-2.5 w-3 shrink-0 rounded-[3px] border" style={{ borderColor: t.style.border, background: `${t.style.fill.slice(0, 7)}55` }} />
                <span className="truncate">{t.name}</span>
              </button>
            ))}
          {!menu.templatesOnly && menuShape.kind === 'rect' && (tools.rectTemplates?.length ?? 0) > 0 && <div className="my-1 border-t border-border" />}
          {/* Trend line templates, one click to apply. */}
          {menuShape.kind === 'trend' &&
            sortTemplates(tools.trendTemplates ?? []).map((t) => (
              <button
                key={t.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  update({ ...menuShape, style: t.style, label: { ...t.label, text: menuShape.label.text || t.label.text } });
                  onToolsChange({ ...tools, trendLast: { style: t.style, label: t.label } });
                  setMenu(null);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-hover"
              >
                <span className="h-0.5 w-3 shrink-0 -rotate-12 rounded-full" style={{ background: t.style.color }} />
                <span className="truncate">{t.name}</span>
              </button>
            ))}
          {!menu.templatesOnly && menuShape.kind === 'trend' && (tools.trendTemplates?.length ?? 0) > 0 && <div className="my-1 border-t border-border" />}
          {/* Fib templates, one click to apply. */}
          {menuShape.kind === 'fib' &&
            sortTemplates(tools.fibTemplates ?? []).map((t) => (
              <button
                key={t.id}
                type="button"
                role="menuitem"
                onClick={() => {
                  update({ ...menuShape, levels: t.levels, style: t.style });
                  onToolsChange({ ...tools, fibLast: { levels: t.levels, style: t.style } });
                  setMenu(null);
                }}
                className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-hover"
              >
                <span className="flex h-2.5 w-3 shrink-0 flex-col justify-between">
                  {t.levels
                    .filter((l) => l.on)
                    .slice(0, 3)
                    .map((l, i) => (
                      <span key={i} className="h-px w-full" style={{ background: t.style.oneColor ?? l.color }} />
                    ))}
                </span>
                <span className="truncate">{t.name}</span>
              </button>
            ))}
          {!menu.templatesOnly && menuShape.kind === 'fib' && (tools.fibTemplates?.length ?? 0) > 0 && <div className="my-1 border-t border-border" />}
          {menu.templatesOnly && templateCount(menuShape) === 0 && <p className="px-3 py-1.5 text-muted">No templates yet. Save one in Settings.</p>}
          {!menu.templatesOnly && (
            <>
              {(menuShape.kind === 'long' || menuShape.kind === 'short') && onPlaceOrder && (
                <button
                  type="button"
                  role="menuitem"
                  className={item}
                  onClick={() => {
                    onPlaceOrder(menuShape);
                    setMenu(null);
                  }}
                >
                  Place order from this
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                className={item}
                onClick={() => {
                  setEditing(menuShape);
                  setMenu(null);
                }}
              >
                Settings…
              </button>
              <button
                type="button"
                role="menuitem"
                className={`${item} text-loss`}
                onClick={() => {
                  prim.preview = null;
                  onShapesChange(shapes.filter((s) => s.id !== menuShape.id));
                  setSelected(null);
                  setMenu(null);
                }}
              >
                Delete
              </button>
            </>
          )}
        </div>
      )}
      {editing && current && (
        <ShapeSettings
          shape={current}
          inst={inst}
          specs={specs}
          balance={balance}
          timeframes={timeframesFor(inst)}
          onChange={update}
          onOk={() => {
            if (current.kind === 'rect') onToolsChange({ ...tools, rectLast: current.style });
            else if (current.kind === 'trend') onToolsChange({ ...tools, trendLast: { style: current.style, label: current.label } });
            else if (current.kind === 'fib') onToolsChange({ ...tools, fibLast: { levels: current.levels, style: current.style } });
            else onToolsChange({ ...tools, riskMode: current.riskMode ?? 'usd', riskUsd: current.riskUsd, riskPct: current.riskPct ?? 1 });
            setEditing(null);
          }}
          onCancel={() => {
            update(editing);
            setEditing(null);
          }}
          onPlaceOrder={(current.kind === 'long' || current.kind === 'short') && onPlaceOrder ? () => onPlaceOrder(current) : undefined}
          rectTemplates={tools.rectTemplates ?? []}
          onSaveRectTemplate={(name) => {
            if (current.kind !== 'rect') return;
            // Saving under an existing name replaces that template.
            const others = (tools.rectTemplates ?? []).filter((t) => t.name.toLowerCase() !== name.toLowerCase());
            onToolsChange({ ...tools, rectTemplates: [...others, { id: newId(), name, style: current.style, label: current.label }] });
          }}
          onDeleteRectTemplate={(id) => onToolsChange({ ...tools, rectTemplates: (tools.rectTemplates ?? []).filter((t) => t.id !== id) })}
          trendTemplates={tools.trendTemplates ?? []}
          onSaveTrendTemplate={(name) => {
            if (current.kind !== 'trend') return;
            const others = (tools.trendTemplates ?? []).filter((t) => t.name.toLowerCase() !== name.toLowerCase());
            onToolsChange({ ...tools, trendTemplates: [...others, { id: newId(), name, style: current.style, label: current.label }] });
          }}
          onDeleteTrendTemplate={(id) => onToolsChange({ ...tools, trendTemplates: (tools.trendTemplates ?? []).filter((t) => t.id !== id) })}
          fibTemplates={tools.fibTemplates ?? []}
          onSaveFibTemplate={(name) => {
            if (current.kind !== 'fib') return;
            const others = (tools.fibTemplates ?? []).filter((t) => t.name.toLowerCase() !== name.toLowerCase());
            onToolsChange({ ...tools, fibTemplates: [...others, { id: newId(), name, levels: current.levels, style: current.style }] });
          }}
          onDeleteFibTemplate={(id) => onToolsChange({ ...tools, fibTemplates: (tools.fibTemplates ?? []).filter((t) => t.id !== id) })}
        />
      )}
    </>
  );
}
