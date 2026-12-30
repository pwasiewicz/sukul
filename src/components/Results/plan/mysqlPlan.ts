// Plan MySQL (EXPLAIN FORMAT=JSON) → ParsedPlan.

import { finalize, mkNode, num, type ParsedPlan, type PlanNode } from "./planModel";

export function parseMysqlPlan(json: string): ParsedPlan[] | null {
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
