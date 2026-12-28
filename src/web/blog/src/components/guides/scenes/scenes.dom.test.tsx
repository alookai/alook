import { describe, expect, it, vi } from "vitest";
import { act, render, screen } from "@/test/react-dom-harness";
import { runtimeLabel } from "@/lib/community/bots/runtime-label";
import { stepGuides } from "@/lib/step-guides";
import { ConnectDemo, BotsDemo } from "../mock-scenes";
import { createScene as connectScene } from "./connect";
import { ServerDemo } from "../server-demo";
import { createScene as serverScene } from "./server";
import { createScene as botScene } from "./bots";
vi.mock("../deferred-demo", () => ({ DeferredDemo: ({ children }: { children: React.ReactNode }) => <div data-testid="scene">{children}</div> }));
vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });

describe("tutorial action sequences", () => {
  it("uses the landing shell and real pairing controls before pasting and returning online", () => {
    render(<ConnectDemo />);
    const root = screen.getByTestId("scene");
    expect(root.querySelectorAll('[data-testid="landing-motion-stage"]')).toHaveLength(3);
    expect(root.querySelector('[aria-label="Copy command"]')).toHaveAttribute("aria-label", "Copy command");
    const timeline = connectScene(root, vi.fn());
    try {
      act(() => { timeline.time(6.6, false); });
      expect(root.dataset.demoAction).toBe("copy-command");
      act(() => { timeline.time(9, false); });
      expect(root.dataset.demoAction).toBe("paste-command");
      expect(root.querySelector<HTMLElement>("[data-command-text]")!.style.display).toBe("inline");
      act(() => { timeline.time(10.8, false); });
      expect(root.querySelector<HTMLElement>("[data-terminal-newline]")!.style.display).toBe("inline");
      act(() => { timeline.time(13, false); });
      expect(root.dataset.demoAction).toBe("machine-online");
      act(() => { timeline.restart().pause().time(0.1, false); });
      expect(root.dataset.demoAction).toBe("open-connect");
      expect(root.querySelector<HTMLElement>("[data-command-text]")!.style.display).toBe("none");
      expect(root.querySelector<HTMLElement>("[data-terminal-newline]")!.style.display).toBe("none");
      expect(root.querySelector<HTMLElement>("[data-demo-pointer]")!.style.visibility).not.toBe("hidden");
    } finally { timeline.kill(); }
  });
  it.each(stepGuides.flatMap(guide => guide.agents.map((runtime, index) => ({ slug: guide.slug, agents: guide.agents, runtime, name: index === 0 ? "Milo" : "Nova", index }))))("$slug creates $name with $runtime and resets on replay", async ({ agents, runtime, name, index }) => {
    render(<BotsDemo runtime={runtime} agents={agents} />);
    const root = screen.getByTestId("scene");
    const forms = root.querySelectorAll('[data-bot-form]');
    expect(forms).toHaveLength(1);
    expect(Array.from(forms[0].querySelectorAll('[data-testid="bot-provider-picker"] input')).map(node => (node as HTMLInputElement).value)).toEqual(agents);
    const result = root.querySelectorAll("[data-demo-frame]")[2];
    expect(result.textContent).toContain("Milo");
    expect(result.textContent).toContain(runtimeLabel(agents[0]));
    if (index === 1) {
      expect(result.textContent).toContain("Nova");
      expect(result.textContent).toContain(runtimeLabel(agents[1]));
    }
    expect(root.querySelectorAll('[data-demo-frame]')).toHaveLength(3);
    const timeline = botScene(root, vi.fn());
    try {
      if (runtime === "opencode") {
        await act(async () => { timeline.time(12.9, false); });
        expect(forms[0].querySelector('[data-create-submit]')).toBeNull();
        expect(root.querySelector('[data-create-submit]')).toBeDisabled();
        await act(async () => { timeline.time(13.1, false); });
        expect(forms[0].querySelector('[data-model-menu] [role="option"]')).not.toBeNull();
        await act(async () => { timeline.time(16.1, false); });
        expect(forms[0].querySelector('[data-testid="bot-model-select"]')).toHaveTextContent("provider/model-id");
        expect(root.querySelector('[data-create-submit]')).toBeEnabled();
      }
      await act(async () => { timeline.time(runtime === "opencode" ? 21 : 14, false); });
      expect(root.dataset.demoAction).toBe(`${runtime}-created`);
      expect(forms[0].querySelector('input[placeholder="Name your bot"]')).toHaveValue(name);
      expect(forms[0].querySelector(`input[value="${runtime}"]`)).toBeChecked();
      act(() => { timeline.restart().pause().time(0.1, false); });
      expect(root.dataset.demoAction).toBe(`open-create-${runtime}`);
      expect(forms[0].querySelector('input[placeholder="Name your bot"]')).toHaveValue("");
      expect(forms[0].querySelector(`input[value="${agents[0]}"]`)).toBeChecked();
      expect(root.querySelector('[data-create-submit]')).toBeDisabled();
      expect(forms[0].querySelector('[data-model-menu] [role="option"]')).toBeNull();
    } finally { timeline.kill(); }
  });

  it("isolates radio names and keeps target avatar stable across two side-by-side BotsDemo instances", async () => {
    const agents = ["codex", "claude"] as const;
    render(
      <div>
        <BotsDemo runtime={agents[0]} agents={agents} />
        <BotsDemo runtime={agents[1]} agents={agents} />
      </div>,
    );
    const [firstScene, secondScene] = screen.getAllByTestId("scene");
    const firstInputs = Array.from(firstScene.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    const secondInputs = Array.from(secondScene.querySelectorAll<HTMLInputElement>('input[type="radio"]'));
    expect(firstInputs.map((el) => el.name)).toEqual(["tutorial-runtime-codex", "tutorial-runtime-codex"]);
    expect(secondInputs.map((el) => el.name)).toEqual(["tutorial-runtime-claude", "tutorial-runtime-claude"]);
    const secondTimeline = botScene(secondScene, vi.fn());
    try {
      await act(async () => { secondTimeline.time(14, false); });
      expect(secondScene.querySelector('input[value="claude"]')).toBeChecked();
      expect(firstScene.querySelector('input[value="codex"]')).toBeChecked();
      expect(secondInputs.map((el) => el.name)).toEqual(["tutorial-runtime-claude", "tutorial-runtime-claude"]);
    } finally { secondTimeline.kill(); }
  });
});


describe("server invitation walkthrough", () => {
  it("creates Studio, directly invites both bots, waits for membership and resets", () => {
    render(<ServerDemo />);
    const root = screen.getByTestId("scene");
    const timeline = serverScene(root, vi.fn());
    try {
      act(() => { timeline.time(7.4, false); });
      expect(root.querySelector<HTMLInputElement>('[data-testid="community-create-server-name"]')!.value).toBe("Studio");
      act(() => { timeline.time(14.5, false); });
      expect(root.querySelector('[data-invite-recipient="milo"] button')!.textContent).toBe("Invited");
      expect(root.querySelector('[data-invite-recipient="nova"] button')!.textContent).toBe("Invite");
      act(() => { timeline.time(17, false); });
      expect(root.querySelector('[data-invite-recipient="nova"] button')!.textContent).toBe("Invited");
      expect(root.dataset.demoAction).toBe("invitations-sent");
      act(() => { timeline.time(24, false); });
      expect(root.dataset.demoAction).toBe("both-joined");
      expect(root.querySelector('[data-members-result]')!.textContent).toContain("Milo");
      expect(root.querySelector('[data-members-result]')!.textContent).toContain("Nova");
      act(() => { timeline.restart().pause().time(0.1, false); });
      expect(root.querySelector<HTMLInputElement>('[data-testid="community-create-server-name"]')!.value).toBe("");
      expect(root.querySelector('[data-invite-recipient="milo"] button')!.textContent).toBe("Invite");
      expect(root.querySelector('[data-invite-recipient="nova"] button')!.textContent).toBe("Invite");
    } finally { timeline.kill(); }
  });
});

describe("server message walkthrough", () => {
  it("selects both native mentions, types, sends and resets the draft on Replay", async () => {
    const { MessageDemo } = await import("../message-demo");
    const taskText = "Agree on roles, then wait for my task.";
    const { createScene } = await import("./message");
    render(<MessageDemo />);
    const root = screen.getByTestId("scene");
    const timeline = createScene(root, vi.fn());
    const draft = root.querySelector('[data-message-channel]')!;
    try {
      act(() => { timeline.time(4.6, false); });
      expect(draft.querySelector('[data-draft-text]')).toHaveTextContent("@Mi");
      expect(draft.querySelector<HTMLElement>('[data-mention-choice="0"]')!.style.visibility).toBe("visible");
      act(() => { timeline.time(7, false); });
      expect(draft.querySelector('[data-tutorial-editor]')).toHaveTextContent("@Milo");
      act(() => { timeline.time(8.8, false); });
      expect(draft.querySelector<HTMLElement>('[data-mention-choice="1"]')!.style.visibility).toBe("visible");
      act(() => { timeline.time(11.2, false); });
      expect(draft.querySelectorAll('.mention-highlight')).toHaveLength(2);
      act(() => { timeline.time(15.2, false); });
      expect(draft.querySelector('[data-draft-text]')).toHaveTextContent(taskText);
      expect(draft.querySelector('[aria-label="Send message"]')).toBeEnabled();
      act(() => { timeline.time(18, false); });
      expect(root.dataset.demoAction).toBe("message-posted");
      expect(root.querySelector('[data-message-result]')).toHaveTextContent(taskText);
      expect(root.querySelector('[data-message-result]')).toHaveTextContent("Gus");
      act(() => { timeline.restart().pause().time(0.1, false); });
      expect(draft.querySelectorAll('.mention-highlight')).toHaveLength(0);
      expect(draft.querySelector('[data-draft-text]')).toHaveTextContent("");
      expect(root.dataset.demoAction).toBe("open-channel");
    } finally { timeline.kill(); }
  });
});


describe("paused scene reconstruction", () => {
  it("returns to a visible opening frame after a paused camera rebuild", async () => {
    const { MessageDemo } = await import("../message-demo");
    const { createScene } = await import("./message");
    render(<MessageDemo />);
    const root = screen.getByTestId("scene");
    let timeline = createScene(root, vi.fn());
    try {
      act(() => { timeline.time(7, false); });
      act(() => { timeline.progress(0); timeline.kill(); root.querySelector("[data-message-channel]")!.dispatchEvent(new CustomEvent("tutorial-draft", { detail: { mentions: 0, text: "", popup: -1 } })); });
      expect(root.querySelector("[data-tutorial-editor]")).not.toHaveTextContent("@Milo");
      timeline = createScene(root, vi.fn());
      act(() => { timeline.progress(0.001, false); });
      expect(timeline.paused()).toBe(true);
      expect(root.querySelector<HTMLElement>('[data-demo-frame]')!.style.visibility).toBe("inherit");
      expect(root.querySelector('[data-tutorial-editor]')).not.toHaveTextContent("@Milo");
    } finally { timeline.kill(); }
  });
});
