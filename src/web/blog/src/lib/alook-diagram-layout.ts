"use client";

import { useLayoutEffect, useState, type RefObject } from "react";

export type AlookDiagramEdgeSpec = {
  from: string;
  to: string;
  fromSide?: "right" | "bottom" | "left" | "top";
  toSide?: "left" | "top" | "right" | "bottom";
  label?: string;
  tone?: "muted" | "primary";
  dashed?: boolean;
  loopBottom?: number;
};

type ComputedDiagramEdge = {
  key: string;
  d: string;
  tone: "muted" | "primary";
  dashed: boolean;
  label?: { text: string; x: number; y: number; width: number };
};

type ComputedDiagramLayout = {
  width: number;
  height: number;
  edges: ComputedDiagramEdge[];
};

function anchorOf(
  rect: DOMRect,
  origin: DOMRect,
  side: "left" | "right" | "top" | "bottom",
) {
  const left = rect.left - origin.left;
  const top = rect.top - origin.top;
  switch (side) {
    case "left":
      return { x: left, y: top + rect.height / 2 };
    case "right":
      return { x: left + rect.width, y: top + rect.height / 2 };
    case "top":
      return { x: left + rect.width / 2, y: top };
    case "bottom":
      return { x: left + rect.width / 2, y: top + rect.height };
  }
}

function roundedOrthogonalPath(points: readonly { x: number; y: number }[], radius = 8) {
  if (points.length < 2) return "";
  let d = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const next = points[i + 1];
    const dx1 = curr.x - prev.x;
    const dy1 = curr.y - prev.y;
    const dx2 = next.x - curr.x;
    const dy2 = next.y - curr.y;
    const len1 = Math.hypot(dx1, dy1);
    const len2 = Math.hypot(dx2, dy2);
    if (len1 < 0.5 || len2 < 0.5) continue;
    const r = Math.min(radius, len1 / 2, len2 / 2);
    const p1x = curr.x - (dx1 / len1) * r;
    const p1y = curr.y - (dy1 / len1) * r;
    const p2x = curr.x + (dx2 / len2) * r;
    const p2y = curr.y + (dy2 / len2) * r;
    d += ` L ${p1x.toFixed(1)} ${p1y.toFixed(1)} Q ${curr.x.toFixed(1)} ${curr.y.toFixed(1)} ${p2x.toFixed(1)} ${p2y.toFixed(1)}`;
  }
  const last = points[points.length - 1];
  d += ` L ${last.x.toFixed(1)} ${last.y.toFixed(1)}`;
  return d;
}

export function useAlookDiagramLayout(
  stageRef: RefObject<HTMLDivElement | null>,
  columns: readonly unknown[],
  edges: readonly AlookDiagramEdgeSpec[],
): ComputedDiagramLayout {
  const [computed, setComputed] = useState<ComputedDiagramLayout>({
    width: 0,
    height: 0,
    edges: [],
  });

  useLayoutEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

    const measure = () => {
      const origin = stage.getBoundingClientRect();
      if (origin.width <= 0 || origin.height <= 0) return;

      const rects = new Map<string, DOMRect>();
      stage.querySelectorAll<HTMLElement>("[data-diagram-node]").forEach((el) => {
        const id = el.dataset.diagramNode;
        if (id) rects.set(id, el.getBoundingClientRect());
      });

      const nextEdges: ComputedDiagramEdge[] = [];
      const pad = 6;

      for (let i = 0; i < edges.length; i++) {
        const edge = edges[i];
        const fromRect = rects.get(edge.from);
        const toRect = rects.get(edge.to);
        if (!fromRect || !toRect) continue;

        const fromSide = edge.fromSide ?? "right";
        const toSide = edge.toSide ?? "left";
        const a = anchorOf(fromRect, origin, fromSide);
        const b = anchorOf(toRect, origin, toSide);
        const isShortVertical =
          fromSide === "bottom" && toSide === "top" && b.y - a.y < 32;
        const edgePad = isShortVertical ? 3 : pad;

        const sx =
          fromSide === "right" ? a.x + edgePad : fromSide === "left" ? a.x - edgePad : a.x;
        const sy =
          fromSide === "bottom" ? a.y + edgePad : fromSide === "top" ? a.y - edgePad : a.y;
        const ex =
          toSide === "left" ? b.x - edgePad - 2 : toSide === "right" ? b.x + edgePad + 2 : b.x;
        const ey =
          toSide === "top" ? b.y - edgePad - 2 : toSide === "bottom" ? b.y + edgePad + 2 : b.y;

        let points: { x: number; y: number }[];
        let labelPos: { x: number; y: number } | undefined;

        if (edge.loopBottom) {
          const bottomY = Math.max(sy, ey) + edge.loopBottom;
          points = [
            { x: sx, y: sy },
            { x: sx, y: bottomY },
            { x: ex, y: bottomY },
            { x: ex, y: ey },
          ];
          labelPos = { x: (sx + ex) / 2, y: bottomY };
        } else if (
          (fromSide === "right" && toSide === "left") ||
          (fromSide === "left" && toSide === "right")
        ) {
          if (Math.abs(sy - ey) < 2) {
            points = [
              { x: sx, y: sy },
              { x: ex, y: ey },
            ];
            labelPos = { x: (sx + ex) / 2, y: sy - 10 };
          } else {
            const midX = sx + (ex - sx) / 2;
            points = [
              { x: sx, y: sy },
              { x: midX, y: sy },
              { x: midX, y: ey },
              { x: ex, y: ey },
            ];
            labelPos = { x: midX, y: (sy + ey) / 2 };
          }
        } else if (fromSide === "bottom" && toSide === "top") {
          if (Math.abs(sx - ex) < 2) {
            points = [
              { x: sx, y: sy },
              { x: ex, y: ey },
            ];
            labelPos = { x: sx + 8, y: (sy + ey) / 2 };
          } else {
            const midY = sy + (ey - sy) / 2;
            points = [
              { x: sx, y: sy },
              { x: sx, y: midY },
              { x: ex, y: midY },
              { x: ex, y: ey },
            ];
            labelPos = { x: (sx + ex) / 2, y: midY };
          }
        } else {
          points = [
            { x: sx, y: sy },
            { x: ex, y: sy },
            { x: ex, y: ey },
          ];
          labelPos = { x: (sx + ex) / 2, y: sy - 10 };
        }

        nextEdges.push({
          key: `${edge.from}-${edge.to}-${i}`,
          d: roundedOrthogonalPath(points),
          tone: edge.tone ?? "muted",
          dashed: Boolean(edge.dashed),
          label:
            edge.label && labelPos
              ? {
                  text: edge.label,
                  x: labelPos.x,
                  y: labelPos.y,
                  width: edge.label.length * 7 + 16,
                }
              : undefined,
        });
      }

      setComputed({
        width: origin.width,
        height: origin.height,
        edges: nextEdges,
      });
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(stage);
    return () => ro.disconnect();
  }, [stageRef, columns, edges]);

  return computed;
}
