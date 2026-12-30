// Rozmieszczenie wezlow planu na plaszczyznie.

import type { PlanNode } from "./planModel";

export const NODE_W = 200;
export const NODE_H = 68;
const H_GAP = 64;
const V_GAP = 16;
export const PAD = 24;

export interface LayoutNode {
  node: PlanNode;
  x: number;
  y: number;
  children: LayoutNode[];
}

export function layoutTree(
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

export function getBounds(layout: LayoutNode): { maxX: number; maxY: number } {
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
export function flowRows(node: PlanNode): number {
  return node.actualRows ?? node.rows;
}

export function getMaxRows(node: PlanNode): number {
  let max = flowRows(node);
  for (const child of node.children) max = Math.max(max, getMaxRows(child));
  return max;
}

export function flattenNodes(layout: LayoutNode): LayoutNode[] {
  const result: LayoutNode[] = [layout];
  for (const child of layout.children) result.push(...flattenNodes(child));
  return result;
}
