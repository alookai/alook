"use client";
import type { Variants } from "motion/react";
import { m } from "motion/react";
import { createAnimatedIcon } from "../animated-icon";
export const BotOffIcon = createAnimatedIcon(["bot-off"], function useArtwork(controls, duration) {
    const bodyVariants: Variants = {
        normal: { opacity: 1 },
        animate: {
            opacity: [1, 0.45, 1],
            transition: { duration: 0.7 * duration, ease: "easeInOut" },
        },
    };
    const slashVariants: Variants = {
        normal: { strokeDashoffset: 0 },
        animate: {
            strokeDashoffset: [31, 0],
            transition: {
                duration: 0.45 * duration,
                ease: "easeInOut",
                delay: 0.1 * duration,
            },
        },
    };
    return (<m.g animate={controls} initial="normal" style={{ transformBox: "view-box", transformOrigin: "12px 12px" }}>
      <m.g variants={bodyVariants}>
       <path d="M13.67 8H18a2 2 0 0 1 2 2v4.33"/>
       <path d="M2 14h2"/>
       <path d="M20 14h2"/>
       <path d="M8 8H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h12a2 2 0 0 0 1.414-.586"/>
       <path d="M9 13v2"/>
       <path d="M9.67 4H12v2.33"/>
      </m.g>
      <m.path d="M2 2 22 22" strokeDasharray="30 200" strokeDashoffset="0" variants={slashVariants}/>
     </m.g>);
});
