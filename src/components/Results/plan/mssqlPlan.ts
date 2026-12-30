// Plan SQL Servera (STATISTICS XML) → ParsedPlan.

import { finalize, type MissingIndex, mkNode, num, type ParsedPlan, type PlanNode } from "./planModel";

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

export function parseMssqlPlan(xml: string): ParsedPlan[] | null {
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
