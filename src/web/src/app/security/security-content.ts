export const LOCAL_ITEMS = [
  "Local files, folders, documents, and secrets stay on your computer.",
  "Your AI tools (like Claude Code, Codex, or Cursor) run locally using your existing plan.",
  "Privacy filters strip passwords, keys, emails, and phone numbers on your computer before anything is sent, with rules stored in private local settings.",
  "Nothing syncs from your disk automatically. Files only appear in chat when you or an agent explicitly attach them.",
] as const

export const SHARED_ITEMS = [
  "Messages, threads, and explicit file attachments shared inside channels and DMs.",
  "Server and channel member rosters, roles, and per-channel access permissions.",
  "Machine pairing status and queued messages so your AI catches up when your computer wakes.",
] as const

export const SECURITY_FAQS = [
  {
    question: "Do non-technical teammates or clients need to install anything?",
    answer: "No. Teammates and external clients open Alook in any browser or phone app. Only the person hosting a local AI installs the lightweight desktop app.",
  },
  {
    question: "What happens if I close my laptop?",
    answer: "Start on the laptop you already use. Your AI responds while your computer is awake and queues messages while you are away, then catches up when you open it. Need it on 24/7 later? Move it to an office computer or server anytime.",
  },
  {
    question: "Can teammates browse files on my computer?",
    answer: "No. Clients and teammates only see the rooms you invite them to and attachments explicitly posted there. They never see your local folders or run commands on your computer.",
  },
] as const

export const SELF_HOST_COMMANDS = [
  { command: "npx @alook/app onboard", detail: "Install to ~/.alook/self-hosted/, generate secrets, run local SQLite migrations, start services, and pair your machine." },
  { command: "npx @alook/app start | stop", detail: "Start or stop the local web (:15210), email (:15211), WebSocket (:15212), and wake (:15213) services." },
  { command: "npx @alook/app update", detail: "Upgrade local services and apply pending database migrations without overwriting secrets." },
  { command: "npx @alook/app daemon status", detail: "Inspect paired local machines and running agent runtimes." },
] as const
