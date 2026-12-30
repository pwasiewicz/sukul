// Plan PostgreSQL (EXPLAIN FORMAT JSON) → ParsedPlan.

import { finalize, mkNode, num, type ParsedPlan, type PlanNode } from "./planModel";

export function parsePgPlan(json: string): ParsedPlan[] | null {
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
