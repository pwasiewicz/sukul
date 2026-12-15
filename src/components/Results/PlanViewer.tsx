import { memo, useState, useMemo, useCallback, useEffect, useRef, Fragment } from "react";
import type { ExplainResult, DatabaseEngine } from "../../types/database";
import { AlertIcon } from "../ui/Icons";

// ==================== Types ====================

interface PlanNode {
  id: number;
  type: string;
  relation?: string;
  /** Koszt poddrzewa (PG/MSSQL podaja skumulowany; MySQL — prefix_cost albo wlasny) */
  cost: number;
  /** Koszt samego operatora (bez dzieci) — podstawa % i hotspotow */
  selfCost: number;
  /** Szacowane wiersze (PG: na petle, MSSQL: na wykonanie) */
  rows: number;
  /** Faktyczne wiersze w tej samej jednostce co `rows` (plan rzeczywisty) */
  actualRows?: number;
  /** Faktyczny czas operatora w ms */
  actualMs?: number;
  /** Plan rzeczywisty, a operator nie wykonal sie ani razu (np. pominieta galaz) */
  neverExecuted?: boolean;
  warnings: string[];
  children: PlanNode[];
  extra: Record<string, string>;
}

interface MissingIndex {
  impact: number;
  table: string;
  equality: string[];
  inequality: string[];
  include: string[];
}

interface ParsedPlan {
  /** Tekst instrukcji (MSSQL) albo "Statement N" — do wyboru przy wielu planach */
  label: string;
  root: PlanNode;
  missingIndexes: MissingIndex[];
  warnings: string[];
}

interface PlanViewerProps {
  plan: ExplainResult | null;
  engine?: DatabaseEngine;
  isLoading: boolean;
  onCancel?: () => void;
  isCancelling?: boolean;
}

function mkNode(p: Partial<PlanNode> & { type: string }): PlanNode {
  return { id: 0, cost: 0, selfCost: 0, rows: 0, warnings: [], children: [], extra: {}, ...p };
}

function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Nadaje id i liczy koszt wlasny. `cumulative` = koszt wezla zawiera koszt dzieci
 * (PG Total Cost, MSSQL EstimatedTotalSubtreeCost). Dokleja ostrzezenie o zlym
 * oszacowaniu wierszy, gdy plan zawiera dane rzeczywiste.
 */
function finalize(root: PlanNode, cumulative: boolean): PlanNode {
  let nextId = 0;
  const walk = (n: PlanNode) => {
    n.id = nextId++;
    if (cumulative) {
      const childCost = n.children.reduce((sum, c) => sum + c.cost, 0);
      n.selfCost = Math.max(0, n.cost - childCost);
    }
    if (n.actualRows !== undefined && !n.neverExecuted) {
      const est = Math.max(n.rows, 1);
      const act = Math.max(n.actualRows, 1);
      const factor = Math.max(est / act, act / est);
      if (factor >= 10 && Math.max(n.rows, n.actualRows) >= 100) {
        n.warnings.push(
          `Row estimate off by ${Math.round(factor)}x (est. ${formatNumber(n.rows)}, actual ${formatNumber(n.actualRows)})`,
        );
      }
    }
    n.children.forEach(walk);
  };
  walk(root);
  return root;
}

// ==================== Parsers ====================

function parsePgPlan(json: string): ParsedPlan[] | null {
  try {
    const parsed = JSON.parse(json);
    const entries: Record<string, unknown>[] = Array.isArray(parsed) ? parsed : [parsed];
    const plans = entries
      .filter((e) => e && typeof e === "object" && e.Plan)
      .map((e, i, all) => ({
        label: all.length > 1 ? `Statement ${i + 1}` : "",
        root: finalize(parsePgNode(e.Plan as Record<string, unknown>), true),
        missingIndexes: [],
        warnings: [],
      }));
    return plans.length > 0 ? plans : null;
  } catch {
    return null;
  }
}

const PG_SKIP_KEYS = new Set([
  "Node Type", "Plans", "Total Cost", "Plan Rows", "Relation Name", "Startup Cost", "Plan Width",
  "Actual Rows", "Actual Total Time", "Actual Startup Time",
]);

function parsePgNode(node: Record<string, unknown>): PlanNode {
  const extra: Record<string, string> = {};
  for (const [k, v] of Object.entries(node)) {
    if (!PG_SKIP_KEYS.has(k) && v !== undefined && v !== null) {
      extra[k] = Array.isArray(v) ? v.join(", ") : String(v);
    }
  }
  if (node["Startup Cost"] !== undefined) extra["Startup Cost"] = String(node["Startup Cost"]);

  // EXPLAIN ANALYZE: Actual Rows / Total Time sa na petle
  const hasActual = node["Actual Rows"] !== undefined;
  const rawLoops = num(node["Actual Loops"] ?? 1);
  const loops = Math.max(1, rawLoops);

  return mkNode({
    type: String(node["Node Type"] ?? "Unknown"),
    relation: node["Relation Name"] ? String(node["Relation Name"]) : undefined,
    cost: num(node["Total Cost"]),
    rows: num(node["Plan Rows"]),
    actualRows: hasActual ? num(node["Actual Rows"]) : undefined,
    actualMs: node["Actual Total Time"] !== undefined ? num(node["Actual Total Time"]) * loops : undefined,
    neverExecuted: hasActual && rawLoops === 0,
    children: Array.isArray(node["Plans"]) ? node["Plans"].map(parsePgNode) : [],
    extra,
  });
}

function parseMysqlPlan(json: string): ParsedPlan[] | null {
  try {
    const parsed = JSON.parse(json);
    const qb = parsed?.query_block;
    if (!qb) return null;
    // MySQL podaje koszt wlasny operatorow (read_cost + eval_cost), nie skumulowany
    return [{ label: "", root: finalize(parseMysqlNode(qb, "Query Block"), false), missingIndexes: [], warnings: [] }];
  } catch {
    return null;
  }
}

const MYSQL_OPERATIONS: Record<string, string> = {
  ordering_operation: "Ordering",
  grouping_operation: "Grouping",
  duplicates_removal: "Duplicates Removal",
};

function parseMysqlNode(node: Record<string, unknown>, defaultType: string): PlanNode {
  const extra: Record<string, string> = {};
  const warnings: string[] = [];
  const children: PlanNode[] = [];

  if (Array.isArray(node["nested_loop"])) {
    for (const item of node["nested_loop"]) {
      const table = (item as Record<string, unknown>)["table"] as Record<string, unknown> | undefined;
      if (table) children.push(mysqlTableNode(table));
    }
  }

  for (const [key, label] of Object.entries(MYSQL_OPERATIONS)) {
    if (node[key]) children.push(parseMysqlNode(node[key] as Record<string, unknown>, label));
  }

  if (node["table"]) children.push(mysqlTableNode(node["table"] as Record<string, unknown>));

  const skipKeys = new Set(["nested_loop", "table", ...Object.keys(MYSQL_OPERATIONS)]);
  for (const [k, v] of Object.entries(node)) {
    if (!skipKeys.has(k) && typeof v !== "object") extra[k] = String(v);
  }
  const costInfo = (node["cost_info"] ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(costInfo)) extra[k] = String(v);

  if (node["using_temporary_table"] === true) warnings.push("Using temporary table");
  if (node["using_filesort"] === true) warnings.push("Using filesort");

  const queryCost = num(costInfo["query_cost"]);
  return mkNode({
    type: defaultType,
    cost: queryCost,
    // Query Block ma koszt calego zapytania — to suma dzieci, nie koszt wlasny
    selfCost: queryCost > 0 ? 0 : num(costInfo["sort_cost"]),
    children,
    warnings,
    extra,
  });
}

function mysqlTableNode(table: Record<string, unknown>): PlanNode {
  const ci = (table["cost_info"] ?? {}) as Record<string, unknown>;
  const self = num(ci["read_cost"]) + num(ci["eval_cost"]);
  return mkNode({
    type: String(table["access_type"] ?? "ALL"),
    relation: table["table_name"] ? String(table["table_name"]) : undefined,
    cost: num(ci["prefix_cost"]) || self,
    selfCost: self,
    rows: num(table["rows_examined_per_scan"] ?? table["rows_produced_per_join"]),
    extra: buildMysqlExtra(table),
  });
}

function buildMysqlExtra(table: Record<string, unknown>): Record<string, string> {
  const extra: Record<string, string> = {};
  const includeKeys = [
    "key", "possible_keys", "used_key_parts", "ref", "filtered", "using_index",
    "rows_produced_per_join", "attached_condition",
  ];
  for (const k of includeKeys) {
    const v = table[k];
    if (v !== undefined && v !== null) {
      extra[k] = Array.isArray(v) ? v.join(", ") : String(v);
    }
  }
  const ci = (table["cost_info"] ?? {}) as Record<string, unknown>;
  for (const [k, v] of Object.entries(ci)) extra[k] = String(v);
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

/** Wszystkie elementy `localName` w poddrzewie (bez schodzenia w znalezione). */
function xmlCollect(root: Element, localName: string, out: Element[] = []): Element[] {
  for (const ch of root.children) {
    if (ch.localName === localName) out.push(ch);
    else xmlCollect(ch, localName, out);
  }
  return out;
}

function humanize(s: string): string {
  return s.replace(/([a-z])([A-Z])/g, "$1 $2");
}

function parseMssqlPlan(xml: string): ParsedPlan[] | null {
  if (!xml?.trim()) return null;
  try {
    const doc = new DOMParser().parseFromString(xml, "text/xml");
    if (doc.getElementsByTagName("parsererror").length > 0) return null;

    const plans: ParsedPlan[] = [];
    for (const stmt of xmlCollect(doc.documentElement, "StmtSimple")) {
      const queryPlan = xmlChild(stmt, "QueryPlan");
      const rootRelOp = queryPlan && xmlChild(queryPlan, "RelOp");
      if (!queryPlan || !rootRelOp) continue;
      plans.push({
        label: (stmt.getAttribute("StatementText") ?? "").replace(/\s+/g, " ").trim(),
        root: finalize(parseMssqlRelOp(rootRelOp), true),
        missingIndexes: parseMssqlMissingIndexes(queryPlan),
        warnings: parseMssqlWarnings(xmlChild(queryPlan, "Warnings")),
      });
    }
    return plans.length > 0 ? plans : null;
  } catch {
    return null;
  }
}

function parseMssqlWarnings(el: Element | null): string[] {
  if (!el) return [];
  const out: string[] = [];
  for (const attr of Array.from(el.attributes)) {
    if (attr.value === "true" || attr.value === "1") out.push(humanize(attr.name));
  }
  for (const ch of el.children) {
    let msg = humanize(ch.localName);
    if (ch.localName === "ColumnsWithNoStatistics") {
      const cols = xmlCollect(ch, "ColumnReference").map((c) =>
        [c.getAttribute("Table"), c.getAttribute("Column")].filter(Boolean).join("."),
      );
      if (cols.length) msg += `: ${cols.join(", ")}`;
    } else if (ch.localName === "PlanAffectingConvert") {
      const expr = ch.getAttribute("Expression");
      const issue = ch.getAttribute("ConvertIssue");
      msg = `Implicit conversion${issue ? ` (${issue})` : ""}${expr ? `: ${expr}` : ""}`;
    } else if (ch.localName === "SpillToTempDb") {
      const level = ch.getAttribute("SpillLevel");
      if (level) msg += ` (level ${level})`;
    } else if (ch.localName === "MemoryGrantWarning") {
      const kind = ch.getAttribute("GrantWarningKind");
      if (kind) msg += `: ${humanize(kind)}`;
    }
    out.push(msg);
  }
  return out;
}

function parseMssqlMissingIndexes(queryPlan: Element): MissingIndex[] {
  const container = xmlChild(queryPlan, "MissingIndexes");
  if (!container) return [];
  const out: MissingIndex[] = [];
  for (const group of xmlChildren(container, "MissingIndexGroup")) {
    const impact = num(group.getAttribute("Impact"));
    for (const idx of xmlChildren(group, "MissingIndex")) {
      const mi: MissingIndex = {
        impact,
        table: ["Database", "Schema", "Table"]
          .map((a) => idx.getAttribute(a))
          .filter(Boolean)
          .join("."),
        equality: [],
        inequality: [],
        include: [],
      };
      for (const cg of xmlChildren(idx, "ColumnGroup")) {
        const cols = xmlChildren(cg, "Column").map((c) => c.getAttribute("Name") ?? "");
        const usage = cg.getAttribute("Usage");
        if (usage === "EQUALITY") mi.equality.push(...cols);
        else if (usage === "INEQUALITY") mi.inequality.push(...cols);
        else if (usage === "INCLUDE") mi.include.push(...cols);
      }
      out.push(mi);
    }
  }
  return out.sort((a, b) => b.impact - a.impact);
}

function parseMssqlRelOp(el: Element): PlanNode {
  const extra: Record<string, string> = {};

  const logicalOp = el.getAttribute("LogicalOp") ?? "";
  const physicalOp = el.getAttribute("PhysicalOp") ?? "";

  if (logicalOp && logicalOp !== physicalOp) extra["Logical Op"] = logicalOp;
  const estIo = el.getAttribute("EstimateIO");
  const estCpu = el.getAttribute("EstimateCPU");
  if (estIo) extra["Est. IO"] = estIo;
  if (estCpu) extra["Est. CPU"] = estCpu;
  const estExec = el.getAttribute("EstimateRewinds") !== null || el.getAttribute("EstimateRebinds") !== null
    ? 1 + num(el.getAttribute("EstimateRebinds")) + num(el.getAttribute("EstimateRewinds"))
    : 1;
  if (estExec > 1) extra["Est. Executions"] = String(estExec);

  // Find Object in any direct child element (IndexScan, TableScan, etc.)
  let relation: string | undefined;
  for (const child of el.children) {
    const obj = xmlChild(child, "Object");
    if (obj) {
      const table = obj.getAttribute("Table")?.replace(/[[\]]/g, "");
      const index = obj.getAttribute("Index")?.replace(/[[\]]/g, "");
      relation = table;
      if (index) extra["Index"] = index;
      break;
    }
  }

  // Plan rzeczywisty (STATISTICS XML): liczniki per watek
  let actualRows: number | undefined;
  let actualMs: number | undefined;
  let neverExecuted = false;
  const runtime = xmlChild(el, "RunTimeInformation");
  if (runtime) {
    let rows = 0;
    let executions = 0;
    let elapsed: number | undefined;
    for (const t of xmlChildren(runtime, "RunTimeCountersPerThread")) {
      rows += num(t.getAttribute("ActualRows"));
      executions += num(t.getAttribute("ActualExecutions"));
      const ms = t.getAttribute("ActualElapsedms");
      if (ms !== null) elapsed = Math.max(elapsed ?? 0, num(ms));
    }
    // EstimateRows jest na wykonanie — porownujemy w tej samej jednostce
    actualRows = executions > 0 ? rows / executions : rows;
    actualMs = elapsed;
    neverExecuted = executions === 0;
    extra["Actual Executions"] = String(executions);
    extra["Actual Rows (total)"] = String(rows);
  }

  // Child RelOps are grandchildren: el > SomeOperator > RelOp
  const children: PlanNode[] = [];
  for (const child of el.children) {
    for (const relOp of xmlChildren(child, "RelOp")) {
      children.push(parseMssqlRelOp(relOp));
    }
  }

  return mkNode({
    type: physicalOp || logicalOp || "Unknown",
    relation,
    cost: num(el.getAttribute("EstimatedTotalSubtreeCost")),
    rows: num(el.getAttribute("EstimateRows")),
    actualRows,
    actualMs,
    neverExecuted,
    warnings: parseMssqlWarnings(xmlChild(el, "Warnings")),
    children,
    extra,
  });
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
    const { root: child, height: childH } = layoutTree(node.children[i], depth + 1, currentY);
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

/** Wiersze do grubosci strzalek: faktyczne, jesli sa. */
function flowRows(node: PlanNode): number {
  return node.actualRows ?? node.rows;
}

function getMaxRows(node: PlanNode): number {
  let max = flowRows(node);
  for (const child of node.children) max = Math.max(max, getMaxRows(child));
  return max;
}

function flattenNodes(layout: LayoutNode): LayoutNode[] {
  const result: LayoutNode[] = [layout];
  for (const child of layout.children) result.push(...flattenNodes(child));
  return result;
}

// ==================== Operation categories ====================

type OpCategory = "scan" | "index" | "join" | "sort" | "aggregate" | "hash" | "other";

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
  scan: { color: "var(--color-error)", badge: "bg-error/20 text-error", bar: "bg-error", label: "SCAN" },
  index: { color: "var(--color-success)", badge: "bg-success/20 text-success", bar: "bg-success", label: "IDX" },
  join: { color: "var(--color-accent)", badge: "bg-accent/20 text-accent", bar: "bg-accent", label: "JOIN" },
  sort: { color: "var(--color-warning)", badge: "bg-warning/20 text-warning", bar: "bg-warning", label: "SORT" },
  aggregate: {
    color: "var(--color-accent-hover)",
    badge: "bg-accent-hover/20 text-accent-hover",
    bar: "bg-accent-hover",
    label: "AGG",
  },
  hash: { color: "var(--color-warning)", badge: "bg-warning/15 text-warning", bar: "bg-warning", label: "HASH" },
  other: { color: "var(--color-text-muted)", badge: "bg-bg-elevated text-text-muted", bar: "bg-text-muted", label: "OP" },
};

// ==================== Helpers ====================

function formatNumber(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  if (n > 0 && n < 10 && !Number.isInteger(n)) return n.toFixed(1);
  return String(Math.round(n));
}

function formatCost(n: number): string {
  if (n === 0) return "0";
  if (n < 0.01) return n.toExponential(1);
  return n.toFixed(2);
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

/** Max hotspotow i minimalny udzial w koszcie, zeby wezel byl oznaczony. */
const HOTSPOT_COUNT = 3;
const HOTSPOT_MIN_SHARE = 0.1;

const ZOOM_MIN = 0.3;
const ZOOM_MAX = 1.5;

function clampZoom(z: number): number {
  return Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, Math.round(z * 100) / 100));
}

// ==================== SVG arrows ====================

function collectArrows(parent: LayoutNode, maxRows: number): React.ReactNode[] {
  const result: React.ReactNode[] = [];

  for (let i = 0; i < parent.children.length; i++) {
    const child = parent.children[i];
    const sx = child.x;
    const sy = child.y + NODE_H / 2;
    const ex = parent.x + NODE_W;
    const ey = parent.y + NODE_H / 2;
    const midX = (sx + ex) / 2;
    const midY = (sy + ey) / 2;

    const rows = flowRows(child.node);
    const w = arrowWidth(rows, maxRows);
    const stroke = arrowStroke(rows, maxRows);

    result.push(
      <g key={`a-${child.node.id}`}>
        <path
          d={`M${sx},${sy} C${midX},${sy} ${midX},${ey} ${ex},${ey}`}
          fill="none"
          stroke={stroke}
          strokeWidth={w}
          strokeOpacity={0.45}
          strokeLinecap="round"
        />
        {rows > 0 && (
          <text x={midX} y={midY - w / 2 - 3} textAnchor="middle" fontSize="9" fill="var(--color-text-muted)">
            {formatNumber(rows)}
          </text>
        )}
      </g>,
    );

    result.push(...collectArrows(child, maxRows));
  }

  return result;
}

// ==================== Node card ====================

const NodeCard = memo(function NodeCard({
  layout,
  totalCost,
  hotRank,
  isSelected,
  onSelect,
}: {
  layout: LayoutNode;
  totalCost: number;
  hotRank: number | undefined;
  isSelected: boolean;
  onSelect: (id: number) => void;
}) {
  const { node, x, y } = layout;
  const s = CAT[categorizeOp(node.type)];
  const share = totalCost > 0 ? node.selfCost / totalCost : 0;
  const pct = Math.max(0, Math.min(100, Math.round(share * 100)));
  const isHot = hotRank !== undefined;
  const hasWarnings = node.warnings.length > 0;

  return (
    <div
      className={`absolute rounded border bg-bg-secondary ${node.neverExecuted ? "opacity-50" : ""} hover:bg-bg-elevated/70 transition-colors cursor-pointer select-none overflow-hidden ${
        isHot ? "border-error/60" : "border-border"
      } ${isSelected ? "ring-1 ring-accent shadow-lg shadow-accent/10" : isHot ? "shadow-md shadow-error/15" : ""}`}
      style={{ left: x, top: y, width: NODE_W, height: NODE_H, borderLeftWidth: 3, borderLeftColor: s.color }}
      title={`${node.type}${node.relation ? ` · ${node.relation}` : ""}\n${pct}% of total cost${
        hasWarnings ? `\n⚠ ${node.warnings.join("\n⚠ ")}` : ""
      }`}
      onClick={(e) => {
        e.stopPropagation();
        onSelect(node.id);
      }}
    >
      <div className="h-full flex flex-col justify-between p-1.5 px-2">
        {/* Type + badge */}
        <div className="flex items-center gap-1.5 min-w-0">
          <span className={`text-[8px] font-bold px-1 py-px rounded shrink-0 leading-tight ${s.badge}`}>{s.label}</span>
          <span className="text-[11px] font-medium text-text-primary truncate leading-tight">{node.type}</span>
          <span className="ml-auto flex items-center gap-1 shrink-0">
            {hasWarnings && <AlertIcon size={11} className="text-warning" />}
            {isHot && (
              <span className="text-[8px] font-bold px-1 py-px rounded bg-error text-on-accent leading-tight">
                #{hotRank + 1}
              </span>
            )}
          </span>
        </div>

        {/* Relation */}
        <div className="text-[10px] text-accent truncate leading-tight">{node.relation ?? " "}</div>

        {/* Self-cost bar + stats */}
        <div className="flex items-center gap-1.5">
          <div className="flex-1 h-1.5 bg-bg-elevated rounded-full overflow-hidden">
            <div
              className={`h-full rounded-full ${isHot ? "bg-error" : s.bar}`}
              style={{ width: `${Math.max(1, pct)}%` }}
            />
          </div>
          <span className={`text-[9px] shrink-0 ${isHot ? "text-error font-semibold" : "text-text-muted"}`}>{pct}%</span>
          <span className="text-[9px] text-text-muted shrink-0">
            {node.neverExecuted
              ? "not run"
              : node.actualRows !== undefined
                ? `${formatNumber(node.actualRows)}/${formatNumber(node.rows)}r`
                : `${formatNumber(node.rows)}r`}
          </span>
        </div>
      </div>
    </div>
  );
});

// ==================== Detail panel ====================

function NodeDetail({ node, totalCost }: { node: PlanNode; totalCost: number }) {
  const s = CAT[categorizeOp(node.type)];
  const pct = totalCost > 0 ? (node.selfCost / totalCost) * 100 : 0;
  const stats: [string, string][] = [
    ["Self cost", `${formatCost(node.selfCost)} (${pct.toFixed(1)}% of total)`],
    ["Subtree cost", formatCost(node.cost)],
    ["Est. rows", formatNumber(node.rows)],
  ];
  if (node.neverExecuted) stats.push(["Actual", "never executed"]);
  else if (node.actualRows !== undefined) stats.push(["Actual rows", formatNumber(node.actualRows)]);
  if (node.actualMs !== undefined) stats.push(["Actual time", `${node.actualMs.toFixed(1)} ms`]);
  const entries = Object.entries(node.extra);

  return (
    <div className="border-t border-border bg-bg-secondary px-4 py-2 shrink-0 overflow-auto max-h-44">
      <div className="flex items-center gap-2 mb-1">
        <span className={`text-[9px] font-bold px-1.5 py-0.5 rounded ${s.badge}`}>{s.label}</span>
        <span className="text-xs font-medium text-text-primary">{node.type}</span>
        {node.relation && <span className="text-xs text-accent">{node.relation}</span>}
      </div>
      {node.warnings.map((w, i) => (
        <div key={i} className="flex items-start gap-1.5 text-[10px] text-warning">
          <AlertIcon size={11} className="shrink-0 mt-px" />
          <span className="break-all">{w}</span>
        </div>
      ))}
      <div className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 mt-1">
        {[...stats, ...entries].map(([k, v]) => (
          <Fragment key={k}>
            <span className="text-[10px] text-text-muted whitespace-nowrap">{k}:</span>
            <span className="text-[10px] text-text-secondary break-all">{v}</span>
          </Fragment>
        ))}
      </div>
    </div>
  );
}

// ==================== Insights strip ====================

const Insights = memo(function Insights({
  plan,
  hotspots,
  totalCost,
  onPick,
}: {
  plan: ParsedPlan;
  hotspots: PlanNode[];
  totalCost: number;
  onPick: (id: number) => void;
}) {
  if (hotspots.length === 0 && plan.warnings.length === 0 && plan.missingIndexes.length === 0) return null;
  return (
    <div className="px-3 py-1 border-b border-border bg-bg-secondary shrink-0 max-h-28 overflow-auto text-[10px] space-y-0.5">
      {hotspots.length > 0 && (
        <div className="flex items-center gap-1.5 flex-wrap">
          <span className="text-text-muted">Most expensive:</span>
          {hotspots.map((n, i) => (
            <button
              key={n.id}
              onClick={() => onPick(n.id)}
              className="flex items-center gap-1 px-1.5 py-px rounded bg-error/10 border border-error/30 text-text-primary hover:bg-error/20 cursor-pointer"
            >
              <span className="font-bold text-error">#{i + 1}</span>
              <span>{n.type}</span>
              {n.relation && <span className="text-accent">{n.relation}</span>}
              <span className="text-error font-semibold">{Math.round((n.selfCost / totalCost) * 100)}%</span>
            </button>
          ))}
        </div>
      )}
      {plan.warnings.map((w, i) => (
        <div key={`w${i}`} className="flex items-start gap-1.5 text-warning">
          <AlertIcon size={11} className="shrink-0 mt-px" />
          <span className="break-all">{w}</span>
        </div>
      ))}
      {plan.missingIndexes.map((mi, i) => (
        <div key={`m${i}`} className="flex items-start gap-1.5 text-text-secondary">
          <AlertIcon size={11} className="shrink-0 mt-px text-warning" />
          <span className="break-all">
            <span className="text-warning">Missing index</span>
            <span className="text-text-muted"> (impact {mi.impact.toFixed(1)}%)</span> on{" "}
            <span className="text-accent">{mi.table}</span>
            {mi.equality.length > 0 && <> · equality: {mi.equality.join(", ")}</>}
            {mi.inequality.length > 0 && <> · inequality: {mi.inequality.join(", ")}</>}
            {mi.include.length > 0 && <> · include: {mi.include.join(", ")}</>}
          </span>
        </div>
      ))}
    </div>
  );
});

// ==================== Main component ====================

export const PlanViewer = memo(function PlanViewer({
  plan,
  engine,
  isLoading,
  onCancel,
  isCancelling = false,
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

  if (isLoading) {
    return (
      <div className="h-full flex items-center justify-center gap-3">
        <div className="w-4 h-4 border-2 border-accent border-t-transparent rounded-full animate-spin" />
        <span className="text-text-secondary text-xs">Generating execution plan...</span>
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
