import { memo, useState, useMemo, useCallback, useEffect, Fragment } from "react";
import type { ExplainResult, DatabaseEngine } from "../../types/database";

// ==================== Types ====================

interface PlanNode {
  type: string;
  relation?: string;
  cost: number;
  rows: number;
  children: PlanNode[];
  extra: Record<string, string>;
}

interface PlanViewerProps {
  plan: ExplainResult | null;
  engine?: DatabaseEngine;
  isLoading: boolean;
  onCancel?: () => void;
  isCancelling?: boolean;
}

// ==================== Parsers ====================

function parsePgPlan(json: string): PlanNode | null {
  try {
    const parsed = JSON.parse(json);
    const root = Array.isArray(parsed) ? parsed[0]?.Plan : parsed?.Plan;
    if (!root) return null;
    return parsePgNode(root);
  } catch {
    return null;
  }
}

function parsePgNode(node: Record<string, unknown>): PlanNode {
  const extra: Record<string, string> = {};
  const skipKeys = new Set(["Node Type", "Plans", "Total Cost", "Plan Rows", "Relation Name", "Startup Cost", "Plan Width"]);

  for (const [k, v] of Object.entries(node)) {
    if (!skipKeys.has(k) && v !== undefined && v !== null) {
      extra[k] = String(v);
    }
  }

  return {
    type: String(node["Node Type"] ?? "Unknown"),
    relation: node["Relation Name"] ? String(node["Relation Name"]) : undefined,
    cost: Number(node["Total Cost"] ?? 0),
    rows: Number(node["Plan Rows"] ?? 0),
    children: Array.isArray(node["Plans"]) ? node["Plans"].map(parsePgNode) : [],
    extra,
  };
}

function parseMysqlPlan(json: string): PlanNode | null {
  try {
    const parsed = JSON.parse(json);
    const qb = parsed?.query_block;
    if (!qb) return null;
    return parseMysqlNode(qb, "Query Block");
  } catch {
    return null;
  }
}

function parseMysqlNode(node: Record<string, unknown>, defaultType: string): PlanNode {
  const extra: Record<string, string> = {};
  const children: PlanNode[] = [];

  if (Array.isArray(node["nested_loop"])) {
    for (const item of node["nested_loop"]) {
      const table = (item as Record<string, unknown>)["table"] as Record<string, unknown> | undefined;
      if (table) {
        children.push({
          type: String(table["access_type"] ?? "ALL"),
          relation: table["table_name"] ? String(table["table_name"]) : undefined,
          cost: Number(table["cost"] ?? table["read_cost"] ?? table["eval_cost"] ?? 0),
          rows: Number(table["rows_examined_per_scan"] ?? table["rows_produced_per_join"] ?? 0),
          children: [],
          extra: buildMysqlExtra(table),
        });
      }
    }
  }

  if (node["ordering_operation"]) {
    const op = node["ordering_operation"] as Record<string, unknown>;
    children.push(parseMysqlNode(op, "Ordering"));
  }

  if (node["grouping_operation"]) {
    const op = node["grouping_operation"] as Record<string, unknown>;
    children.push(parseMysqlNode(op, "Grouping"));
  }

  if (node["table"]) {
    const table = node["table"] as Record<string, unknown>;
    children.push({
      type: String(table["access_type"] ?? "ALL"),
      relation: table["table_name"] ? String(table["table_name"]) : undefined,
      cost: Number(table["cost"] ?? table["read_cost"] ?? table["eval_cost"] ?? 0),
      rows: Number(table["rows_examined_per_scan"] ?? table["rows_produced_per_join"] ?? 0),
      children: [],
      extra: buildMysqlExtra(table),
    });
  }

  const skipKeys = new Set(["nested_loop", "ordering_operation", "grouping_operation", "table"]);
  for (const [k, v] of Object.entries(node)) {
    if (!skipKeys.has(k) && typeof v !== "object") {
      extra[k] = String(v);
    }
  }

  return {
    type: defaultType,
    cost: Number(node["cost_info"] ? (node["cost_info"] as Record<string, unknown>)["query_cost"] ?? 0 : 0),
    rows: 0,
    children,
    extra,
  };
}

function buildMysqlExtra(table: Record<string, unknown>): Record<string, string> {
  const extra: Record<string, string> = {};
  const includeKeys = ["key", "used_key_parts", "ref", "filtered", "using_index", "attached_condition", "cost"];
  for (const k of includeKeys) {
    const v = table[k];
    if (v !== undefined && v !== null) {
      extra[k] = Array.isArray(v) ? v.join(", ") : String(v);
    }
  }
  return extra;
}

// Namespace-safe XML helpers (querySelector doesn't work with XML namespaces)
function xmlChild(parent: Element, localName: string): Element | null {
  for (const ch of parent.children) {
    if (ch.localName === localName) return ch;
  }
  return null;
}

function xmlChildren(parent: Element, localName: string): Element[] {
  const result: Element[] = [];
  for (const ch of parent.children) {
    if (ch.localName === localName) result.push(ch);
  }
  return result;
}

function xmlDescendant(root: Element, localName: string): Element | null {
  for (const ch of root.children) {
    if (ch.localName === localName) return ch;
    const found = xmlDescendant(ch, localName);
    if (found) return found;
  }
  return null;
}

function parseMssqlPlan(xml: string): PlanNode | null {
  if (!xml?.trim()) return null;
  try {
    const parser = new DOMParser();
    const doc = parser.parseFromString(xml, "text/xml");

    // Check for parse errors
    if (doc.getElementsByTagName("parsererror").length > 0) return null;

    const stmt =
      xmlDescendant(doc.documentElement, "StmtSimple") ??
      xmlDescendant(doc.documentElement, "StmtCond");
    if (!stmt) return null;

    const queryPlan = xmlChild(stmt, "QueryPlan");
    if (!queryPlan) return null;

    const rootRelOp = xmlChild(queryPlan, "RelOp");
    if (!rootRelOp) return null;

    return parseMssqlRelOp(rootRelOp);
  } catch {
    return null;
  }
}

function parseMssqlRelOp(el: Element): PlanNode {
  const extra: Record<string, string> = {};

  const logicalOp = el.getAttribute("LogicalOp") ?? "";
  const physicalOp = el.getAttribute("PhysicalOp") ?? "";
  const estRows = Number(el.getAttribute("EstimateRows") ?? 0);
  const estCost = Number(el.getAttribute("EstimatedTotalSubtreeCost") ?? 0);

  if (logicalOp && logicalOp !== physicalOp) extra["Logical Op"] = logicalOp;
  const estIo = el.getAttribute("EstimateIO");
  const estCpu = el.getAttribute("EstimateCPU");
  if (estIo) extra["Est. IO"] = estIo;
  if (estCpu) extra["Est. CPU"] = estCpu;

  // Find Object in any direct child element (IndexScan, TableScan, etc.)
  let relation: string | undefined;
  for (const child of el.children) {
    const obj = xmlChild(child, "Object");
    if (obj) {
      const table = obj.getAttribute("Table")?.replace(/[\[\]]/g, "");
      const index = obj.getAttribute("Index")?.replace(/[\[\]]/g, "");
      relation = table;
      if (index) extra["Index"] = index;
      break;
    }
  }

  // Child RelOps are grandchildren: el > SomeOperator > RelOp
  const children: PlanNode[] = [];
  for (const child of el.children) {
    for (const relOp of xmlChildren(child, "RelOp")) {
      children.push(parseMssqlRelOp(relOp));
    }
  }

  return {
    type: physicalOp || logicalOp || "Unknown",
    relation,
    cost: estCost,
    rows: estRows,
    children,
    extra,
  };
}

// ==================== Layout engine ====================

const NODE_W = 200;
const NODE_H = 68;
const H_GAP = 64;
const V_GAP = 16;
const PAD = 24;

interface LayoutNode {
  node: PlanNode;
  x: number;
  y: number;
  children: LayoutNode[];
}

function layoutTree(
  node: PlanNode,
  depth: number,
  yStart: number,
): { root: LayoutNode; height: number } {
  const x = PAD + depth * (NODE_W + H_GAP);

  if (node.children.length === 0) {
    return { root: { node, x, y: yStart, children: [] }, height: NODE_H };
  }

  let currentY = yStart;
  const children: LayoutNode[] = [];
  let totalChildH = 0;

  for (let i = 0; i < node.children.length; i++) {
    if (i > 0) {
      currentY += V_GAP;
      totalChildH += V_GAP;
    }
    const { root: child, height: childH } = layoutTree(
      node.children[i],
      depth + 1,
      currentY,
    );
    children.push(child);
    currentY += childH;
    totalChildH += childH;
  }

  const subtreeH = Math.max(NODE_H, totalChildH);
  const nodeY = yStart + subtreeH / 2 - NODE_H / 2;

  return { root: { node, x, y: nodeY, children }, height: subtreeH };
}

function getBounds(layout: LayoutNode): { maxX: number; maxY: number } {
  let maxX = layout.x + NODE_W;
  let maxY = layout.y + NODE_H;
  for (const child of layout.children) {
    const b = getBounds(child);
    if (b.maxX > maxX) maxX = b.maxX;
    if (b.maxY > maxY) maxY = b.maxY;
  }
  return { maxX, maxY };
}

function getMaxRows(node: PlanNode): number {
  let max = node.rows;
  for (const child of node.children) max = Math.max(max, getMaxRows(child));
  return max;
}

function flattenNodes(layout: LayoutNode): LayoutNode[] {
  const result: LayoutNode[] = [layout];
  for (const child of layout.children) result.push(...flattenNodes(child));
  return result;
}

// ==================== Operation categories ====================

type OpCategory =
  | "scan"
  | "index"
  | "join"
  | "sort"
  | "aggregate"
  | "hash"
  | "other";

function categorizeOp(type: string): OpCategory {
  const t = type.toLowerCase();
  if (t.includes("join") || t.includes("nested loop")) return "join";
  if (
    t.includes("index seek") ||
    t.includes("index only scan") ||
    t.includes("bitmap index") ||
    t === "eq_ref" ||
    t === "ref" ||
    t === "const" ||
    t === "system" ||
    t === "range"
  )
    return "index";
  if (t.includes("scan") || t === "all") return "scan";
  if (t.includes("sort") || t.includes("order")) return "sort";
  if (t.includes("aggregate") || t.includes("group")) return "aggregate";
  if (t.includes("hash")) return "hash";
  return "other";
}

interface CatStyle {
  color: string;
  badge: string;
  bar: string;
  label: string;
}

const CAT: Record<OpCategory, CatStyle> = {
  scan: {
    color: "var(--color-error)",
    badge: "bg-error/20 text-error",
    bar: "bg-error",
    label: "SCAN",
  },
  index: {
    color: "var(--color-success)",
    badge: "bg-success/20 text-success",
    bar: "bg-success",
    label: "IDX",
  },
  join: {
    color: "var(--color-accent)",
    badge: "bg-accent/20 text-accent",
    bar: "bg-accent",
    label: "JOIN",
  },
  sort: {
    color: "var(--color-warning)",
    badge: "bg-warning/20 text-warning",
    bar: "bg-warning",
    label: "SORT",
  },
  aggregate: {
    color: "var(--color-accent-hover)",
    badge: "bg-accent-hover/20 text-accent-hover",
    bar: "bg-accent-hover",
    label: "AGG",
  },
  hash: {
    color: "var(--color-warning)",
    badge: "bg-warning/15 text-warning",
    bar: "bg-warning",
    label: "HASH",
  },
  other: {
    color: "var(--color-text-muted)",
    badge: "bg-bg-elevated text-text-muted",
    bar: "bg-text-muted",
    label: "OP",
  },
};

// ==================== Helpers ====================

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

function arrowWidth(rows: number, maxRows: number): number {
  if (maxRows <= 0) return 2;
  return 1.5 + (rows / maxRows) * 8.5;
}

function arrowStroke(rows: number, maxRows: number): string {
  if (maxRows <= 0) return "var(--color-text-muted)";
  const ratio = rows / maxRows;
  if (ratio < 0.33) return "var(--color-success)";
  if (ratio < 0.66) return "var(--color-warning)";
  return "var(--color-error)";
}

// ==================== SVG arrows ====================

function collectArrows(
  parent: LayoutNode,
  maxRows: number,
): React.ReactNode[] {
  const result: React.ReactNode[] = [];

  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    const sx = child.x;
    const sy = child.y + NODE_H / 2;
    const ex = parent.x + NODE_W;
    const ey = parent.y + NODE_H / 2;
    const midX = (sx + ex) / 2;
    const midY = (sy + ey) / 2;

    const w = arrowWidth(child.node.rows, maxRows);
    const stroke = arrowStroke(child.node.rows, maxRows);

    result.push(
      <g key={`a-${parent.x}-${parent.y}-${i}`}>
        <path
          d={`M${sx},${sy} C${midX},${sy} ${midX},${ey} ${ex},${ey}`}
          fill="none"
          stroke={stroke}
          strokeWidth={w}
          strokeOpacity={0.45}
          strokeLinecap="round"
        />
        {child.node.rows > 0 && (
          <text
            x={midX}
            y={midY - w / 2 - 3}
            textAnchor="middle"
            fontSize="9"
            fill="var(--color-text-muted)"
          >
            {formatNumber(child.node.rows)}
          </text>
        )}
      </g>,
    );

    result.push(...collectArrows(child, maxRows));
  }

  return result;
}

// ==================== Node card ====================

function NodeCard({
  layout,
  rootCost,
  isSelected,
  onSelect,
}: {
  layout: LayoutNode;
  rootCost: number;
  isSelected: boolean;
  onSelect: () => void;
}) {
  const { node, x, y } = layout;
  const cat = categorizeOp(node.type);
  const s = CAT[cat];
  const ratio = rootCost > 0 ? node.cost / rootCost : 0;
  const pct = Math.max(0, Math.min(100, Math.round(ratio * 100)));

  return (
    <div
      className={`absolute rounded border border-border bg-bg-secondary hover:bg-bg-elevated/70 transition-colors cursor-pointer select-none overflow-hidden ${
        isSelected ? "ring-1 ring-accent shadow-lg shadow-accent/10" : ""
      }`}
      style={{
        left: x,
        top: y,
        width: NODE_W,
        height: NODE_H,
        borderLeftWidth: 3,
        borderLeftColor: s.color,
      }}
      onClick={(e) => {
        e.stopPropagation();
        onSelect();
      }}
    >
      <div className="h-full flex flex-col justify-between p-1.5 px-2">
        {/* Type + badge */}
        <div className="flex items-center gap-1.5 min-w-0">
          <span
            className={`text-[8px] font-bold px-1 py-px rounded shrink-0 leading-tight ${s.badge}`}
          >
            {s.label}
          </span>
          <span className="text-[11px] font-medium text-text-primary truncate leading-tight">
            {node.type}
          </span>
        </div>

        {/* Relation */}
        <div className="text-[10px] text-accent truncate leading-tight">
          {node.relation ?? "\u00A0"}
        </div>

        {/* Cost bar + stats */}
        <div className="flex items-center gap-1.5">
          <div className="flex-1 h-1.5 bg-bg-elevated rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full ${s.bar}`}
              style={{ width: `${Math.max(1, pct)}%` }}
            />
          </div>
          <span className="text-[9px] text-text-muted shrink-0">{pct}%</span>
          <span className="text-[9px] text-text-muted shrink-0">
            {formatNumber(node.rows)}r
          </span>
        </div>
      </div>
    </div>
  );
}

// ==================== Detail panel ====================

function NodeDetail({ node }: { node: PlanNode }) {
  const cat = categorizeOp(node.type);
  const s = CAT[cat];
  const entries = Object.entries(node.extra);

  return (
    <div className="border-t border-border bg-bg-secondary px-4 py-2 shrink-0 overflow-auto max-h-36">
      <div className="flex items-center gap-2 mb-1">
        <span
          className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${s.badge}`}
        >
          {s.label}
        </span>
        <span className="text-xs font-medium text-text-primary">
          {node.type}
        </span>
        {node.relation && (
          <span className="text-xs text-accent">{node.relation}</span>
        )}
        <span className="text-[10px] text-text-muted ml-auto">
          cost: {node.cost.toFixed(2)} &middot; rows:{" "}
          {formatNumber(node.rows)}
        </span>
      </div>
      {entries.length > 0 && (
        <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5">
          {entries.map(([k, v]) => (
            <Fragment key={k}>
              <span className="text-[10px] text-text-muted whitespace-nowrap">
                {k}:
              </span>
              <span className="text-[10px] text-text-secondary break-all">
                {v}
              </span>
            </Fragment>
          ))}
        </div>
      )}
    </div>
  );
}

// ==================== Main component ====================

export const PlanViewer = memo(function PlanViewer({
  plan,
  engine,
  isLoading,
  onCancel,
  isCancelling = false,
}: PlanViewerProps) {
  const [selectedNode, setSelectedNode] = useState<PlanNode | null>(null);

  const parsed = useMemo(() => {
    if (!plan) return null;
    if (engine === "postgres") return parsePgPlan(plan.plan);
    if (engine === "mysql") return parseMysqlPlan(plan.plan);
    if (engine === "mssql") return parseMssqlPlan(plan.plan);
    return (
      parsePgPlan(plan.plan) ??
      parseMysqlPlan(plan.plan) ??
      parseMssqlPlan(plan.plan)
    );
  }, [plan, engine]);

  useEffect(() => {
    setSelectedNode(null);
  }, [plan]);

  const graph = useMemo(() => {
    if (!parsed) return null;
    const { root } = layoutTree(parsed, 0, PAD);
    const bounds = getBounds(root);
    const maxRows = getMaxRows(parsed);
    return {
      root,
      nodes: flattenNodes(root),
      arrows: collectArrows(root, maxRows),
      width: bounds.maxX + PAD,
      height: bounds.maxY + PAD,
    };
  }, [parsed]);

  const handleSelect = useCallback((node: PlanNode) => {
    setSelectedNode((prev) => (prev === node ? null : node));
  }, []);

  if (isLoading) {
    return (
      <div className="h-full flex items-center justify-center gap-3">
        <div className="w-4 h-4 border-2 border-accent border-t-transparent rounded-full animate-spin" />
        <span className="text-text-secondary text-xs">
          Generating execution plan...
        </span>
        {onCancel && (
          <button
            onClick={onCancel}
            disabled={isCancelling}
            className="px-2 py-0.5 text-xs bg-error/20 text-error border border-error/30 rounded hover:bg-error/30 transition-colors cursor-pointer disabled:opacity-50"
          >
            Cancel
          </button>
        )}
      </div>
    );
  }

  if (!plan) {
    return (
      <div className="h-full flex items-center justify-center text-text-muted text-xs">
        Click "Explain" to generate an execution plan
      </div>
    );
  }

  if (!parsed || !graph) {
    return (
      <div className="h-full overflow-auto p-3">
        <div className="text-text-muted text-xs mb-2">
          Raw plan ({plan.execution_time_ms}ms)
        </div>
        <pre className="text-text-secondary text-xs whitespace-pre-wrap font-mono bg-bg-tertiary p-3 rounded border border-border">
          {plan.plan}
        </pre>
      </div>
    );
  }

  return (
    <div className="h-full flex flex-col">
      {/* Header + legend */}
      <div className="px-3 py-1 text-[10px] border-b border-border bg-bg-secondary shrink-0 flex items-center gap-3">
        <span className="text-text-muted">
          Plan &middot; {plan.execution_time_ms}ms
          {engine && (
            <span className="ml-1 text-accent">[{engine}]</span>
          )}
        </span>
        <div className="flex items-center gap-2 ml-auto">
          {(["scan", "index", "join", "sort", "aggregate"] as OpCategory[]).map(
            (c) => (
              <span key={c} className="flex items-center gap-0.5">
                <span
                  className="w-2 h-2 rounded-sm inline-block"
                  style={{ backgroundColor: CAT[c].color }}
                />
                <span className="text-text-muted">{CAT[c].label}</span>
              </span>
            ),
          )}
        </div>
      </div>

      {/* Graph area */}
      <div
        className="flex-1 overflow-auto"
        onClick={() => setSelectedNode(null)}
      >
        <div
          className="relative"
          style={{
            width: graph.width,
            height: graph.height,
            minWidth: "100%",
            minHeight: "100%",
          }}
        >
          {/* SVG arrow layer */}
          <svg
            className="absolute inset-0 pointer-events-none"
            width={graph.width}
            height={graph.height}
          >
            {graph.arrows}
          </svg>

          {/* Node cards */}
          {graph.nodes.map((ln, i) => (
            <NodeCard
              key={i}
              layout={ln}
              rootCost={parsed.cost}
              isSelected={selectedNode === ln.node}
              onSelect={() => handleSelect(ln.node)}
            />
          ))}
        </div>
      </div>

      {/* Detail panel (shown when a node is selected) */}
      {selectedNode && <NodeDetail node={selectedNode} />}
    </div>
  );
});
