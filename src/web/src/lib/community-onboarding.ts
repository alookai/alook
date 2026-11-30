"use client";

import { captureAnalyticsOwner } from "./analytics-owner";
import { captureProductAnalytics } from "@/lib/product-analytics";

import { useSelector } from "@tanstack/react-store";
import { useCommunityRuntime, type CommunityRuntime } from "@/stores/community/runtime";
import type { OnboardingInitializationProtocol } from "./community/models/onboarding";

import {
  trackCommunityOnboardingSkipped,
  trackCommunityOnboardingStageCompleted,
  trackCommunityOnboardingStarted,
  type CommunityOnboardingStage,
} from "@/lib/analytics";

type JourneyResources = {
  setupMode?: "agent" | "manual";
  harness?: string;
  machineId?: string;
  model?: string | null;
  identity?: string;
};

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
  trackCommunityOnboardingStageCompleted(expected, assertCurrent);
  return next;
}

export function updateCommunityOnboardingInitialization(runtime: CommunityRuntime, update: (current: OnboardingInitializationProtocol) => OnboardingInitializationProtocol) {
  const current = readCommunityOnboardingState(runtime);
  if (current?.stage !== "initializing") throw new DOMException("Retired onboarding initialization", "AbortError");
  return publish(runtime, { ...current, initialization: update(current.initialization ?? { checkpoint: {}, step: "creating-bots", result: null, pendingDestination: null }) });
}

export function switchCommunityOnboardingSetup(runtime: CommunityRuntime, setupMode: "agent" | "manual") {
  const current = readCommunityOnboardingState(runtime);
  if (!current?.harness || !["machine", "model", "identity"].includes(current.stage)) return current;
  return publish(runtime, { ...current, stage: "machine", setupMode });
}

export function recoverCommunityOnboardingHarness(runtime: CommunityRuntime) {
  const currentState = readCommunityOnboardingState(runtime);
  if (currentState?.status !== "active" || currentState.stage !== "machine") {
    return currentState;
  }
  const {
    harness: _harness,
    machineId: _machineId,
    ...retainedState
  } = currentState;
  return publish(runtime, { ...retainedState, stage: "harness" });
}

export function switchCommunityOnboardingHarness(runtime: CommunityRuntime, harness: string) {
  const currentState = readCommunityOnboardingState(runtime);
  if (currentState?.status !== "active" || currentState.stage !== "machine") {
    return currentState;
  }
  const { machineId: _machineId, ...retainedState } = currentState;
  return publish(runtime, { ...retainedState, harness, stage: "machine" });
}

export function completeCommunityOnboarding(runtime: CommunityRuntime, pathname?: string) {
  const currentState = readCommunityOnboardingState(runtime);
  if (currentState?.status !== "active" || currentState.stage !== "initializing") {
    return currentState;
  }
  const protocol = currentState.initialization;
  const result = protocol?.result;
  if (!result || protocol.pendingDestination !== `/c/channels/${result.serverId}/${result.publicChannelId}` || pathname !== protocol.pendingDestination) return currentState;
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  publish(runtime, null);
  trackCommunityOnboardingStageCompleted("initializing", assertCurrent);
  void captureProductAnalytics({ event: "community_onboarding_completed" }, assertCurrent);
  return null;
}

export function finishCommunityOnboardingAgentSetup(runtime: CommunityRuntime) {
  const state = readCommunityOnboardingState(runtime);
  if (state?.stage !== "machine" || state.setupMode !== "agent") return state;
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  publish(runtime, null);
  trackCommunityOnboardingStageCompleted("machine", assertCurrent);
  void captureProductAnalytics({ event: "community_onboarding_completed" }, assertCurrent);
  return null;
}

export function skipCommunityOnboarding(runtime: CommunityRuntime) {
  const currentState = readCommunityOnboardingState(runtime);
  if (!currentState) return null;
  const stage = currentState.stage;
  const assertCurrent = captureAnalyticsOwner(runtime.lifecycle);
  publish(runtime, null);
  trackCommunityOnboardingSkipped(stage, assertCurrent);
  return null;
}

export function useCommunityOnboarding() {
  return useSelector(useCommunityRuntime().ui, (state) => state.onboardingState);
}
