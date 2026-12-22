"use client";

import { motion, useReducedMotion } from "motion/react";
import { BOT_WEBHOOK_PROVIDER_META, type BotWebhookProvider } from "@alook/shared";
import { AgentAvatar } from "@/components/avatar";
import { WebhookProviderIcon } from "@/components/community/bots/webhook-provider-icon";
import {
  ArrowRight,
  CircleAlert,
  CircleCheck,
  CircleDot,
  Hash,
} from "@/components/icons/lucide";
import { cn } from "@/lib/utils";
import type { TriggerExternalStatus, TriggerFlowStage } from "./trigger-flow-demo";

type ExternalData = TriggerFlowStage["external"];

const isPositive = (s: TriggerExternalStatus) => s === "passing" || s === "merged";
const isFailure = (s: TriggerExternalStatus) => s === "failing" || s === "alert";

const GREEN_TONE = {
  solid: "bg-[#1f883d] text-white dark:bg-[#238636]",
  soft: "bg-emerald-500/15 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300",
};
const RED_TONE = {
  solid: "bg-[#cf222e] text-white dark:bg-[#da3633]",
  soft: "bg-red-500/15 text-red-700 dark:bg-red-500/20 dark:text-red-300",
};
const STATUS_TONES = {
  open: { ...GREEN_TONE, Icon: CircleDot },
  passing: { ...GREEN_TONE, Icon: CircleCheck },
  failing: { ...RED_TONE, Icon: CircleAlert },
  alert: { ...RED_TONE, Icon: CircleAlert },
  merged: {
    solid: "bg-[#8250df] text-white dark:bg-[#8957e5]",
    soft: "bg-purple-500/15 text-purple-700 dark:bg-purple-500/20 dark:text-purple-300",
    Icon: CircleCheck,
  },
  info: {
    solid: "bg-[#636c76] text-white",
    soft: "bg-zinc-500/15 text-zinc-700 dark:bg-zinc-500/25 dark:text-zinc-300",
    Icon: CircleDot,
  },
} satisfies Record<TriggerExternalStatus, { solid: string; soft: string; Icon: typeof CircleDot }>;

type StatusTone = (typeof STATUS_TONES)[TriggerExternalStatus];

interface SurfaceSpec {
  ariaLabel?: string;
  surface: string;
  border?: string;
  writeback?: string;
  topAccent?: string;
  bar?: string;
  iconStyle?: "default" | "vercel" | "linear" | "boxed-12" | "boxed-15" | "traffic-lights";
  showBrand?: boolean;
  brandClass?: string;
  workspaceFallback?: string;
  workspaceClass?: string;
  badge?:
    | { kind: "number"; fallback?: string; cls: string }
    | { kind: "label"; fallback: string; cls: string }
    | { kind: "status"; extra: string; match: "positive" | "failure"; on: string; off: string }
    | { kind: "status-soft" };
  isBrand?: boolean;
  accentText?: string;
  titleExtra?: string;
  detailTone?: string;
  log?: { box: string; first?: string; rest?: string; terminal?: boolean };
  metrics?: { layout: "pills" | "grid" | "list"; box?: string; label?: string };
  checks?: { layout: "pipeline" | "rows"; box?: string; row?: string; pass?: string; fail?: string; dur?: string };
  metaClass?: string;
  reply?: { kind: "github" | "linear" | "slack" | "plain" | "inline"; box?: string; author?: string };
}

const DEFAULT_RING = "border-[#d0d7de] dark:border-[#30363d]";
const WRITEBACK_RING = "border-[#8250df]/75 dark:border-[#a371f7]";
const EMERALD_RING = "border-emerald-500/70";
const EMERALD_REPLY: NonNullable<SurfaceSpec["reply"]> = {
  kind: "inline",
  box: "border-emerald-500/35 bg-emerald-500/10 px-2.5 py-2",
};

function brandSurface(opts: {
  bar: string;
  accent: string;
  surface: string;
  border: string;
  darkOnly?: boolean;
}): SurfaceSpec {
  const box = opts.darkOnly
    ? "divide-[#262626] border-[#262626] bg-[#171717]"
    : "divide-border/70 border-border/70 bg-black/2 dark:bg-white/3";
  return {
    isBrand: true,
    surface: opts.surface,
    border: opts.border,
    bar: cn("border-b", opts.bar),
    showBrand: true,
    brandClass: "shrink-0 font-semibold",
    workspaceClass: "font-mono text-[11px] opacity-70",
    badge: { kind: "number", cls: "text-[10px] opacity-75" },
    accentText: opts.accent,
    detailTone: opts.darkOnly ? "text-[#a1a1aa]" : "opacity-75",
    metrics: { layout: "list", box, label: "opacity-70" },
    checks: { layout: "rows", box: cn("divide-y text-[11px]", box), pass: "text-emerald-500", fail: "text-red-500", dur: "opacity-65" },
    reply: opts.darkOnly
      ? { kind: "inline", box: "border-[#38bdf8]/40 bg-[#38bdf8]/10 px-2.5 py-2 text-[#e0f2fe]" }
      : EMERALD_REPLY,
  };
}

const FEISHU_LARK = brandSurface({
  bar: "bg-[#eef6ff] text-[#1d2129] border-[#cde2ff] dark:bg-[#101c2e] dark:text-[#f2f3f5] dark:border-[#1f3454]",
  accent: "text-[#3370ff] dark:text-[#6698ff]",
  surface: "bg-white text-[#1d2129] dark:bg-[#11151d] dark:text-[#f2f3f5]",
  border: "border-[#cde2ff] dark:border-[#1f3454]",
});

const SURFACES: Record<BotWebhookProvider, SurfaceSpec> = {
  github: {
    surface: "bg-white text-[#1f2328] dark:bg-[#0d1117] dark:text-[#e6edf3]",
    writeback: WRITEBACK_RING,
    titleExtra: "text-[14px]",
    detailTone: "text-[#57606a] dark:text-[#8b949e]",
    metaClass:
      "overflow-x-auto thin-scrollbar rounded-md border border-[#d0d7de] bg-[#f6f8fa] px-2.5 py-1.5 font-mono text-[11px] dark:border-[#30363d] dark:bg-[#161b22]",
    checks: {
      layout: "rows",
      box: "overflow-hidden border-[#d0d7de] divide-y divide-[#d8dee4] dark:border-[#30363d] dark:divide-[#21262d]",
      row: "bg-[#f6f8fa]/70 text-[11px] dark:bg-[#161b22]",
      pass: "text-[#1a7f37] dark:text-[#3fb950]",
      fail: "text-[#cf222e] dark:text-[#f85149]",
      dur: "text-[#636c76] dark:text-[#8b949e]",
    },
    log: { box: "border-transparent bg-[#0d1117] text-[#e6edf3] dark:border-[#30363d]", first: "text-[#ff7b72]", rest: "text-[#c9d1d9]" },
    reply: { kind: "github" },
  },
  linear: {
    surface: "bg-[#101116] text-[#f4f5f8]",
    border: "border-[#262834]",
    writeback: "border-[#5e6ad2]",
    bar: "border-b border-[#222430] bg-[#14161e]",
    iconStyle: "linear",
    workspaceFallback: "Mossnote",
    workspaceClass: "text-[#8a8f98]",
    badge: { kind: "label", fallback: "Cycle 14", cls: "rounded border-[#2c2f3e] bg-[#1a1c26] px-1.5 text-[#a5abbd]" },
    titleExtra: "text-[14px] text-[#f7f8fa]",
    detailTone: "text-[#9ca2b2]",
    metrics: { layout: "pills" },
    reply: { kind: "linear" },
  },
  sentry: {
    surface: "bg-white text-[#1f192b] dark:bg-[#17131f] dark:text-[#f2eef9]",
    border: "border-[#dcd6e6] dark:border-[#322945]",
    bar: "bg-[#2b2240] text-white",
    iconStyle: "boxed-12",
    showBrand: true,
    workspaceFallback: "mossnote-web",
    workspaceClass: "font-mono text-[11px] text-white/70",
    badge: { kind: "status", extra: "font-semibold uppercase", match: "positive", on: "bg-emerald-500/25 text-emerald-200", off: "bg-red-500/30 text-red-200" },
    detailTone: "text-[#5c536e] dark:text-[#a69cb8]",
    metrics: {
      layout: "grid",
      box: "grid-cols-3 border-[#e5dfef] bg-[#faf8fd] dark:border-[#322945] dark:bg-[#211b2e]",
      label: "uppercase tracking-wide text-[#7a6f8f] dark:text-[#9c90b5]",
    },
    log: { box: "border-[#e5dfef] bg-[#1a1526] text-[#e8e3f5] dark:border-[#322945]", first: "text-[#ff8f8f]", rest: "text-[#bfb4db]" },
    reply: EMERALD_REPLY,
  },
  stripe: {
    surface: "bg-white text-[#1a1f36] dark:bg-[#111420] dark:text-[#f6f9fc]",
    border: "border-[#e3e8ee] dark:border-[#2a314a]",
    writeback: "border-[#635bff]",
    bar: "border-b border-[#e3e8ee] bg-[#f7fafc] dark:border-[#2a314a] dark:bg-[#161b2c]",
    showBrand: true,
    brandClass: "font-semibold text-[#635bff] dark:text-[#8f89ff]",
    workspaceFallback: "Payments",
    workspaceClass: "text-[#697386] dark:text-[#98a3b8]",
    badge: { kind: "number", fallback: "Live", cls: "text-[10px] text-[#697386] dark:text-[#98a3b8]" },
    detailTone: "text-[#4f566b] dark:text-[#9aa5b8]",
    metrics: { layout: "list", box: "divide-[#e3e8ee] border-[#e3e8ee] dark:divide-[#2a314a] dark:border-[#2a314a]", label: "text-[#697386] dark:text-[#98a3b8]" },
    reply: { kind: "inline", box: "border-[#635bff]/35 bg-[#635bff]/8 px-2.5 py-2", author: "text-[#635bff] dark:text-[#a5a0ff]" },
  },
  vercel: {
    surface: "bg-white text-[#111111] dark:bg-[#0a0a0a] dark:text-[#ededed]",
    border: "border-[#eaeaea] dark:border-[#2a2a2a]",
    writeback: "border-emerald-500/75",
    bar: "border-b border-[#eaeaea] bg-[#fafafa] dark:border-[#262626] dark:bg-[#111111]",
    iconStyle: "vercel",
    workspaceFallback: "mossnote / web",
    workspaceClass: "font-medium",
    badge: { kind: "label", fallback: "Preview", cls: "rounded-full border-[#eaeaea] px-2 font-medium text-[#666] dark:border-[#333] dark:text-[#a1a1a1]" },
    detailTone: "text-[#666] dark:text-[#a1a1a1]",
    log: { box: "border-transparent bg-[#0a0a0a] text-[#ededed] dark:border-[#262626]", first: "text-[#ff6166]", rest: "text-[#a1a1a1]" },
    metaClass:
      "mt-auto truncate rounded-md border border-[#eaeaea] bg-[#fafafa] px-2.5 py-1.5 font-mono text-[11px] text-[#0070f3] dark:border-[#262626] dark:bg-[#141414] dark:text-[#52a8ff]",
  },
  gitlab: {
    surface: "bg-white text-[#1f1e24] dark:bg-[#18171d] dark:text-[#ececef]",
    writeback: WRITEBACK_RING,
    topAccent: "h-1 bg-[#fc6d26]",
    bar: "border-b border-[#dcdcde] bg-[#fbfafd] dark:border-[#2f2d38] dark:bg-[#1f1e26]",
    workspaceFallback: "mossnote / core",
    workspaceClass: "font-semibold",
    badge: { kind: "number", fallback: "!142", cls: "text-[11px] font-medium text-[#737278] dark:text-[#a4a3a8]" },
    detailTone: "text-[#626168] dark:text-[#a4a3a8]",
    checks: { layout: "pipeline" },
    reply: { kind: "inline", box: "border-[#1f75cb]/35 bg-[#e9f3fc]/60 px-2.5 py-2 dark:bg-[#1f75cb]/15" },
  },
  slack: {
    surface: "bg-white text-[#1d1c1d] dark:bg-[#1a1d21] dark:text-[#d1d2d3]",
    border: "border-[#dcdcdc] dark:border-[#35373b]",
    writeback: "border-[#1264a3]",
    reply: { kind: "slack" },
  },
  grafana: {
    surface: "bg-[#111217] text-[#ccccdc]",
    border: "border-[#262933]",
    bar: "border-b border-[#242731] bg-[#181b1f]",
    showBrand: true,
    brandClass: "font-semibold text-white",
    workspaceFallback: "Alerting",
    workspaceClass: "font-mono text-[11px] text-[#8e93a2]",
    badge: { kind: "status", extra: "font-bold uppercase", match: "positive", on: "bg-emerald-500/20 text-emerald-300", off: "bg-red-500/25 text-red-300" },
    titleExtra: "text-[13px] text-white",
    detailTone: "text-[#9fa4b5]",
    reply: { kind: "plain", box: "border-emerald-500/35 bg-emerald-500/10 text-xs text-emerald-200" },
  },
  datadog: {
    surface: "bg-white text-[#1e1a24] dark:bg-[#14121a] dark:text-[#f2eff7]",
    border: "border-[#dcd5e8] dark:border-[#312942]",
    bar: "bg-[#632ca6] text-white",
    iconStyle: "boxed-15",
    showBrand: true,
    workspaceFallback: "Monitors",
    workspaceClass: "font-mono text-[11px] text-white/75",
    badge: { kind: "status", extra: "font-bold uppercase", match: "positive", on: "bg-emerald-400/25 text-emerald-100", off: "bg-red-500/40 text-white" },
    detailTone: "text-[#5c5468] dark:text-[#a89eb8]",
    metrics: {
      layout: "grid",
      box: "grid-cols-2 border-[#e6dff0] bg-[#faf8fd] dark:border-[#312942] dark:bg-[#1c1826]",
      label: "text-[#786e8a] dark:text-[#9c90b5]",
    },
    reply: { kind: "inline", box: "border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1.5" },
  },
  n8n: {
    surface: "bg-white text-[#1f1b24] dark:bg-[#17151c] dark:text-[#f2f0f5]",
    border: "border-[#e4dfe9] dark:border-[#312d3a]",
    writeback: "border-[#ea4b71]",
    bar: "border-b border-[#e4dfe9] bg-[#fdfafc] dark:border-[#312d3a] dark:bg-[#1e1b24]",
    showBrand: true,
    workspaceFallback: "Workflow",
    workspaceClass: "text-[#746d7e] dark:text-[#a29aad]",
    badge: { kind: "status-soft" },
    detailTone: "text-[#645d6e] dark:text-[#a29aad]",
    reply: { kind: "inline", box: "border-[#ea4b71]/35 bg-[#ea4b71]/8 px-2.5 py-1.5" },
  },
  generic: {
    ariaLabel: "Custom app terminal",
    surface: "bg-[#0d1117] text-[#e6edf3]",
    border: "border-[#30363d]",
    writeback: "border-emerald-500/75",
    bar: "border-b border-[#21262d] bg-[#161b22]",
    iconStyle: "traffic-lights",
    workspaceFallback: "zsh · gpu-train-01",
    workspaceClass: "font-mono text-[11px] text-[#8b949e]",
    badge: { kind: "status", extra: "font-semibold", match: "failure", on: "bg-red-500/25 text-red-300", off: "bg-emerald-500/20 text-emerald-300" },
    titleExtra: "text-[13px] text-white",
    detailTone: "text-[#8b949e]",
    log: { box: "border-[#21262d] bg-[#010409]", terminal: true },
    reply: { kind: "plain", box: "border-emerald-500/35 bg-emerald-500/12 font-mono text-[11px] text-emerald-200" },
  },
  telegram: brandSurface({
    bar: "bg-[#f0f9ff] text-[#0c4a6e] border-[#bae6fd] dark:bg-[#0c1d2b] dark:text-[#e0f2fe] dark:border-[#1e3a52]",
    accent: "text-[#26a5e4]",
    surface: "bg-white text-[#0f172a] dark:bg-[#0e1621] dark:text-[#f1f5f9]",
    border: "border-[#bae6fd] dark:border-[#1e3a52]",
  }),
  feishu: FEISHU_LARK,
  lark: FEISHU_LARK,
  wechat: brandSurface({
    bar: "bg-[#f2fbf5] text-[#14331f] border-[#c8eed5] dark:bg-[#0f2216] dark:text-[#ecfdf3] dark:border-[#1f442d]",
    accent: "text-[#07c160]",
    surface: "bg-white text-[#14331f] dark:bg-[#101713] dark:text-[#ecfdf3]",
    border: "border-[#c8eed5] dark:border-[#1f442d]",
  }),
  gmail: brandSurface({
    bar: "bg-[#fef2f2] text-[#7f1d1d] border-[#fecaca] dark:bg-[#2a1215] dark:text-[#fee2e2] dark:border-[#5c1d24]",
    accent: "text-[#ea4335] dark:text-[#f87171]",
    surface: "bg-white text-[#1f2328] dark:bg-[#141416] dark:text-[#f5f5f5]",
    border: "border-[#fecaca] dark:border-[#5c1d24]",
  }),
  openai: brandSurface({
    bar: "bg-[#fafafa] text-[#171717] border-[#e5e5e5] dark:bg-[#171717] dark:text-[#fafafa] dark:border-[#2e2e2e]",
    accent: "text-[#10a37f]",
    surface: "bg-white text-[#171717] dark:bg-[#111111] dark:text-[#f5f5f5]",
    border: "border-[#e5e5e5] dark:border-[#2e2e2e]",
  }),
  resend: brandSurface({
    bar: "bg-[#0a0a0a] text-[#fafafa] border-[#262626]",
    accent: "text-[#38bdf8]",
    surface: "bg-[#111111] text-[#f5f5f5]",
    border: "border-[#262626]",
    darkOnly: true,
  }),
  clerk: brandSurface({
    bar: "bg-[#f8f7ff] text-[#1c192b] border-[#e5e0ff] dark:bg-[#181526] dark:text-[#f5f3ff] dark:border-[#322b52]",
    accent: "text-[#6c47ff] dark:text-[#a68eff]",
    surface: "bg-white text-[#1c192b] dark:bg-[#12101c] dark:text-[#f5f3ff]",
    border: "border-[#e5e0ff] dark:border-[#322b52]",
  }),
  polar: brandSurface({
    bar: "bg-[#f5f9ff] text-[#0f172a] border-[#dbeafe] dark:bg-[#111827] dark:text-[#f8fafc] dark:border-[#1e3a5f]",
    accent: "text-[#0062ff] dark:text-[#60a5fa]",
    surface: "bg-white text-[#0f172a] dark:bg-[#0d111a] dark:text-[#f8fafc]",
    border: "border-[#dbeafe] dark:border-[#1e3a5f]",
  }),
  cloudflare: brandSurface({
    bar: "bg-[#fff8f1] text-[#1d1f21] border-[#fed7aa] dark:bg-[#1c1917] dark:text-[#fafafa] dark:border-[#432c19]",
    accent: "text-[#f38020]",
    surface: "bg-white text-[#1d1f21] dark:bg-[#141416] dark:text-[#f5f5f5]",
    border: "border-[#f0d9c2] dark:border-[#3d2b1d]",
  }),
};

const GITHUB_TABS = [
  { key: "issues", label: "Issues" },
  { key: "pulls", label: "Pull requests" },
  { key: "actions", label: "Actions" },
] as const;

type RenderCtx = {
  provider: BotWebhookProvider;
  label: string;
  spec: SurfaceSpec;
  ext: ExternalData;
  tone: StatusTone;
  isWritebackTarget: boolean;
};

function renderStatusPill(tone: StatusTone, label: string, className: string) {
  const StatusIcon = tone.Icon;
  return (
    <span className={cn("inline-flex shrink-0 items-center", className)}>
      <StatusIcon className="size-3 shrink-0" aria-hidden />
      <span>{label}</span>
    </span>
  );
}

function renderSurfaceHeader({ provider, label, spec, ext, tone }: RenderCtx) {
  if (provider === "github") {
    const parts = (ext.workspace ?? ext.header).split("/").map((p) => p.trim());
    return (
      <div className="border-b border-[#d0d7de] bg-[#f6f8fa] dark:border-[#30363d] dark:bg-[#010409]">
        <div className="flex items-center justify-between gap-2 px-3.5 pt-2.5 pb-1.5">
          <div className="flex min-w-0 items-center gap-2 text-xs">
            <WebhookProviderIcon provider="github" className="size-4.5 shrink-0 text-[#1f2328] dark:text-[#e6edf3]" />
            <span className="truncate">
              {parts.length >= 2 ? (
                <>
                  <span className="text-[#636c76] dark:text-[#8b949e]">{parts[0]}</span>
                  <span className="mx-1 text-[#636c76] dark:text-[#8b949e]">/</span>
                  <span className="font-semibold">{parts[1]}</span>
                </>
              ) : (
                <span className="font-semibold">{ext.workspace ?? label}</span>
              )}
            </span>
          </div>
          <span className="shrink-0 rounded-full border border-[#d0d7de] px-1.5 py-0.5 text-[10px] font-medium text-[#636c76] dark:border-[#30363d] dark:text-[#8b949e]">
            Public
          </span>
        </div>
        <div className="flex items-center gap-3.5 px-3.5 text-[11px] font-medium text-[#636c76] dark:text-[#8b949e]">
          {GITHUB_TABS.map((nav) => {
            const active = (ext.tab ?? "issues") === nav.key;
            return (
              <span
                key={nav.key}
                className={cn("relative py-1.5 whitespace-nowrap", active && "font-semibold text-[#1f2328] dark:text-[#e6edf3]")}
              >
                {nav.label}
                {active ? <span aria-hidden="true" className="absolute inset-x-0 bottom-0 h-0.5 rounded-full bg-[#fd8c73]" /> : null}
              </span>
            );
          })}
        </div>
      </div>
    );
  }
  if (provider === "slack") {
    return (
      <div className="flex items-center justify-between gap-2 border-b border-[#e8e8e8] px-3 py-2 text-xs dark:border-[#2e3136]">
        <span className="flex min-w-0 items-center gap-1 font-bold">
          <Hash className="size-3.5 shrink-0" aria-hidden />
          <span className="truncate">{ext.workspace ?? "vip-acme"}</span>
        </span>
        <span className={cn("shrink-0 rounded px-1.5 py-0.5 text-[10px] font-semibold", tone.soft)}>{ext.statusLabel}</span>
      </div>
    );
  }

  const iconStyle = spec.iconStyle ?? "default";
  const b = spec.badge;
  const rightNode =
    !b ? null
    : b.kind === "number" ? ((ext.number ?? b.fallback) ? <span className={cn("shrink-0 font-mono", b.cls)}>{ext.number ?? b.fallback}</span> : null)
    : b.kind === "label" ? <span className={cn("shrink-0 border py-0.5 text-[10px]", b.cls)}>{ext.labelTag ?? b.fallback}</span>
    : b.kind === "status-soft" ? <span className={cn("shrink-0 rounded-full px-2 py-0.5 text-[10px] font-semibold", tone.soft)}>{ext.statusLabel}</span>
    : (
      <span className={cn("shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px]", b.extra, (b.match === "positive" ? isPositive(ext.status) : isFailure(ext.status)) ? b.on : b.off)}>
        {ext.statusLabel}
      </span>
    );

  return (
    <div className={cn("flex items-center justify-between gap-2 px-3.5 py-2 text-xs", spec.bar)}>
      <div className={provider === "generic" ? "flex items-center gap-2" : "flex min-w-0 items-center gap-2"}>
        {iconStyle === "traffic-lights" ? (
          <span className="flex items-center gap-1" aria-hidden="true">
            <span className="size-2.5 rounded-full bg-[#ff5f56]" />
            <span className="size-2.5 rounded-full bg-[#ffbd2e]" />
            <span className="size-2.5 rounded-full bg-[#27c93f]" />
          </span>
        ) : iconStyle === "boxed-12" || iconStyle === "boxed-15" ? (
          <span className={cn("flex size-5 shrink-0 items-center justify-center rounded", iconStyle === "boxed-12" ? "bg-white/12" : "bg-white/15")}>
            <WebhookProviderIcon provider={provider} className="size-3.5 shrink-0 fill-white" />
          </span>
        ) : (
          <WebhookProviderIcon
            provider={provider}
            className={iconStyle === "vercel" ? "size-3.5 shrink-0" : iconStyle === "linear" ? "size-4 shrink-0 text-[#8a94ff]" : "size-4 shrink-0"}
          />
        )}
        {spec.showBrand ? <span className={spec.brandClass ?? "font-semibold"}>{label}</span> : null}
        <span className={cn("truncate", spec.workspaceClass)}>{ext.workspace ?? spec.workspaceFallback ?? ext.header}</span>
        {provider === "linear" ? (
          <>
            <span className="text-[#4c5163]">›</span>
            <span className="shrink-0 font-mono text-[11px] font-medium text-[#e2e4ec]">{ext.number ?? ext.header}</span>
          </>
        ) : null}
      </div>
      {rightNode}
    </div>
  );
}

function renderStatusRow({ provider, spec, ext, tone }: RenderCtx) {
  if (spec.isBrand || provider === "stripe") {
    const pill = renderStatusPill(tone, ext.statusLabel, cn("gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold", tone.soft));
    return (
      <div className="flex flex-wrap items-center justify-between gap-2">
        {provider === "stripe" ? (
          <>
            <span className="font-mono text-lg font-bold tracking-tight tabular-nums">{ext.amount ?? "$240.00 USD"}</span>
            {pill}
          </>
        ) : (
          <>
            {pill}
            {ext.amount ? (
              <span className="font-mono text-sm font-bold tabular-nums">{ext.amount}</span>
            ) : ext.labelTag ? (
              <span className={cn("truncate font-mono text-[11px] font-medium", spec.accentText)}>{ext.labelTag}</span>
            ) : null}
          </>
        )}
      </div>
    );
  }
  if (provider === "github" || provider === "gitlab") {
    const isGh = provider === "github";
    const tagClass = isGh
      ? "rounded-full border border-[#0969da]/30 bg-[#ddf4ff] px-2 py-0.5 font-mono text-[10px] font-medium text-[#0969da] dark:border-[#388bfd]/35 dark:bg-[#1f6feb]/20 dark:text-[#58a6ff]"
      : "rounded bg-[#ececef] px-1.5 py-0.5 font-mono text-[10px] text-[#3a3842] dark:bg-[#2a2933] dark:text-[#d0cfd6]";
    return (
      <div className={cn("flex flex-wrap items-center gap-2", isGh && "border-b border-[#d8dee4] pb-2.5 dark:border-[#21262d]")}>
        {renderStatusPill(tone, ext.statusLabel, cn("gap-1 rounded-full py-0.5 text-[11px] font-semibold", isGh ? "px-2.5" : "px-2", tone.solid))}
        {ext.labelTag ? <span className={tagClass}>{ext.labelTag}</span> : null}
      </div>
    );
  }
  if (provider === "linear") {
    const pillTone = isPositive(ext.status)
      ? "border-[#5e6ad2]/50 bg-[#5e6ad2]/20 text-[#b4bcff]"
      : ext.status === "open"
        ? "border-amber-400/40 bg-amber-400/15 text-amber-300"
        : "border-[#2c2f3e] bg-[#1a1c26] text-[#d0d4e0]";
    return (
      <div className="flex items-center gap-2">
        {renderStatusPill(tone, ext.statusLabel, cn("gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium", pillTone))}
        {ext.meta ? <span className="truncate font-mono text-[11px] text-[#8a8f98]">{ext.meta}</span> : null}
      </div>
    );
  }
  if (provider === "sentry") {
    return (
      <div className="flex items-baseline justify-between gap-2">
        <span className="font-mono text-xs font-bold text-[#cf222e] dark:text-[#ff7b72]">{ext.number ?? "TypeError"}</span>
        {ext.labelTag ? (
          <span className="rounded bg-[#f3eefc] px-1.5 py-0.5 font-mono text-[10px] text-[#58478a] dark:bg-[#2a2140] dark:text-[#c7b8f5]">
            {ext.labelTag}
          </span>
        ) : null}
      </div>
    );
  }
  if (provider === "vercel") {
    const dotClass = isFailure(ext.status) ? "bg-[#e00]" : isPositive(ext.status) ? "bg-[#00a86b]" : "bg-amber-500";
    return (
      <div className="flex items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold">
          <span className={cn("size-2 rounded-full", dotClass)} />
          <span>{ext.statusLabel}</span>
        </span>
        {ext.number ? <span className="font-mono text-[11px] text-[#666] dark:text-[#888]">{ext.number}</span> : null}
      </div>
    );
  }
  return null;
}

function renderN8nCanvas(ext: ExternalData, isWritebackTarget: boolean) {
  const nodes = ext.nodes ?? ["RSS", "Filter", "Alook", "Notion"];
  return (
    <div
      className="rounded-lg border border-[#e4dfe9] bg-[#fafafa] p-2.5 dark:border-[#312d3a] dark:bg-[#121016]"
      style={{ backgroundImage: "radial-gradient(circle, rgba(140,130,155,0.28) 1px, transparent 1px)", backgroundSize: "10px 10px" }}
    >
      <div className="flex flex-wrap items-center gap-1">
        {nodes.map((node, idx) => {
          const isAlookNode = node.toLowerCase().includes("alook") || node.toLowerCase().includes("http");
          const nodeTone =
            idx === nodes.length - 1 && isWritebackTarget
              ? "border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300"
              : isAlookNode
                ? "border-[#ea4b71] bg-[#ea4b71]/12 text-[#c93459] dark:text-[#ff8aa6]"
                : "border-[#d8d3df] bg-white text-[#2f2a36] dark:border-[#3a3545] dark:bg-[#211e29] dark:text-[#e5e1ec]";
          return (
            <div key={node} className="flex items-center gap-1">
              <span className={cn("rounded-md border px-2 py-1 font-mono text-[10px] font-medium shadow-2xs", nodeTone)}>{node}</span>
              {idx < nodes.length - 1 ? <ArrowRight className="size-3 text-[#9a92a6]" aria-hidden /> : null}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function renderLogBlock(lines: readonly string[], style: NonNullable<SurfaceSpec["log"]>) {
  return (
    <div className={cn("overflow-x-auto thin-scrollbar rounded-md border px-2.5 py-2 font-mono text-[11px] leading-relaxed", style.box)}>
      {lines.map((line, i) => {
        const lineTone = style.terminal
          ? line.startsWith("$") ? "text-[#79c0ff]" : line.includes("FAIL") || line.includes("ERR") ? "text-[#ff7b72]" : "text-[#c9d1d9]"
          : i === 0 ? style.first : style.rest;
        return (
          <div key={i} className={cn("whitespace-nowrap", lineTone)}>
            {line}
          </div>
        );
      })}
    </div>
  );
}

function renderMetricsBlock(metrics: NonNullable<ExternalData["metrics"]>, style: NonNullable<SurfaceSpec["metrics"]>) {
  if (style.layout === "pills") {
    return (
      <div className="flex flex-wrap gap-1.5 pt-1">
        {metrics.map((m) => (
          <span key={m.label} className="inline-flex items-center gap-1 rounded border border-[#272937] bg-[#171923] px-2 py-0.5 text-[10px] text-[#a6acbe]">
            <span className="text-[#6f7588]">{m.label}</span>
            <span className="font-medium text-[#e6e8f0]">{m.value}</span>
          </span>
        ))}
      </div>
    );
  }
  const containerClass =
    style.layout === "grid"
      ? cn("grid gap-2 rounded-md border px-2.5 py-1.5", style.box)
      : cn("divide-y rounded-md border text-xs", style.box);
  return (
    <div className={containerClass}>
      {metrics.map((m) =>
        style.layout === "grid" ? (
          <div key={m.label} className="min-w-0">
            <div className={cn("text-[10px]", style.label)}>{m.label}</div>
            <div className="truncate font-mono text-xs font-semibold">{m.value}</div>
          </div>
        ) : (
          <div key={m.label} className="flex items-center justify-between gap-2 px-2.5 py-1.5">
            <span className={style.label}>{m.label}</span>
            <span className="truncate font-mono text-[11px] font-medium">{m.value}</span>
          </div>
        ),
      )}
    </div>
  );
}

function renderChecksBlock(checks: NonNullable<ExternalData["checks"]>, style: NonNullable<SurfaceSpec["checks"]>) {
  if (style.layout === "pipeline") {
    return (
      <div className="flex flex-wrap items-center gap-1.5 rounded-md border border-[#dcdcde] bg-[#fbfafd] px-2.5 py-2 dark:border-[#2f2d38] dark:bg-[#222129]">
        {checks.map((item, idx) => (
          <div key={item.name} className="flex items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded-full border border-[#dcdcde] bg-white px-2 py-0.5 font-mono text-[10px] dark:border-[#3a3845] dark:bg-[#18171d]">
              {item.status === "pass" ? (
                <CircleCheck className="size-3 text-[#108548] dark:text-[#2da160]" aria-hidden />
              ) : (
                <CircleAlert className="size-3 text-[#dd2b0e] dark:text-[#ff6b57]" aria-hidden />
              )}
              <span>{item.name}</span>
            </span>
            {idx < checks.length - 1 ? <span className="text-[#a4a3a8]">→</span> : null}
          </div>
        ))}
      </div>
    );
  }
  return (
    <div className={cn("rounded-md border", style.box)}>
      {checks.map((check) => (
        <div key={check.name} className={cn("flex items-center justify-between gap-2 px-2.5 py-1.5", style.row)}>
          <span className="flex min-w-0 items-center gap-1.5">
            {check.status === "pass" ? (
              <CircleCheck className={cn("size-3.5 shrink-0", style.pass)} aria-hidden />
            ) : (
              <CircleAlert className={cn("size-3.5 shrink-0", style.fail)} aria-hidden />
            )}
            <span className="truncate font-mono">{check.name}</span>
          </span>
          {check.duration ? <span className={cn("shrink-0 font-mono text-[10px]", style.dur)}>{check.duration}</span> : null}
        </div>
      ))}
    </div>
  );
}

function renderReplyBlock(reply: NonNullable<ExternalData["reply"]>, style: NonNullable<SurfaceSpec["reply"]>) {
  if (style.kind === "github") {
    return (
      <div className="mt-auto overflow-hidden rounded-md border border-[#0969da]/35 dark:border-[#388bfd]/45">
        <div className="flex items-center gap-1.5 border-b border-[#0969da]/20 bg-[#ddf4ff]/65 px-2.5 py-1.5 text-[11px] dark:border-[#388bfd]/25 dark:bg-[#1f6feb]/15">
          <AgentAvatar name={reply.author} seed={reply.author.toLowerCase()} size={16} className="shrink-0" />
          <span className="font-semibold">{reply.author}</span>
          <span className="text-[#57606a] dark:text-[#8b949e]">commented now</span>
        </div>
        <div className="bg-white px-2.5 py-2 text-xs leading-relaxed dark:bg-[#0d1117] text-pretty">{reply.text}</div>
      </div>
    );
  }
  if (style.kind === "linear") {
    return (
      <div className="mt-auto rounded-lg border border-[#5e6ad2]/40 bg-[#171926] p-2.5">
        <div className="flex items-center gap-1.5 text-[11px]">
          <AgentAvatar name={reply.author} seed={reply.author.toLowerCase()} size={16} className="shrink-0" />
          <span className="font-semibold text-[#f4f5f8]">{reply.author}</span>
          <span className="text-[#8a8f98]">updated status & commented</span>
        </div>
        <div className="mt-1.5 text-xs leading-relaxed text-[#d7dae4] text-pretty">{reply.text}</div>
      </div>
    );
  }
  if (style.kind === "slack") {
    return (
      <div className="mt-auto border-l-2 border-[#1264a3] pl-2.5">
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          <span className="font-bold">{reply.author}</span>
          <span className="shrink-0 whitespace-nowrap rounded bg-[#e8e8e8] px-1 text-[9px] font-semibold text-[#616061] dark:bg-[#2c2d30] dark:text-[#ababad]">APP</span>
          <span className="whitespace-nowrap text-[10px] text-[#1264a3] dark:text-[#4ea5e8]">Replied in thread</span>
        </div>
        <div className="mt-0.5 text-xs leading-relaxed text-pretty">{reply.text}</div>
      </div>
    );
  }
  if (style.kind === "plain") {
    return <div className={cn("mt-auto rounded-md border px-2.5 py-1.5 text-pretty", style.box)}>{reply.text}</div>;
  }
  return (
    <div className={cn("mt-auto rounded-md border text-xs text-pretty", style.box)}>
      <span className={cn("font-semibold", style.author)}>{reply.author}: </span>
      <span>{reply.text}</span>
    </div>
  );
}

export function TriggerExternalSurface({
  provider,
  stage,
  isWritebackTarget,
}: {
  provider: BotWebhookProvider;
  stage: TriggerFlowStage;
  isWritebackTarget: boolean;
}) {
  const reducedMotion = useReducedMotion();
  const label = BOT_WEBHOOK_PROVIDER_META[provider].label;
  const ext = stage.external;
  const tone = STATUS_TONES[ext.status];
  const spec = SURFACES[provider];
  const ctx: RenderCtx = { provider, label, spec, ext, tone, isWritebackTarget };
  const isResolved = isPositive(ext.status);
  const hasLogs = Boolean(ext.logLines?.length && spec.log);

  const mainPane = (
    <>
      {spec.topAccent ? <div className={spec.topAccent} /> : null}
      {renderSurfaceHeader(ctx)}
      <motion.div
        key={`${stage.id}-ext`}
        initial={reducedMotion ? false : { opacity: 0, y: 4 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.18 }}
        className={provider === "slack" ? "flex flex-1 flex-col gap-2.5 p-3" : "flex flex-1 flex-col gap-2.5 p-3.5"}
      >
        {provider === "slack" ? (
          <div className="flex items-start gap-2">
            <span className="grid size-6 shrink-0 place-items-center rounded-md bg-[#1264a3] text-[11px] font-bold text-white">S</span>
            <div className="min-w-0 flex-1">
              <div className="flex items-baseline gap-1.5">
                <span className="text-xs font-bold">{ext.number ?? "Sam (Customer)"}</span>
                <span className="text-[10px] text-[#616061] dark:text-[#ababad]">10:14 AM</span>
              </div>
              <div className="mt-0.5 text-xs font-medium leading-snug text-pretty">{ext.title}</div>
              <div className="mt-0.5 text-[11px] leading-relaxed text-[#616061] dark:text-[#ababad] text-pretty">{ext.detail}</div>
            </div>
          </div>
        ) : (
          <>
            {provider === "n8n" ? renderN8nCanvas(ext, isWritebackTarget) : null}
            {provider !== "github" ? renderStatusRow(ctx) : null}
            <div className={cn("font-semibold leading-snug text-pretty", spec.titleExtra ?? "text-[13px]")}>
              {provider === "github" ? (
                <>
                  <span>{ext.title}</span>
                  {ext.number ? <span className="ml-1.5 font-normal text-[#636c76] dark:text-[#8b949e]">{ext.number}</span> : null}
                </>
              ) : (
                ext.title
              )}
            </div>
            {provider === "github" ? renderStatusRow(ctx) : null}
            {provider === "grafana" ? (
              <div className="rounded-md border border-[#262933] bg-[#181b1f] p-2.5">
                <div className="mb-1.5 flex items-center justify-between text-[10px] font-mono text-[#8e93a2]">
                  <span>{ext.labelTag ?? "p95 latency (ms)"}</span>
                  <span className={isResolved ? "text-emerald-400" : "text-[#ff7b72]"}>{ext.amount ?? (isResolved ? "118 ms" : "1,420 ms")}</span>
                </div>
                <svg viewBox="0 0 220 48" className="h-12 w-full" aria-hidden="true">
                  <line x1="0" y1="18" x2="220" y2="18" stroke="#f2495c" strokeDasharray="3 3" strokeOpacity="0.55" strokeWidth="1" />
                  <polyline
                    fill="none"
                    stroke={isResolved ? "#73bf69" : "#ff780a"}
                    strokeWidth="2"
                    points={isResolved ? "2,10 38,8 70,12 104,34 140,38 180,39 218,38" : "2,38 40,36 78,37 115,28 152,11 186,7 218,9"}
                  />
                </svg>
              </div>
            ) : null}
            {provider === "datadog" && ext.tags?.length ? (
              <div className="flex flex-wrap gap-1.5">
                {ext.tags.map((tag) => (
                  <span
                    key={tag}
                    className="rounded border border-[#d6c9eb] bg-[#f4effb] px-1.5 py-0.5 font-mono text-[10px] text-[#572694] dark:border-[#3e2f5c] dark:bg-[#231936] dark:text-[#cdb6f5]"
                  >
                    {tag}
                  </span>
                ))}
              </div>
            ) : null}
            {provider === "generic" && hasLogs ? renderLogBlock(ext.logLines!, spec.log!) : null}
            <div className={cn("text-xs leading-relaxed text-pretty", spec.detailTone)}>{ext.detail}</div>
            {ext.metrics?.length && spec.metrics ? renderMetricsBlock(ext.metrics, spec.metrics) : null}
            {ext.checks?.length && spec.checks ? renderChecksBlock(ext.checks, spec.checks) : null}
            {provider !== "generic" && hasLogs ? renderLogBlock(ext.logLines!, spec.log!) : null}
            {ext.meta && spec.metaClass && (provider !== "github" || !hasLogs) ? <div className={spec.metaClass}>{ext.meta}</div> : null}
          </>
        )}
        {ext.reply && spec.reply ? renderReplyBlock(ext.reply, spec.reply) : null}
      </motion.div>
    </>
  );

  return (
    <section
      aria-label={spec.ariaLabel ?? `${label} workspace`}
      className={cn(
        provider === "slack"
          ? "grid min-w-0 grid-cols-[62px_minmax(0,1fr)] overflow-hidden rounded-xl border transition-colors"
          : "flex min-w-0 flex-col overflow-hidden rounded-xl border transition-colors",
        spec.surface,
        isWritebackTarget ? (spec.writeback ?? EMERALD_RING) : (spec.border ?? DEFAULT_RING),
      )}
    >
      {provider === "slack" ? (
        <>
          <div aria-hidden="true" className="flex flex-col gap-1.5 bg-[#3f0e40] p-2 text-[10px] text-white/75">
            <div className="flex items-center gap-1 pb-1 font-bold text-white">
              <WebhookProviderIcon provider="slack" className="size-3.5 shrink-0" />
              <span className="truncate">Acme</span>
            </div>
            <span className="truncate rounded bg-[#1164a3] px-1.5 py-0.5 font-semibold text-white">#{ext.labelTag ?? "vip"}</span>
            <span className="truncate px-1.5 py-0.5 opacity-70">#help</span>
            <span className="truncate px-1.5 py-0.5 opacity-70">#ops</span>
          </div>
          <div className="flex min-w-0 flex-col">{mainPane}</div>
        </>
      ) : (
        mainPane
      )}
    </section>
  );
}
