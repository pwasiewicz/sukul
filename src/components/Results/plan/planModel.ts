// Model planu wspolny dla silnikow: wezel, brakujace indeksy, koszt wlasny.

import { formatNumber } from "./planStyle";

export interface PlanNode {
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

export interface MissingIndex {
  impact: number;
  table: string;
  equality: string[];
  inequality: string[];
  include: string[];
}

export interface ParsedPlan {
  /** Tekst instrukcji (MSSQL) albo "Statement N" — do wyboru przy wielu planach */
  label: string;
  root: PlanNode;
  missingIndexes: MissingIndex[];
  warnings: string[];
}

export function mkNode(p: Partial<PlanNode> & { type: string }): PlanNode {
  return { id: 0, cost: 0, selfCost: 0, rows: 0, warnings: [], children: [], extra: {}, ...p };
}

export function num(v: unknown): number {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
}

/**
 * Nadaje id i liczy koszt wlasny. `cumulative` = koszt wezla zawiera koszt dzieci
 * (PG Total Cost, MSSQL EstimatedTotalSubtreeCost). Dokleja ostrzezenie o zlym
 * oszacowaniu wierszy, gdy plan zawiera dane rzeczywiste.
 */
export function finalize(root: PlanNode, cumulative: boolean): PlanNode {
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
