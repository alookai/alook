import { afterEach, describe, expect, it, vi } from "vitest";
import userEvent from "@testing-library/user-event";
import {
  BOT_WEBHOOK_PROVIDER_META,
  BOT_WEBHOOK_PROVIDERS,
  type BotWebhookProvider,
} from "@alook/shared/bot-webhook-meta";
import previewStyles from "@/components/public-preview/public-preview.module.css";
import { act, fireEvent, render, screen } from "@/test/react-dom-harness";
import { TriggerExternalSurface } from "./trigger-external-surface";
import { TriggerFlowDemo, type TriggerFlowStage } from "./trigger-flow-demo";
import { TriggerSetupDemo } from "./trigger-setup-demo";

const motionState = { reduced: true };

vi.mock("@/hooks/use-reduced-motion", () => ({
  useReducedMotion: () => motionState.reduced,
}));

const sampleStages = [
  {
    id: "issue",
    tabLabel: "1. Issue opens",
    direction: "to-alook" as const,
    signalLabel: "issues.opened → Atlas",
    external: {
      header: "mossnote/mossnote · Issue #214",
      status: "open" as const,
      statusLabel: "Open",
      title: "Image export fails inside nested folders",
      detail: "Exporting a note with an embedded image returns Export failed.",
    },
    messages: [
      { author: "Atlas", text: "Reproduced #214 and opened PR #215." },
    ],
  },
  {
    id: "merged",
    tabLabel: "2. Merged & replied",
    direction: "to-external" as const,
    signalLabel: "Atlas → merges PR #215",
    external: {
      header: "mossnote/mossnote · PR #215",
      status: "merged" as const,
      statusLabel: "Merged",
      title: "Normalize image export paths",
      detail: "Squash-merged to main after review.",
      reply: {
        author: "Atlas",
        text: "Fixed in PR #215.",
      },
    },
    messages: [
      { author: "Mara", role: "human" as const, mentions: ["Atlas"], text: "Ship it." },
      { author: "Atlas", text: "Merged PR #215 and replied on #214." },
    ],
  },
];

describe("TriggerFlowDemo", () => {
  const originalIntersectionObserver = globalThis.IntersectionObserver;

  afterEach(() => {
    motionState.reduced = true;
    vi.useRealTimers();
    vi.restoreAllMocks();
    Object.defineProperty(globalThis, "IntersectionObserver", {
      configurable: true,
      writable: true,
      value: originalIntersectionObserver,
    });
  });

  function installIntersectionObserver() {
    let callback: IntersectionObserverCallback | null = null;
    const disconnect = vi.fn();
    const observe = vi.fn();
    class StubIntersectionObserver {
      constructor(cb: IntersectionObserverCallback) {
        callback = cb;
      }
      observe = observe;
      disconnect = disconnect;
      unobserve = vi.fn();
      takeRecords = () => [];
      root = null;
      rootMargin = "";
      thresholds = [0.35];
    }
    Object.defineProperty(globalThis, "IntersectionObserver", {
      configurable: true,
      writable: true,
      value: StubIntersectionObserver,
    });
    return {
      observe,
      disconnect,
      trigger(isIntersecting: boolean) {
        callback?.(
          [{ isIntersecting } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      },
    };
  }

  it("renders external platform and Alook thread and lets users switch stages", async () => {
    const user = userEvent.setup();
    render(
      <TriggerFlowDemo
        label="GitHub webhook flow"
        provider="github"
        channel="fixes"
        threadTitle="Issue #214: Image export fails"
        botName="Atlas"
        stages={sampleStages}
      />,
    );

    expect(screen.getByTestId("trigger-flow-demo")).toBeVisible();
    expect(screen.getByText("Image export fails inside nested folders")).toBeVisible();
    expect(screen.getByText("Reproduced #214 and opened PR #215.")).toBeVisible();
    expect(screen.queryByText("Fixed in PR #215.")).toBeNull();

    await user.click(screen.getByRole("tab", { name: "2. Merged & replied" }));
    expect(screen.getByText("Fixed in PR #215.")).toBeVisible();
    expect(screen.getByText("Merged PR #215 and replied on #214.")).toBeVisible();
    expect(screen.queryByText("Image export fails inside nested folders")).toBeNull();
    const mention = screen.getByText("@Atlas");
    expect(mention).toHaveClass("mention-highlight");
    expect(mention).toHaveClass(previewStyles.mentionHighlight);
  });

  it("auto-plays on first intersection, advances across stages, and supports replay", () => {
    vi.useFakeTimers();
    motionState.reduced = false;
    const observer = installIntersectionObserver();

    const { unmount } = render(
      <TriggerFlowDemo
        label="GitHub webhook flow"
        provider="github"
        channel="fixes"
        threadTitle="Issue #214: Image export fails"
        botName="Atlas"
        stages={sampleStages}
      />,
    );

    expect(observer.observe).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("trigger-flow-demo")).toHaveAttribute("data-active-stage", "issue");

    act(() => {
      observer.trigger(true);
    });
    expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();

    act(() => {
      vi.advanceTimersByTime(3800);
    });
    expect(screen.getByTestId("trigger-flow-demo")).toHaveAttribute("data-active-stage", "merged");

    act(() => {
      vi.advanceTimersByTime(3800);
    });
    expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
    expect(vi.getTimerCount()).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Replay" }));
    expect(screen.getByTestId("trigger-flow-demo")).toHaveAttribute("data-active-stage", "issue");
    expect(screen.getByRole("button", { name: "Pause" })).toBeVisible();

    unmount();
    expect(observer.disconnect).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not auto-play when reduced motion is enabled or after manual stage selection", () => {
    vi.useFakeTimers();
    motionState.reduced = true;
    const reducedObserver = installIntersectionObserver();

    const view = render(
      <TriggerFlowDemo
        label="GitHub webhook flow"
        provider="github"
        channel="fixes"
        threadTitle="Issue #214: Image export fails"
        botName="Atlas"
        stages={sampleStages}
      />,
    );

    expect(reducedObserver.observe).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Replay" }));
    expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
    expect(vi.getTimerCount()).toBe(0);
    view.unmount();

    motionState.reduced = false;
    const manualObserver = installIntersectionObserver();
    render(
      <TriggerFlowDemo
        label="GitHub webhook flow"
        provider="github"
        channel="fixes"
        threadTitle="Issue #214: Image export fails"
        botName="Atlas"
        stages={sampleStages}
      />,
    );

    fireEvent.click(screen.getByRole("tab", { name: "2. Merged & replied" }));
    act(() => {
      manualObserver.trigger(true);
    });
    expect(screen.getByRole("button", { name: "Play" })).toBeVisible();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(BOT_WEBHOOK_PROVIDERS)("renders authentic external surface and Alook shell for %s", (provider) => {
    render(
      <TriggerFlowDemo
        label={`${provider} webhook flow`}
        provider={provider}
        channel="ops"
        threadTitle={`Event from ${provider}`}
        botName="Atlas"
        stages={sampleStages}
      />,
    );
    expect(screen.getByTestId("trigger-flow-demo")).toHaveAttribute("data-provider", provider);
    expect(screen.getByLabelText("Alook workspace")).toBeVisible();
  });
});

function buildStage(overrides: Partial<TriggerFlowStage["external"]> = {}): TriggerFlowStage {
  return {
    id: "stage-test",
    tabLabel: "1. Trigger",
    direction: "to-external",
    signalLabel: "Event",
    external: {
      header: "acme / core",
      workspace: "acme / core",
      tab: "actions",
      number: "#215",
      labelTag: "ci-fail",
      amount: "$420.00 USD",
      status: "failing",
      statusLabel: "CI Failed",
      title: "Nested export path mismatch",
      detail: "Runner exited with code 1 on windows-latest.",
      meta: "https://preview.example.dev/pr-215",
      checks: [
        { name: "lint", status: "pass", duration: "4s" },
        { name: "test / win", status: "fail", duration: "18s" },
      ],
      metrics: [
        { label: "Events", value: "142" },
        { label: "Users", value: "19" },
      ],
      tags: ["env:prod", "service:api"],
      nodes: ["Webhook", "Alook", "Notion"],
      logLines: ["$ curl -X POST https://alook.ai/hook", "FAIL export.test.ts"],
      reply: { author: "Atlas", text: "Normalized path separators and pushed fix." },
      ...overrides,
    },
    messages: [],
  };
}

describe("TriggerExternalSurface", () => {
  it.each(BOT_WEBHOOK_PROVIDERS)("renders accessible region, title, status, and writeback reply for %s", (provider) => {
    const expectedLabel =
      provider === "generic" ? "Custom app terminal" : `${BOT_WEBHOOK_PROVIDER_META[provider].label} workspace`;
    render(<TriggerExternalSurface provider={provider} stage={buildStage()} isWritebackTarget />);

    expect(screen.getByRole("region", { name: expectedLabel })).toBeVisible();
    expect(screen.getByText("Nested export path mismatch")).toBeVisible();
    expect(screen.getByText("CI Failed")).toBeVisible();
    expect(screen.getByText("Runner exited with code 1 on windows-latest.")).toBeVisible();
    if (provider !== "vercel") {
      expect(screen.getByText(/Normalized path separators and pushed fix\./)).toBeVisible();
    }
  });

  it("renders all 11 bespoke platform chromes, badges, controls, and fallbacks accurately", () => {
    const cases: Array<{
      provider: BotWebhookProvider;
      stage: TriggerFlowStage;
      isWritebackTarget?: boolean;
      expectedText: readonly (string | RegExp)[];
    }> = [
      {
        provider: "github",
        stage: buildStage({ logLines: undefined, meta: "commit 8f2c1a4" }),
        expectedText: ["Public", "Issues", "Pull requests", "Actions", "#215", "ci-fail", "test / win", "18s", "commit 8f2c1a4", "commented now"],
      },
      {
        provider: "linear",
        stage: buildStage({ workspace: undefined, labelTag: undefined, status: "passing", statusLabel: "Done" }),
        isWritebackTarget: true,
        expectedText: ["Mossnote", "Cycle 14", "Done", "https://preview.example.dev/pr-215", "Events", "142", "updated status & commented"],
      },
      {
        provider: "sentry",
        stage: buildStage({ workspace: undefined, number: undefined }),
        expectedText: ["Sentry", "mossnote-web", "TypeError", "Events", "142", "FAIL export.test.ts"],
      },
      {
        provider: "stripe",
        stage: buildStage({ workspace: undefined, number: undefined, amount: undefined }),
        expectedText: ["Stripe", "Payments", "Live", "$240.00 USD", "Users", "19"],
      },
      {
        provider: "vercel",
        stage: buildStage({ workspace: undefined, labelTag: undefined }),
        expectedText: ["mossnote / web", "Preview", "#215", "FAIL export.test.ts", "https://preview.example.dev/pr-215"],
      },
      {
        provider: "gitlab",
        stage: buildStage({ workspace: undefined, number: undefined }),
        expectedText: ["mossnote / core", "!142", "ci-fail", "lint", "→", "test / win"],
      },
      {
        provider: "slack",
        stage: buildStage({ workspace: undefined, number: undefined }),
        expectedText: ["vip-acme", "Sam (Customer)", "10:14 AM", "APP", "Replied in thread"],
      },
      {
        provider: "grafana",
        stage: buildStage({ workspace: undefined, labelTag: undefined, amount: undefined, status: "passing", statusLabel: "Resolved" }),
        isWritebackTarget: true,
        expectedText: ["Grafana", "Alerting", "Resolved", "p95 latency (ms)", "118 ms"],
      },
      {
        provider: "datadog",
        stage: buildStage({ workspace: undefined }),
        expectedText: ["Datadog", "Monitors", "env:prod", "service:api", "Events", "142"],
      },
      {
        provider: "n8n",
        stage: buildStage({ workspace: undefined, nodes: undefined }),
        isWritebackTarget: true,
        expectedText: ["n8n", "Workflow", "RSS", "Filter", "Alook", "Notion"],
      },
      {
        provider: "generic",
        stage: buildStage({ workspace: undefined }),
        expectedText: ["zsh · gpu-train-01", "$ curl -X POST https://alook.ai/hook", "FAIL export.test.ts"],
      },
    ];

    for (const item of cases) {
      const view = render(
        <TriggerExternalSurface
          provider={item.provider}
          stage={item.stage}
          isWritebackTarget={Boolean(item.isWritebackTarget)}
        />,
      );
      for (const expected of item.expectedText) {
        expect(screen.getByText(expected)).toBeVisible();
      }
      view.unmount();
    }
  });

  it("renders brand-styled IM and webhook surfaces with metrics, checks, and amount/labelTag precedence", () => {
    const view = render(
      <TriggerExternalSurface
        provider="feishu"
        stage={buildStage({ amount: undefined, labelTag: "im.message.receive_v1" })}
        isWritebackTarget={false}
      />,
    );
    expect(screen.getByText("Feishu")).toBeVisible();
    expect(screen.getByText("im.message.receive_v1")).toBeVisible();
    expect(screen.getByText("test / win")).toBeVisible();
    expect(screen.getByText("18s")).toBeVisible();
    view.unmount();

    render(
      <TriggerExternalSurface
        provider="resend"
        stage={buildStage({ amount: "$99.00", labelTag: "ignored-when-amount-present" })}
        isWritebackTarget
      />,
    );
    expect(screen.getByText("Resend")).toBeVisible();
    expect(screen.getByText("$99.00")).toBeVisible();
    expect(screen.queryByText("ignored-when-amount-present")).toBeNull();
  });
});

describe("TriggerSetupDemo", () => {
  it("renders Alook source chooser, credentials, and external form for generated, external, and optional providers", () => {
    const { rerender } = render(
      <TriggerSetupDemo
        provider="github"
        botName="Atlas"
        triggerName="mossnote-ci"
        externalMenuPath="GitHub · Settings → Webhooks → Add webhook"
        externalFields={[{ label: "Payload URL", value: "https://alook.ai/api/webhooks/bot/trk_123", mono: true }]}
        externalEvents={["Issues", "Workflow runs"]}
        connectedSummary="Ping verified — ready to wake Atlas"
      />,
    );

    expect(screen.getByTestId("trigger-setup-demo")).toBeVisible();
    expect(screen.getByText("New GitHub trigger")).toBeVisible();
    expect(screen.getByLabelText("Verification key")).toBeVisible();
    expect(screen.getByText("Workflow runs")).toBeVisible();

    rerender(
      <TriggerSetupDemo
        provider="stripe"
        botName="Clara"
        triggerName="billing-alerts"
        externalMenuPath="Stripe · Developers → Webhooks → Add destination"
        externalFields={[{ label: "Endpoint URL", value: "https://alook.ai/api/webhooks/bot/trk_456", mono: true }]}
        connectedSummary="Ready to wake Clara"
      />,
    );
    expect(screen.getByLabelText("Paste key from Stripe")).toBeVisible();

    rerender(
      <TriggerSetupDemo
        provider="slack"
        botName="Milo"
        triggerName="vip-slack-threads"
        externalMenuPath="Slack App · Basic Information, OAuth & Permissions, then Event Subscriptions"
        externalFields={[{ label: "Request URL", value: "https://alook.ai/api/webhooks/bot/trk_slack", mono: true }]}
        connectedSummary="Ready to handle threads privately."
      />,
    );
    expect(screen.getByLabelText("Paste key from Slack")).toBeVisible();
    expect(screen.getByLabelText("Bot User OAuth Token from Slack")).toBeVisible();

    rerender(
      <TriggerSetupDemo
        provider="generic"
        botName="Ops"
        triggerName="nightly-job"
        externalMenuPath="Custom script · curl POST"
        externalFields={[{ label: "POST URL", value: "https://alook.ai/api/webhooks/bot/trk_789", mono: true }]}
        connectedSummary="Ready to wake Ops"
      />,
    );
    expect(screen.getByLabelText("Protect with a key")).toBeVisible();
  });
});
