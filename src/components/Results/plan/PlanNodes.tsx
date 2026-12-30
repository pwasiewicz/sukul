// Elementy grafu planu: strzalki, karta wezla, szczegoly, pasek wskazowek.

import { Fragment, memo } from "react";
import { flowRows, type LayoutNode, NODE_H, NODE_W } from "./planLayout";
import type { ParsedPlan, PlanNode } from "./planModel";
import { arrowStroke, arrowWidth, CAT, categorizeOp, formatCost, formatNumber } from "./planStyle";
import { AlertIcon } from "../../ui/Icons";

export function collectArrows(parent: LayoutNode, maxRows: number): React.ReactNode[] {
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

export const NodeCard = memo(function NodeCard({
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

export function NodeDetail({ node, totalCost }: { node: PlanNode; totalCost: number }) {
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

export const Insights = memo(function Insights({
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
