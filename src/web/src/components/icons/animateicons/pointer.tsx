"use client";
import type { Variants } from "motion/react";
import { m } from "motion/react";
import { createAnimatedIcon } from "../animated-icon";

const POINTER_SILHOUETTE =
  "M6 14V4a2 2 0 0 1 4 0v5a2 2 0 0 1 4 0v1a2 2 0 0 1 4 0v1a2 2 0 1 1 4 0v3a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L6 14Z";

export const PointerIcon = createAnimatedIcon(["pointer"], function useArtwork(controls, duration) {
  const handVariants: Variants = {
    normal: { y: 0, rotate: 0, scale: 1 },
    animate: {
      y: [0, -1.6, 0.5, 0],
      rotate: [0, -5, 2, 0],
      scale: [1, 1.03, 0.98, 1],
      transition: {
        duration: 0.45 * duration,
        ease: "easeInOut",
        times: [0, 0.35, 0.72, 1],
      },
    },
  };
  return (
    <m.g
      variants={handVariants}
      animate={controls}
      initial="normal"
      style={{ transformBox: "view-box", transformOrigin: "12px 15px" }}
    >
      <path data-fill-layer="" d={POINTER_SILHOUETTE} stroke="none" />
      <path fill="none" d="M22 14a8 8 0 0 1-8 8" />
      <path fill="none" d="M18 11v-1a2 2 0 0 0-2-2a2 2 0 0 0-2 2" />
      <path fill="none" d="M14 10V9a2 2 0 0 0-2-2a2 2 0 0 0-2 2v1" />
      <path fill="none" d="M10 9.5V4a2 2 0 0 0-2-2a2 2 0 0 0-2 2v10" />
      <path
        fill="none"
        d="M18 11a2 2 0 1 1 4 0v3a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L7 15"
      />
    </m.g>
  );
});
