"use client";

import { tutorialModel } from "./example-data";

import { MousePointer2 } from "lucide-react";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { LandingShellMotion, PrototypeSheet } from "@/components/home/landing-shell-motion";
import { CONNECT_SAMPLE_MACHINE, ConnectMachineFrames } from "@/components/home/faq-connect-machine-replay";
import { CommunityPreviewNavigation } from "@/components/community/shell/community-preview-navigation";
import { BotFormFields } from "@/components/community/bots/bot-form-fields";
import { BotRuntimeFields } from "@/components/community/bots/bot-runtime-fields";
import { BotMachineField } from "@/components/community/bots/bot-machine-field";
import { BotCardView } from "@/components/community/bots/bot-card-view";
import { Button } from "@/components/ui/button";
import { SheetHeader, SheetBody, SheetFooter } from "@/components/ui/sheet";
import { requiresExplicitModel } from "@alook/shared";
import { defaultTutorialPair, tutorialAgents, type TutorialPair, type TutorialRuntime } from "@/lib/step-guides";
import { DeferredDemo } from "./deferred-demo";
import styles from "./guide.module.css";

const ignore = () => {};
const machine = CONNECT_SAMPLE_MACHINE;

function Pointer() {
  return <MousePointer2 className={styles.pointer} data-demo-pointer size={30} fill="var(--background)" />;
}

function HomeScreen({ page, children }: { page: "Machines" | "My Bots"; children: ReactNode }) {
  return <CommunityPreviewNavigation value={true}><LandingShellMotion userAvatar="avatar:beam:tutorial-gus" scene={page === "Machines" ? "machine" : "provider"} beat={0}>{children}</LandingShellMotion></CommunityPreviewNavigation>;
}

export function ConnectDemo({ agents = defaultTutorialPair }: { agents?: TutorialPair }) {
  return <DeferredDemo scene="connect" label="Connect your computer"><ConnectMachineFrames agents={agents} /></DeferredDemo>;
}

function BotForm({ runtime, count, agents }: { runtime: TutorialRuntime; count: number; agents: TutorialPair }) {
  const root = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<{ name: string; runtime: TutorialRuntime; model: string | null; modelOpen: boolean }>({ name: "", runtime: agents[0], model: null, modelOpen: false });
  const [menuContainer, setMenuContainer] = useState<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const element = root.current!;
    const update = (event: Event) => setState((current) => ({ ...current, ...(event as CustomEvent).detail }));
    element.addEventListener("tutorial-form", update);
    element.querySelector('input[placeholder="Name your bot"]')?.setAttribute("data-name-field", "");
    element.querySelector('[data-testid="bot-machine-picker"] label')?.setAttribute("data-machine", "");
    return () => element.removeEventListener("tutorial-form", update);
  }, []);
  return <HomeScreen page="My Bots"><BotListContent count={count} agents={agents} /><PrototypeSheet label="Create a bot">
    <SheetHeader><div className="text-lg font-semibold">Create a bot</div></SheetHeader>
    <SheetBody><div ref={root} data-bot-form className="flex flex-col gap-6">
      <BotFormFields avatarDraft={{ kind: "procedural", image: `avatar:beam:${runtime}` }} onAvatarChange={ignore} name={state.name} setName={ignore} onShuffle={ignore} description="" setDescription={ignore} />
      <BotMachineField machines={[{ ...machine, availableRuntimes: agents.map(id => ({ id, status: "healthy" })) }]} machineId={machine.id} onChange={ignore} radioName={`tutorial-machine-${runtime}`} />
      <BotRuntimeFields options={agents.map(id => ({ id, unhealthy: false, ...(requiresExplicitModel(id) ? { reasoning: { updateMode: "live_next_turn" as const, models: [{ id: tutorialModel, displayName: "Example model", supportedReasoningEfforts: [] }] } } : {}) }))} runtime={state.runtime} model={state.model} modelMenu={{ open: state.modelOpen, container: menuContainer }} onRuntimeChange={ignore} onModelChange={ignore} radioName={`tutorial-runtime-${runtime}`} motionTargetPrefix="tutorial-runtime" />
      <div ref={setMenuContainer} data-model-menu />
    </div></SheetBody>
    <SheetFooter><Button variant="outline">Cancel</Button><Button data-create-submit disabled={!state.name || (requiresExplicitModel(state.runtime) && !state.model)}>Create bot</Button></SheetFooter>
  </PrototypeSheet></HomeScreen>;
}

export function BotListContent({ count, agents = defaultTutorialPair }: { count: number; agents?: TutorialPair }) {
  return <div className="flex flex-1 flex-col gap-6 p-6"><header className="flex items-center justify-between"><div className="text-xl font-medium">My Bots</div><Button data-bot-entry>Create a bot</Button></header>
    {count > 0 && <BotCardView bot={{ id: "tutorial-milo", name: "Milo", image: "avatar:beam:milo", runtime: agents[0], modelName: requiresExplicitModel(agents[0]) ? tutorialModel : null }} online statusKnown />}{count > 1 && <BotCardView bot={{ id: "tutorial-nova", name: "Nova", image: "avatar:beam:nova", runtime: agents[1], modelName: requiresExplicitModel(agents[1]) ? tutorialModel : null }} online statusKnown />}
  </div>;
}

export function BotsDemo({ runtime, agents = defaultTutorialPair }: { runtime: TutorialRuntime; agents?: TutorialPair }) {
  const count = runtime === agents[0] ? 0 : 1;
  return <DeferredDemo scene="bots" label={`Create your ${tutorialAgents[runtime].name} bot`}>
    <div data-demo-frame data-bot-runtime={runtime} data-bot-name={count === 0 ? "Milo" : "Nova"} data-initial-runtime={agents[0]}><HomeScreen page="My Bots"><BotListContent count={count} agents={agents} /></HomeScreen></div>
    <div data-demo-frame data-motion-center-y={requiresExplicitModel(runtime) ? "" : undefined}><BotForm runtime={runtime} count={count} agents={agents} /></div>
    <div data-demo-frame><HomeScreen page="My Bots"><BotListContent count={count + 1} agents={agents} /></HomeScreen></div>
    <Pointer />
  </DeferredDemo>;
}
