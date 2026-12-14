"use client";

import { captureAnalyticsOwner } from "./analytics-owner";
import { captureProductAnalytics } from "@/lib/product-analytics";

import { useEffect } from "react";
import { useSelector } from "@tanstack/react-store";
import { useCommunityRuntime, type CommunityRuntime } from "@/stores/community/runtime";
import type { OnboardingInitializationProtocol } from "./community/models/onboarding";

import {
  trackCommunityOnboardingSkipped,
  trackCommunityOnboardingStageCompleted,
  trackCommunityOnboardingStarted,
  type CommunityOnboardingStage,
} from "@/lib/analytics";
import type { OnboardingAnalyticsContext } from "@/lib/product-analytics-contract";

type JourneyResources = {
  setupMode?: "agent" | "manual";
  harness?: string;
  machineId?: string;
  model?: string | null;
  promptCopied?: boolean;
};

function onboardingContext(state: JourneyResources): OnboardingAnalyticsContext {
  return {
    ...(state.setupMode ? { setupMode: state.setupMode } : {}),
    ...(state.harness ? { harness: state.harness } : {}),
  };
}

export type CommunityOnboardingState = {
  status: "active";
  stage: CommunityOnboardingStage;
  initialization?: OnboardingInitializationProtocol;
} & JourneyResources;

function publish(runtime: CommunityRuntime, state: CommunityOnboardingState | null) {
  if (!runtime.lifecycle.get().active) throw new DOMException("Retired onboarding owner", "AbortError");
  runtime.ui.setState((current) => ({ ...current, onboardingState: state }));
  return state;
}

export function readCommunityOnboardingState(runtime: CommunityRuntime) {
  return runtime.ui.get().onboardingState;
}

export function startCommunityOnboarding(runtime: CommunityRuntime) {
  const currentState = readCommunityOnboardingState(runtime);
  if (currentState) return currentState;
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  const next: CommunityOnboardingState = { status: "active", stage: "harness" };
  publish(runtime, next);
  trackCommunityOnboardingStarted(assertCurrent);
  return next;
}

export function advanceCommunityOnboarding(
  runtime: CommunityRuntime,
  expected: CommunityOnboardingStage,
  nextStage: CommunityOnboardingStage,
  resources: JourneyResources = {},
) {
  const currentState = readCommunityOnboardingState(runtime);
  if (currentState?.status !== "active" || currentState.stage !== expected) {
    return currentState;
  }
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  const next: CommunityOnboardingState = {
    ...currentState,
    ...resources,
    status: "active",
    stage: nextStage,
  };
  publish(runtime, next);
  trackCommunityOnboardingStageCompleted(expected, assertCurrent, onboardingContext(next));
  return next;
}

export function trackCommunityOnboardingPromptCopied(runtime: CommunityRuntime) {
  const currentState = readCommunityOnboardingState(runtime);
  if (
    currentState?.status !== "active"
    || currentState.stage !== "machine"
    || currentState.setupMode !== "agent"
    || currentState.promptCopied
  ) {
    return currentState;
  }
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  const next: CommunityOnboardingState = { ...currentState, promptCopied: true };
  publish(runtime, next);
  trackCommunityOnboardingStageCompleted("prompt_copied", assertCurrent, onboardingContext(next));
  return next;
}

export function updateCommunityOnboardingInitialization(runtime: CommunityRuntime, update: (current: OnboardingInitializationProtocol) => OnboardingInitializationProtocol) {
  const current = readCommunityOnboardingState(runtime);
  if (current?.stage !== "initializing") throw new DOMException("Retired onboarding initialization", "AbortError");
  return publish(runtime, { ...current, initialization: update(current.initialization ?? { checkpoint: {}, step: "creating-butler", result: null, pendingDestination: null }) });
}

export function switchCommunityOnboardingSetup(runtime: CommunityRuntime, setupMode: "agent" | "manual") {
  const current = readCommunityOnboardingState(runtime);
  if (!current?.harness || !["machine", "model"].includes(current.stage)) return current;
  const { promptCopied: _promptCopied, ...retainedState } = current;
  return publish(runtime, { ...retainedState, stage: "machine", setupMode });
}

export function recoverCommunityOnboardingHarness(runtime: CommunityRuntime) {
  const currentState = readCommunityOnboardingState(runtime);
  if (currentState?.status !== "active" || currentState.stage !== "machine") {
    return currentState;
  }
  const {
    harness: _harness,
    machineId: _machineId,
    promptCopied: _promptCopied,
    ...retainedState
  } = currentState;
  return publish(runtime, { ...retainedState, stage: "harness" });
}

export function switchCommunityOnboardingHarness(runtime: CommunityRuntime, harness: string) {
  const currentState = readCommunityOnboardingState(runtime);
  if (currentState?.status !== "active" || currentState.stage !== "machine") {
    return currentState;
  }
  const { machineId: _machineId, promptCopied: _promptCopied, ...retainedState } = currentState;
  return publish(runtime, { ...retainedState, harness, stage: "machine" });
}

export function completeCommunityOnboarding(runtime: CommunityRuntime, pathname?: string) {
  const currentState = readCommunityOnboardingState(runtime);
  if (currentState?.status !== "active" || currentState.stage !== "initializing") {
    return currentState;
  }
  const protocol = currentState.initialization;
  const result = protocol?.result;
  if (!result || protocol.pendingDestination !== `/c/me/${result.dmChannelId}` || pathname !== protocol.pendingDestination) return currentState;
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  const context = onboardingContext({ ...currentState, setupMode: currentState.setupMode ?? "manual" });
  publish(runtime, null);
  trackCommunityOnboardingStageCompleted("initializing", assertCurrent, context);
  void captureProductAnalytics({ event: "community_onboarding_completed", ...context }, assertCurrent);
  return null;
}

export function finishCommunityOnboardingAgentSetup(runtime: CommunityRuntime) {
  const state = readCommunityOnboardingState(runtime);
  if (state?.stage !== "machine" || state.setupMode !== "agent") return state;
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  const context = onboardingContext({ ...state, setupMode: "agent" });
  publish(runtime, null);
  trackCommunityOnboardingStageCompleted("machine", assertCurrent, context);
  void captureProductAnalytics({ event: "community_onboarding_completed", ...context }, assertCurrent);
  return null;
}

export function skipCommunityOnboarding(runtime: CommunityRuntime) {
  const currentState = readCommunityOnboardingState(runtime);
  if (!currentState) return null;
  const stage = currentState.stage;
  const context = onboardingContext(currentState);
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  publish(runtime, null);
  trackCommunityOnboardingSkipped(stage, assertCurrent, context);
  return null;
}

export function useCommunityOnboarding() {
  return useSelector(useCommunityRuntime().ui, (state) => state.onboardingState);
}

export function useCommunityOnboardingCompletion(pathname: string) {
  const runtime = useCommunityRuntime();
  const pendingDestination = useCommunityOnboarding()?.initialization?.pendingDestination;

  useEffect(() => {
    if (!pendingDestination || pathname !== pendingDestination) return;
    completeCommunityOnboarding(runtime, pathname);
  }, [pathname, pendingDestination, runtime]);
}
