"use client";

import { MousePointer2 } from "lucide-react";
import { requiresExplicitModel } from "@alook/shared/bot-model";
import { PublicBotCard, PublicConnectMachineFrames } from "@/components/public-preview/public-preview-cards";
import { PublicPreviewShell, PublicSheetOverlay } from "@/components/public-preview/public-preview-shell";
import { Button } from "@/components/ui/button";
import { useSceneEvent } from "@/hooks/use-scene-event";
import { defaultTutorialPair, tutorialAgents, type TutorialPair, type TutorialRuntime } from "@/lib/step-guides";
import { tutorialModel } from "./example-data";
import { DeferredDemo } from "./deferred-demo";
import { GuideBotFormFields, type GuideBotFormState } from "./guide-overlays";
import styles from "./guide.module.css";

export function ConnectDemo({ agents = defaultTutorialPair }: { agents?: TutorialPair }) {
  return (
    <DeferredDemo scene="connect" label="Connect your computer">
      <PublicConnectMachineFrames agents={agents} pointerClassName={styles.pointer} />
    </DeferredDemo>
  );
}

function BotForm({ runtime, count, agents }: { runtime: TutorialRuntime; count: number; agents: TutorialPair }) {
  const { ref, state } = useSceneEvent<GuideBotFormState>("tutorial-form", {
    name: "", runtime: agents[0], model: null, modelOpen: false,
  });
  const submitDisabled = !state.name || (requiresExplicitModel(state.runtime) && !state.model);
  return (
    <PublicPreviewShell scene="bots">
      <BotListContent count={count} agents={agents} />
      <PublicSheetOverlay
        title="Create a bot"
        footer={
          <>
            <Button variant="outline">Cancel</Button>
            <Button data-create-submit disabled={submitDisabled}>Create bot</Button>
          </>
        }
      >
        <div ref={ref} data-bot-form>
          <GuideBotFormFields
            state={state}
            targetRuntime={runtime}
            agents={agents}
            modelOption={tutorialModel}
            machineName="Studio Mac"
          />
        </div>
      </PublicSheetOverlay>
    </PublicPreviewShell>
  );
}

export function BotListContent({ count, agents = defaultTutorialPair }: { count: number; agents?: TutorialPair }) {
  const botRow = (name: string, seed: string, runtime: TutorialRuntime) => (
    <PublicBotCard
      name={name}
      seed={seed}
      runtime={runtime}
      modelName={requiresExplicitModel(runtime) ? tutorialModel : null}
    />
  );
  return (
    <div className="flex flex-1 flex-col gap-6 p-6">
      <header className="flex items-center justify-between">
        <div className="text-xl font-medium">My Bots</div>
        <Button data-bot-entry>Create a bot</Button>
      </header>
      {count > 0 && botRow("Milo", "milo", agents[0])}
      {count > 1 && botRow("Nova", "nova", agents[1])}
    </div>
  );
}

export function BotsDemo({ runtime, agents = defaultTutorialPair }: { runtime: TutorialRuntime; agents?: TutorialPair }) {
  const count = runtime === agents[0] ? 0 : 1;
  return (
    <DeferredDemo scene="bots" label={`Create your ${tutorialAgents[runtime].name} bot`}>
      <div
        data-demo-frame
        data-bot-runtime={runtime}
        data-bot-name={count === 0 ? "Milo" : "Nova"}
        data-initial-runtime={agents[0]}
      >
        <PublicPreviewShell scene="bots"><BotListContent count={count} agents={agents} /></PublicPreviewShell>
      </div>
      <div data-demo-frame data-motion-center-y={requiresExplicitModel(runtime) ? "" : undefined}>
        <BotForm runtime={runtime} count={count} agents={agents} />
      </div>
      <div data-demo-frame>
        <PublicPreviewShell scene="bots"><BotListContent count={count + 1} agents={agents} /></PublicPreviewShell>
      </div>
      <MousePointer2 className={styles.pointer} data-demo-pointer size={30} fill="var(--background)" />
    </DeferredDemo>
  );
}
