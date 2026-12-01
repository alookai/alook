"use client";

import { useId, useRef } from "react";
import tn from "@/components/brand/technostalgia.module.css";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { Kbd } from "@/components/ui/kbd";
import { cn } from "@/lib/utils";
import {
  ALOOK_DIAGRAM_DESIGN_WIDTH,
  useAlookDiagramLayout,
  type AlookDiagramEdgeSpec,
} from "../../lib/alook-diagram-layout";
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

type AlookDiagramEdge = AlookDiagramEdgeSpec;

type AlookDiagramProps = {
  ariaLabel: string;
  columns: readonly AlookDiagramColumn[];
  edges: readonly AlookDiagramEdge[];
  footer?: string;
  bottomClearance?: number;
  mode?: "light" | "dark";
  className?: string;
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
  const viewportRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const computed = useAlookDiagramLayout(viewportRef, stageRef, columns, edges);
  const { scale } = computed;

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
          ref={viewportRef}
          className={s.viewport}
          data-diagram-scale={scale < 1 ? scale.toFixed(3) : "1"}
          style={
            scale < 1 && computed.height > 0
              ? { height: Math.ceil(computed.height * scale) }
              : undefined
          }
        >
          <div
            ref={stageRef}
            className={s.stage}
            style={{
              ...(bottomClearance > 0 ? { paddingBottom: bottomClearance } : undefined),
              ...(scale < 1
                ? {
                    width: ALOOK_DIAGRAM_DESIGN_WIDTH,
                    transform: `scale(${scale})`,
                    transformOrigin: "top left",
                  }
                : undefined),
            }}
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
      </div>
      {footer ? <figcaption className={s.footer}>{footer}</figcaption> : null}
    </figure>
  );
}
