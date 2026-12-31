"use client";

import { useCallback, useEffect, useRef, useSyncExternalStore } from "react";
import { brand_typewriter_workspace_alt } from "#paraglide/messages/brand_typewriter_workspace_alt";
import { useTheme } from "next-themes";

const workspaceImages = {
  light: "/landing/typewriter-workspace.webp",
  dark: "/landing/typewriter-workspace-dark.webp",
};

const emptySubscribe = () => () => {};

function useHydrated(): boolean {
  return useSyncExternalStore(
    emptySubscribe,
    () => true,
    () => false,
  );
}

export function TypewriterWorkspaceArt({
  onSettled,
  alt = brand_typewriter_workspace_alt(),
}: {
  onSettled?: () => void;
  alt?: string;
}) {
  const { theme } = useTheme();
  const hydrated = useHydrated();
  const imgRef = useRef<HTMLImageElement>(null);
  const settledRef = useRef(false);

  const settle = useCallback(() => {
    if (settledRef.current) return;
    settledRef.current = true;
    onSettled?.();
  }, [onSettled]);

  useEffect(() => {
    if (!onSettled || settledRef.current) return;
    const img = imgRef.current;
    if (!img) return;
    let active = true;
    const finish = () => {
      if (active) settle();
    };
    if (img.complete) {
      if (typeof img.decode === "function") {
        void img.decode().then(finish, finish);
      } else {
        finish();
      }
    }
    return () => {
      active = false;
    };
  }, [onSettled, settle]);

  const explicitTheme = hydrated && (theme === "light" || theme === "dark") ? theme : null;
  const imgElement = (
    <img
      ref={imgRef}
      src={explicitTheme === "dark" ? workspaceImages.dark : workspaceImages.light}
      alt={alt}
      width={760}
      height={402}
      fetchPriority="high"
      decoding="async"
      draggable={false}
      onLoad={() => {
        const img = imgRef.current;
        if (img && typeof img.decode === "function") {
          void img.decode().then(settle, settle);
        } else {
          settle();
        }
      }}
      onError={settle}
      className="block size-full object-cover"
    />
  );

  return (
    <div className="tw-workspace-art relative block w-full select-none">
      <div className="tw-workspace-frame">
        {explicitTheme ? (
          imgElement
        ) : (
          <picture className="block size-full">
            <source media="(prefers-color-scheme: dark)" srcSet={workspaceImages.dark} />
            {imgElement}
          </picture>
        )}
        <span
          aria-hidden="true"
          className="tw-workspace-ai-badge"
          style={{ left: "46.97%", top: "17.26%" }}
        >
          AI
        </span>
        <span
          aria-hidden="true"
          className="tw-workspace-ai-badge"
          style={{ left: "49.34%", top: "68.26%" }}
        >
          AI
        </span>
      </div>
    </div>
  );
}
