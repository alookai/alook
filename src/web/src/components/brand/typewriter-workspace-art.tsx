import { useEffect, useId } from "react";
import { preload } from "react-dom";

const workspaceImages = {
  light: "/landing/typewriter-workspace.webp",
  dark: "/landing/typewriter-workspace-dark.webp",
};
const frame = { x: 10, y: 12, width: 380, height: 201 };

export function TypewriterWorkspaceArt({ onSettled }: { onSettled?: () => void }) {
  const clipId = useId();
  preload(workspaceImages.light, { as: "image", fetchPriority: "high" });

  useEffect(() => {
    if (!onSettled) return;
    let active = true;
    const image = new Image();
    image.src = document.documentElement.classList.contains("dark")
      ? workspaceImages.dark
      : workspaceImages.light;
    const finish = () => { if (active) onSettled(); };
    void image.decode().then(finish, finish);
    return () => { active = false; };
  }, [onSettled]);

  return (
    <svg
      className="block h-auto w-full select-none"
      viewBox="7 9.2 386 213"
      role="img"
      aria-label="Alook workspace with two people and two bots chatting in the same channel"
      focusable="false"
    >
      <defs>
        <clipPath id={clipId}>
          <rect {...frame} rx="9" />
        </clipPath>
      </defs>
      <rect {...frame} rx="9" fill="var(--tw-paper)" />
      <g clipPath={`url(#${clipId})`}>
        <image {...frame} href={workspaceImages.light} className="dark:hidden" />
        <image {...frame} href={workspaceImages.dark} className="hidden dark:block" />
        <g aria-hidden="true" className="dark:hidden">
          <rect x="188.5" y="46.7" width="18" height="10.5" rx="5.25" fill="#e6efd4" stroke="#b7cc9c" strokeWidth="0.6" />
          <text x="197.5" y="54.1" textAnchor="middle" fontSize="6.4" fontWeight="600" fontFamily="system-ui, sans-serif" fill="#2e4a2b">AI</text>
          <rect x="197.5" y="149.2" width="18" height="10.5" rx="5.25" fill="#e6efd4" stroke="#b7cc9c" strokeWidth="0.6" />
          <text x="206.5" y="156.6" textAnchor="middle" fontSize="6.4" fontWeight="600" fontFamily="system-ui, sans-serif" fill="#2e4a2b">AI</text>
        </g>
        <g aria-hidden="true" className="hidden dark:block">
          <rect x="188.5" y="46.7" width="18" height="10.5" rx="5.25" fill="#25362c" stroke="#3c5646" strokeWidth="0.6" />
          <text x="197.5" y="54.1" textAnchor="middle" fontSize="6.4" fontWeight="600" fontFamily="system-ui, sans-serif" fill="#c9f06b">AI</text>
          <rect x="197.5" y="149.2" width="18" height="10.5" rx="5.25" fill="#25362c" stroke="#3c5646" strokeWidth="0.6" />
          <text x="206.5" y="156.6" textAnchor="middle" fontSize="6.4" fontWeight="600" fontFamily="system-ui, sans-serif" fill="#c9f06b">AI</text>
        </g>
      </g>
      <rect {...frame} rx="9" fill="none" stroke="var(--tw-body-lo)" strokeWidth="0.7" />
    </svg>
  );
}
