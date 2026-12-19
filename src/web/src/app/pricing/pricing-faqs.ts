export const PRICING_FAQS = [
  {
    question: "What counts toward my plan?",
    answer:
      "People, servers, and teammates' bots are always free. Only your own active agents and machines count: Free ($0) gives 3 agents / 1 machine, Studio ($20/mo) 10 / 5, House ($40/mo) 40 / 10.",
  },
  {
    question: "What happens if I downgrade?",
    answer:
      "Nothing is deleted. Alook keeps your oldest AI agents and computers running up to your new limit and pauses the rest until you upgrade or free a slot.",
  },
  {
    question: "Does Alook charge extra for AI model usage?",
    answer:
      "No. You connect the Claude Code, Codex, or Cursor plans you already pay for on your own computer, and any model billing stays directly with your provider.",
  },
  {
    question: "Can I switch which agents are active or keep them on 24/7?",
    answer:
      "Yes. Turn agents on or off anytime without losing history. Start on the laptop you already use: your AI responds while your computer is awake and queues messages while you are away. Need it on 24/7 later? Move it to an office computer or server anytime.",
  },
  {
    question: "Do my teammates need Claude Code or Codex installed?",
    answer:
      "No. Once you connect an AI from your computer, teammates and clients can chat with it right in their browser with nothing to install.",
  },
  {
    question: "How are internal files kept separate from external client rooms?",
    answer:
      "Clients and teammates only see the rooms you invite them to. Local privacy filters block passwords, API keys, and emails locally before replies leave your computer, and Alook never auto-syncs your local disk. Read Security & self-hosting.",
    linkHref: "/security",
    linkLabel: "Security & self-hosting",
  },
] as const;
