"use client"

export function BotTaskSpinner({
  dataSlot = "dm-bot-task-spinner",
  label,
}: {
  dataSlot?: string
  label?: string
} = {}) {
  return (
    <svg
      data-slot={dataSlot}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      viewBox="0 0 14 14"
      fill="none"
      className="size-2.5 text-(--status-online) animate-spin motion-reduce:animate-none"
    >
      <circle
        cx="7"
        cy="7"
        r="5"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1.9"
      />
      <path
        d="M7 2a5 5 0 0 1 4.33 7.5"
        stroke="currentColor"
        strokeWidth="1.9"
        strokeLinecap="round"
      />
    </svg>
  )
}
