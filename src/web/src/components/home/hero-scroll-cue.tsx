"use client";

import { useAtom, useCreateAtom } from "@tanstack/react-store";
import { useEffect, useRef } from "react";
import * as m from "#paraglide/messages";
import { landingScrollTop } from "./use-landing-scroll-snap";
import styles from "./hero-scroll-cue.module.css";

export function HeroScrollCue({ targetId }: { targetId: string }) {
  const ref = useRef<HTMLAnchorElement>(null);
  const [active, setActive] = useAtom(useCreateAtom(false));

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    let visible = false;
    const update = () => setActive(visible && !document.hidden);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry.isIntersecting;
      update();
    });
    observer.observe(element);
    document.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", update);
    };
  }, [setActive]);

  return (
    <a
      ref={ref}
      href={`#${targetId}`}
      className={styles.cue}
      aria-label={m.home_hero_scroll_aria()}
      onClick={(event) => {
        const target = document.getElementById(targetId);
        if (!target) return;
        event.preventDefault();
        // Focus first: Safari cancels a smooth scroll when focus() runs right after it, even with preventScroll.
        target.focus({ preventScroll: true });
        const behavior = window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth";
        window.scrollTo({ top: landingScrollTop(target), behavior });
      }}
    >
      <svg viewBox="0 0 24 24" width="24" height="24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ animationPlayState: active ? "running" : "paused" }}>
        <path d="M12 4v16m-6-6 6 6 6-6" />
      </svg>
    </a>
  );
}
