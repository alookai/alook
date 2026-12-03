import { useSyncExternalStore } from "react";

// True when the primary input is a precise pointer that can hover (mouse /
// trackpad), false on touch / coarse pointers. Used to pick the per-message
// action affordance: hover-reveal toolbar on hover-capable devices, long-press
// action sheet on touch — keyed off INPUT CAPABILITY, not viewport width, so a
// touch laptop gets the sheet and a narrow desktop window stays on hover.
//
// Defaults to `true` on SSR (no matchMedia); the toolbar is the safe default —
// it's hidden until hover anyway.
const QUERY = "(hover: hover) and (pointer: fine)";

const listeners = new Set<() => void>();
let currentMql: MediaQueryList | null = null;
let cachedMatches = true;
let attached = false;

function handleMediaChange() {
  const next = currentMql?.matches ?? true;
  if (next === cachedMatches) return;
  cachedMatches = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  if (!attached && typeof window !== "undefined" && typeof window.matchMedia === "function") {
    currentMql = window.matchMedia(QUERY);
    cachedMatches = currentMql.matches;
    currentMql.addEventListener?.("change", handleMediaChange);
    attached = true;
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && attached) {
      currentMql?.removeEventListener?.("change", handleMediaChange);
      currentMql = null;
      attached = false;
      cachedMatches = true;
    }
  };
}

function getSnapshot(): boolean {
  if (attached) return cachedMatches;
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true;
  return window.matchMedia(QUERY).matches;
}

const getServerSnapshot = () => true;

export function useHoverCapable(): boolean {
  return useSyncExternalStore(subscribe, getSnapshot, getServerSnapshot);
}
