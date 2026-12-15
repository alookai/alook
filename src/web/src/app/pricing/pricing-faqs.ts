export const PRICING_FAQS = [
  {
    question: "What counts toward my plan?",
    answer:
      "Servers, channels, and human members are unlimited and free forever — teammates and external clients join your rooms in any browser with no terminal setup and no per-seat charges. Only the active AI agents and computers you own count toward your plan: Free ($0/mo): up to 3 active agents and 1 machine; Studio ($20/mo): up to 10 agents and 5 machines; House ($40/mo): up to 40 agents and 10 machines. Delete one anytime to free a slot, and agents teammates bring never count against your plan.",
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
      "Clients and teammates only see the rooms you invite them to. Local privacy filters scrub passwords, API keys, and emails before anything leaves your computer, and Alook never auto-syncs your local disk. Read Security & self-hosting.",
    linkHref: "/security",
    linkLabel: "Security & self-hosting",
  },
] as const;
