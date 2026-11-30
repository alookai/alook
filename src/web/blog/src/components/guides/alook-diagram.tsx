"use client";

import { useId, useLayoutEffect, useRef, useState } from "react";
import tn from "@/components/brand/technostalgia.module.css";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import s from "./alook-diagram.module.css";

type AlookDiagramNodeTone =
  | "default"
  | "primary"
  | "recessed"
  | "plastic"
  | "screen"
  | "orange"
  | "success"
  | "danger";

type AlookDiagramNode = {
  id: string;
  label: string;
  sublabel?: string;
  tone?: AlookDiagramNodeTone;
  kbd?: string;
  badge?: string;
  badgeVariant?: "default" | "secondary" | "destructive" | "outline";
  dot?: "blue" | "orange" | "sage" | "rose" | "light";
  strike?: boolean;
};

type AlookDiagramColumn = {
  id: string;
  label?: string;
  width?: string;
  items: readonly AlookDiagramNode[];
};

type AlookDiagramEdge = {
  from: string;
  to: string;
  fromSide?: "right" | "bottom" | "left" | "top";
  toSide?: "left" | "top" | "right" | "bottom";
  label?: string;
  tone?: "muted" | "primary";
  dashed?: boolean;
  loopBottom?: number;
};

type AlookDiagramProps = {
  ariaLabel: string;
  columns: readonly AlookDiagramColumn[];
  edges: readonly AlookDiagramEdge[];
  footer?: string;
  bottomClearance?: number;
  mode?: "light" | "dark";
  className?: string;
};

type ComputedEdge = {
  key: string;
  d: string;
  tone: "muted" | "primary";
  dashed: boolean;
  label?: { text: string; x: number; y: number; width: number };
};

const TONE_CLASS: Record<AlookDiagramNodeTone, string | undefined> = {
  default: undefined,
  primary: s.nodePrimary,
  recessed: s.nodeRecessed,
  plastic: s.nodePlastic,
  screen: s.nodeScreen,
  orange: s.nodeOrange,
  success: s.nodeSuccess,
  danger: s.nodeDanger,
};

const DOT_CLASS = {
  blue: s.dotBlue,
  orange: s.dotOrange,
  sage: s.dotSage,
  rose: s.dotRose,
  light: s.dotLight,
} as const;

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

export function AlookDiagram({
  ariaLabel,
  columns,
  edges,
  footer,
  bottomClearance = 0,
  mode,
  className,
}: AlookDiagramProps) {
  const uid = useId().replace(/:/g, "");
  const stageRef = useRef<HTMLDivElement>(null);
  const [computed, setComputed] = useState<{
    width: number;
    height: number;
    edges: ComputedEdge[];
  }>({ width: 0, height: 0, edges: [] });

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

      const nextEdges: ComputedEdge[] = [];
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
        } else if (fromSide === "right" && toSide === "left") {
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
  }, [columns, edges]);

  const templateColumns = columns
    .map((col) => col.width ?? "minmax(0, 1fr)")
    .join(" ");

  return (
    <figure
      data-guide-demo="diagram"
      data-testid="alook-diagram"
      aria-label={ariaLabel}
      className={cn("my-8", className)}
    >
      <div
        data-tn-mode={mode}
        className={cn(tn.theme, s.frame)}
      >
        <div
          ref={stageRef}
          className={s.stage}
          style={bottomClearance > 0 ? { paddingBottom: bottomClearance } : undefined}
        >
          <svg
            aria-hidden="true"
            className={s.svgLayer}
            width={computed.width || undefined}
            height={computed.height || undefined}
            viewBox={
              computed.width > 0 && computed.height > 0
                ? `0 0 ${computed.width} ${computed.height}`
                : undefined
            }
          >
            <defs>
              <marker
                id={`arrow-muted-${uid}`}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="7"
                markerHeight="7"
                markerUnits="userSpaceOnUse"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--tn-muted)" />
              </marker>
              <marker
                id={`arrow-primary-${uid}`}
                viewBox="0 0 10 10"
                refX="8"
                refY="5"
                markerWidth="7.5"
                markerHeight="7.5"
                markerUnits="userSpaceOnUse"
                orient="auto-start-reverse"
              >
                <path d="M 1 1.5 L 9 5 L 1 8.5 z" fill="var(--tn-blue)" />
              </marker>
            </defs>
            {computed.edges.map((edge) => (
              <g key={edge.key}>
                <path
                  d={edge.d}
                  className={cn(
                    s.edgePath,
                    edge.tone === "primary" && s.edgePrimary,
                    edge.dashed && s.edgeDashed,
                  )}
                  markerEnd={`url(#arrow-${edge.tone}-${uid})`}
                />
                {edge.label ? (
                  <g>
                    <rect
                      x={edge.label.x - edge.label.width / 2}
                      y={edge.label.y - 10}
                      width={edge.label.width}
                      height={20}
                      rx={10}
                      className={s.edgeLabelBg}
                    />
                    <text
                      x={edge.label.x}
                      y={edge.label.y + 4}
                      textAnchor="middle"
                      className={s.edgeLabelText}
                    >
                      {edge.label.text}
                    </text>
                  </g>
                ) : null}
              </g>
            ))}
          </svg>

          <div
            className={s.columns}
            style={{ gridTemplateColumns: templateColumns }}
          >
            {columns.map((col) => {
              const hasInternalVerticalEdge = edges.some(
                (e) =>
                  e.fromSide === "bottom" &&
                  e.toSide === "top" &&
                  col.items.some((n) => n.id === e.from) &&
                  col.items.some((n) => n.id === e.to),
              );
              return (
              <div key={col.id} className={s.column}>
                {col.label ? <p className={s.colLabel}>{col.label}</p> : null}
                <div className={cn(s.colItems, hasInternalVerticalEdge && s.colItemsSpacious)}>
                  {col.items.map((item) => (
                    <Card
                      key={item.id}
                      size="sm"
                      data-diagram-node={item.id}
                      className={cn(s.node, TONE_CLASS[item.tone ?? "default"])}
                    >
                      <div className={s.nodeRow}>
                        {item.kbd ? <Kbd>{item.kbd}</Kbd> : null}
                        {item.dot ? (
                          <span
                            aria-hidden="true"
                            className={cn(s.dot, DOT_CLASS[item.dot])}
                          />
                        ) : null}
                        <div className={s.nodeBody}>
                          <div className={s.nodeHead}>
                            <p
                              className={cn(
                                s.nodeTitle,
                                item.strike && "line-through decoration-current/50",
                              )}
                            >
                              {item.label}
                            </p>
                            {item.badge ? (
                              <Badge variant={item.badgeVariant ?? "secondary"}>
                                {item.badge}
                              </Badge>
                            ) : null}
                          </div>
                          {item.sublabel ? (
                            <p className={s.nodeSub}>{item.sublabel}</p>
                          ) : null}
                        </div>
                      </div>
                    </Card>
                  ))}
                </div>
              </div>
              );
            })}
          </div>
        </div>
      </div>
      {footer ? <figcaption className={s.footer}>{footer}</figcaption> : null}
    </figure>
  );
}
