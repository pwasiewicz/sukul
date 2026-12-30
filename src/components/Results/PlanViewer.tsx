import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { collectArrows, Insights, NodeCard, NodeDetail } from "./plan/PlanNodes";
import { parseMssqlPlan } from "./plan/mssqlPlan";
import { parseMysqlPlan } from "./plan/mysqlPlan";
import { parsePgPlan } from "./plan/pgPlan";
import { flattenNodes, getBounds, getMaxRows, layoutTree, NODE_H, NODE_W, PAD } from "./plan/planLayout";
import { CAT, type OpCategory } from "./plan/planStyle";
import type { DatabaseEngine, ExplainResult } from "../../types/database";

interface PlanViewerProps {
  plan: ExplainResult | null;
  engine?: DatabaseEngine;
}

/** Max hotspotow i minimalny udzial w koszcie, zeby wezel byl oznaczony. */
const HOTSPOT_COUNT = 3;
const HOTSPOT_MIN_SHARE = 0.1;

const ZOOM_MIN = 0.3;
const ZOOM_MAX = 1.5;

function clampZoom(z: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));
}

export const PlanViewer = memo(function PlanViewer({
  plan,
  engine,
}: PlanViewerProps) {
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [stmtIdx, setStmtIdx] = useState(0);
  const [showRaw, setShowRaw] = useState(false);
  const [zoom, setZoom] = useState(1);
  const zoomRef = useRef(zoom);
  zoomRef.current = zoom;
  const scrollRef = useRef<HTMLDivElement>(null);

  const plans = useMemo(() => {
    if (!plan) return null;
    if (engine === "postgres") return parsePgPlan(plan.plan);
    if (engine === "mysql") return parseMysqlPlan(plan.plan);
    if (engine === "mssql") return parseMssqlPlan(plan.plan);
    return parsePgPlan(plan.plan) ?? parseMysqlPlan(plan.plan) ?? parseMssqlPlan(plan.plan);
  }, [plan, engine]);

  useEffect(() => {
    setSelectedId(null);
    setStmtIdx(0);
    setShowRaw(false);
  }, [plan]);

  const current = plans?.[Math.min(stmtIdx, plans.length - 1)] ?? null;

  const graph = useMemo(() => {
    if (!current) return null;
    const { root } = layoutTree(current.root, 0, PAD);
    const bounds = getBounds(root);
    const nodes = flattenNodes(root);
    const totalCost = nodes.reduce((sum, ln) => sum + ln.node.selfCost, 0);
    const hotspots = nodes
      .map((ln) => ln.node)
      .filter((n) => totalCost > 0 && n.selfCost / totalCost >= HOTSPOT_MIN_SHARE)
      .sort((a, b) => b.selfCost - a.selfCost)
      .slice(0, HOTSPOT_COUNT);
    return {
      nodes,
      arrows: collectArrows(root, getMaxRows(current.root)),
      width: bounds.maxX + PAD,
      height: bounds.maxY + PAD,
      totalCost,
      hotspots,
      hotRank: new Map(hotspots.map((n, i) => [n.id, i])),
    };
  }, [current]);

  // Ctrl+scroll = zoom (listener nie-pasywny, zeby zablokowac przewijanie)
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      setZoom((z) => clampZoom(z * (e.deltaY < 0 ? 1.1 : 1 / 1.1)));
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [graph, showRaw]);

  const handleSelect = useCallback((id: number) => {
    setSelectedId((prev) => (prev === id ? null : id));
  }, []);

  const fitToView = useCallback(() => {
    const el = scrollRef.current;
    if (!el || !graph) return;
    setZoom(clampZoom(Math.min(1, el.clientWidth / graph.width, el.clientHeight / graph.height)));
  }, [graph]);

  /** Zaznacza wezel i przewija do niego (z listy hotspotow). */
  const pickNode = useCallback(
    (id: number) => {
      setSelectedId(id);
      const el = scrollRef.current;
      const ln = graph?.nodes.find((n) => n.node.id === id);
      if (!el || !ln) return;
      // Po wyrenderowaniu panelu szczegolow wysokosc kontenera sie zmienia
      requestAnimationFrame(() => {
        const zoom = zoomRef.current;
        el.scrollTo({
          left: (ln.x + NODE_W / 2) * zoom - el.clientWidth / 2,
          top: (ln.y + NODE_H / 2) * zoom - el.clientHeight / 2,
          behavior: "smooth",
        });
      });
    },
    [graph],
  );

  if (!plan) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted text-xs">
        Click "Explain" to generate an execution plan
      </div>
    );
  }

  const rawView = (
    <div className="h-full overflow-auto p-3">
      <pre className="text-text-secondary text-xs whitespace-pre-wrap font-mono bg-bg-tertiary p-3 rounded border border-border">
        {plan.plan}
      </pre>
    </div>
  );

  if (!plans || !current || !graph) {
    return (
      <div className="h-full flex flex-col">
        <div className="px-3 py-1 text-[10px] text-text-muted border-b border-border bg-bg-secondary shrink-0">
          Raw plan ({plan.execution_time_ms}ms)
        </div>
        <div className="flex-1 min-h-0">{rawView}</div>
      </div>
    );
  }

  const selectedNode = selectedId !== null ? graph.nodes.find((n) => n.node.id === selectedId)?.node : undefined;
  const hasActual = current.root.actualRows !== undefined;

  return (
    <div className="h-full flex flex-col">
      {/* Header + legend + zoom */}
      <div className="px-3 py-1 text-[10px] border-b border-border bg-bg-secondary shrink-0 flex items-center gap-3">
        <span className="text-text-muted whitespace-nowrap">
          Plan &middot; {plan.execution_time_ms}ms
          {engine && <span className="ml-1 text-accent">[{engine}]</span>}
          <span className="ml-1">{hasActual ? "· actual" : "· estimated"}</span>
        </span>
        {plans.length > 1 && (
          <select
            value={stmtIdx}
            onChange={(e) => {
              setStmtIdx(Number(e.target.value));
              setSelectedId(null);
            }}
            className="max-w-[320px] truncate bg-bg-app border border-border rounded px-1 py-px text-[10px] text-text-primary outline-none"
          >
            {plans.map((p, i) => (
              <option key={i} value={i}>
                {i + 1}. {p.label.length > 80 ? `${p.label.slice(0, 80)}…` : p.label || `Statement ${i + 1}`}
              </option>
            ))}
          </select>
        )}
        <div className="flex items-center gap-2 ml-auto">
          {(["scan", "index", "join", "sort", "aggregate"] as OpCategory[]).map((c) => (
            <span key={c} className="flex items-center gap-0.5">
              <span className="w-2 h-2 rounded-sm inline-block" style={{ backgroundColor: CAT[c].color }} />
              <span className="text-text-muted">{CAT[c].label}</span>
            </span>
          ))}
        </div>
        <div className="flex items-center gap-0.5 text-text-secondary">
          <button
            onClick={() => setZoom((z) => clampZoom(z / 1.2))}
            className="px-1.5 rounded hover:bg-bg-elevated cursor-pointer"
            title="Zoom out (Ctrl+scroll)"
            disabled={showRaw}
          >
            −
          </button>
          <button
            onClick={() => setZoom(1)}
            className="w-9 text-center rounded hover:bg-bg-elevated cursor-pointer"
            title="Reset zoom"
            disabled={showRaw}
          >
            {Math.round(zoom * 100)}%
          </button>
          <button
            onClick={() => setZoom((z) => clampZoom(z * 1.2))}
            className="px-1.5 rounded hover:bg-bg-elevated cursor-pointer"
            title="Zoom in (Ctrl+scroll)"
            disabled={showRaw}
          >
            +
          </button>
          <button
            onClick={fitToView}
            className="px-1.5 rounded hover:bg-bg-elevated cursor-pointer"
            title="Fit to view"
            disabled={showRaw}
          >
            Fit
          </button>
          <button
            onClick={() => setShowRaw((v) => !v)}
            className={`px-1.5 rounded cursor-pointer ${showRaw ? "bg-accent/20 text-accent" : "hover:bg-bg-elevated"}`}
            title="Show raw plan"
          >
            Raw
          </button>
        </div>
      </div>

      {showRaw ? (
        <div className="flex-1 min-h-0">{rawView}</div>
      ) : (
        <>
          <Insights plan={current} hotspots={graph.hotspots} totalCost={graph.totalCost} onPick={pickNode} />

          {/* Graph area */}
          <div ref={scrollRef} className="flex-1 overflow-auto" onClick={() => setSelectedId(null)}>
            <div style={{ width: graph.width * zoom, height: graph.height * zoom }}>
              <div
                className="relative origin-top-left"
                style={{ width: graph.width, height: graph.height, transform: `scale(${zoom})` }}
              >
                <svg className="absolute inset-0 pointer-events-none" width={graph.width} height={graph.height}>
                  {graph.arrows}
                </svg>

                {graph.nodes.map((ln) => (
                  <NodeCard
                    key={ln.node.id}
                    layout={ln}
                    totalCost={graph.totalCost}
                    hotRank={graph.hotRank.get(ln.node.id)}
                    isSelected={selectedId === ln.node.id}
                    onSelect={handleSelect}
                  />
                ))}
              </div>
            </div>
          </div>

          {selectedNode && <NodeDetail node={selectedNode} totalCost={graph.totalCost} />}
        </>
      )}
    </div>
  );
});
