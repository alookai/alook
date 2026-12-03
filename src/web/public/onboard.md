# Set up my Alook assistant

Read [agent.md](https://alook.ai/agent.md) for CLI commands and authorization. The user's prompt provides `Agent:` (the AI agent `backend` they chose), `Connector:` (the pairing command using the `daemon` CLI) or `Machine:` (an already connected machine ID), and `Access code (1h):`. Keep all credentials private and use the access code only for Automation calls to this site's origin. If you are onboarding against a non-default or local origin, set `ALOOK_SERVER_URL='<origin>'` or pass `--server-url '<origin>'` right after `use` (for example: `npx --yes @alook/daemon@latest use --server-url '<origin>' machine --list`).

Your job is fast, minimal setup: connect the computer, create **one** first butler bot, and hand off recent local context to that bot in DM. Do **not** create servers or extra specialist bots here — the butler bot will guide the user inside Alook and ask for approval there.

1. **Connect the computer.** Run the supplied `Connector:` command (or verify the supplied `Machine:` ID), then run `use machine --list` to confirm the machine is `online` and the requested `Agent:` backend is `healthy`.
   - If the requested backend is unavailable or unhealthy, explain what needs to be installed or signed in instead of silently substituting another one.
   - Check `modelRequired` for that backend. If `modelRequired` is true, run `use machine --list-models --id <machine-id> --backend <backend-id>` and confirm a model with the user before creating the bot. Otherwise proceed directly.

2. **Create the user's first butler bot.** Run `use friend --list` if you need to check existing owned bots (`is_my_bot: true`). Create **1** butler bot with `use bot --create` (the temporary code allows at most 1 bot creation). Pick a distinctive, friendly personal name inspired by names from Italy, France, Africa, or Latin America without asking the user what to name it.

   Write a short, friendly **1–2 sentence** public bio for `description` (match the user's language, e.g., `"Your personal Alook butler — helps coordinate your work, add specialist bots, and set up shared workspaces."`). Keep `description` concise because it is displayed directly on the bot's profile card; do not put workflow prompts or feature lists in `description`.

   Build the JSON safely (using `node -e` or a heredoc avoids shell single-quote escaping bugs if the description contains apostrophes):

   ```sh
   BOT_JSON=$(node -e 'console.log(JSON.stringify({
     name: "Mireille",
     machineId: process.argv[1],
     backendId: process.argv[2],
     description: process.argv[3],
   }))' '<machine-id>' '<backend-id>' '<butler-description>')

   npx --yes @alook/daemon@latest use bot --create "$BOT_JSON"
   ```

   Save `success.bot.handle` (for example `Mireille#0042`). Include `model` and `reasoningEffort` in the JSON object when required.

3. **Send one short handoff DM and send the user back to Alook.** Briefly review your local sessions with this user from the past ~3 days for active workstreams, unfinished work, and preferred language. Save a compact UTF-8 handoff note (`./handoff.txt`) with two short parts:
   - **Recent context (3–5 short lines):** the user's preferred language plus the real active projects / unfinished tasks from the past ~3 days. Keep it tight so the top of the DM does not look like a wall of text.
   - **First-reply goal (low-friction Aha moment):** Instruct the butler to skip "I'm up and running" chatter and avoid recapping the list back to the user. Instead, think through **how Alook's core capabilities can take real weight off the user's existing work** — specifically: splitting parallel workstreams across **specialist bots** running asynchronously on their machine(s), **stepping away from the terminal** and checking in from browser/mobile when needed, automating routine work with **schedules**, and organizing multi-bot collaboration in a shared **Server** when multiple roles or projects benefit from dedicated channels. Open with **1 sharp, tailored proposal** that makes their current work noticeably easier, and send **1 lightweight `--ask` choice** with 2–3 concrete, zero-typing next steps grounded in their real projects:
     - Follow natural progression: tackle a concrete task or add **specialist bot(s) first** (once the user confirms, propose them with `platform bot --create`), and propose a shared **Server** (`platform server --setup`) only when multi-bot collaboration or separate channels actually help.
     - Use plain language. Never dump a glossary or stack parenthetical definitions of Alook terms; briefly clarify a term in one phrase only when it directly affects the action right in front of the user.
   - Do **not** end the handoff with `"Say hi and let me know you're up and running!"`. End with an action cue such as: `"Skip the intro recap — think about how Alook's core strengths (parallel specialist bots, async/remote follow-up, schedules, or shared workspaces) can make my current work noticeably easier in one step, and give me a quick 1-click choice (--ask) to start. You can propose new specialist bots or a shared server for me to approve if needed."`

   Send the handoff file as the user to the new butler bot's DM to wake it up:

   ```sh
   npx --yes @alook/daemon@latest use message --send \
     --target '/.dm/<bot-handle>' --as me --file './handoff.txt'
   ```

   Tell the user to return to their Alook window — Alook will automatically open their chat with the new butler bot. Do **not** wait for a reply. Once the user confirms everything looks good, run `npx --yes @alook/daemon@latest use expire` to expire the temporary code. Leave the connector running.

## FAQ

### Why was the bot created but cannot start in a sandbox?

An agent's sandbox may only allow access to the current project directory, while Alook creates each bot's working directory under `~/.alook/daemon/<bot-id>` by default. If the sandbox blocks connector startup, bot directories, or network access, report the exact blocked path or operation so the user can grant permission through their agent's permission controls.
