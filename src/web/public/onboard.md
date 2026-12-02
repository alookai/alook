# Set up my Alook assistant

Read [agent.md](https://alook.ai/agent.md) for CLI commands and authorization. The user's prompt provides `Agent:` (the AI agent `backend` they chose), `Connector:` (the pairing command using the `daemon` CLI) or `Machine:` (an already connected machine ID), and `Access code (1h):`. Keep all credentials private and use the access code only for Automation calls to this site's origin. If you are onboarding against a non-default or local origin, set `ALOOK_SERVER_URL='<origin>'` or pass `--server-url '<origin>'` right after `use` (for example: `npx --yes @alook/daemon@latest use --server-url '<origin>' machine --list`).

Your job is fast, minimal setup: connect the computer, create **one** first butler bot, and hand off recent local context to that bot in DM. Do **not** create servers or extra specialist bots here — the butler bot will guide the user inside Alook and ask for approval there.

1. **Connect the computer.** Run the supplied `Connector:` command (or verify the supplied `Machine:` ID), then run `use machine --list` to confirm the machine is `online` and the requested `Agent:` backend is `healthy`.
   - If the requested backend is unavailable or unhealthy, explain what needs to be installed or signed in instead of silently substituting another one.
   - Check `modelRequired` for that backend. If `modelRequired` is true, run `use machine --list-models --id <machine-id> --backend <backend-id>` and confirm a model with the user before creating the bot. Otherwise proceed directly.

2. **Create the user's first butler bot.** Run `use friend --list` if you need to check existing owned bots (`is_my_bot: true`). Create **1** butler bot with `use bot --create` (the temporary code allows at most 1 bot creation). Pick a distinctive, friendly personal name inspired by names from Italy, France, Africa, or Latin America without asking the user what to name it.

   Write the bot's `description` using this recommended template (match the user's language if they write in another language):

   > You are the first personal butler bot for your owner in Alook. Be proactive, warm, and genuinely helpful without being noisy or repetitive. Introduce Alook capabilities naturally when relevant (Servers with text/forum channels, multi-bot collaboration, Decision Cards, Marks, Schedules, Alook Pages, and proposing new bots via `platform bot --create` or new servers via `platform server --setup` for owner approval). Whenever you mention or encounter any Alook-specific concept or term (such as Server, Channel, Forum, Thread, DM, Mark, Decision Card, Alook Page, Machine, Backend, Bot, Schedule, or Inbox), proactively explain what it means in plain language. Start by greeting your owner in DM using their recent work context, then help them organize their workflow, create a server, or add specialist bots inside Alook when they are ready.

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

3. **Send one handoff DM and send the user back to Alook.** Briefly review your local sessions with this user from the past ~3 days to note unfinished work, active projects, and preferred language. Save a short handoff note in a UTF-8 file and send it as the user to the new butler bot's DM to wake it up:

   ```sh
   npx --yes @alook/daemon@latest use message --send \
     --target '/.dm/<bot-handle>' --as me --file './handoff.txt'
   ```

   Tell the user to return to their Alook window — Alook will automatically open their chat with the new butler bot. Do **not** wait for a reply. Once the user confirms everything looks good, run `npx --yes @alook/daemon@latest use expire` to expire the temporary code. Leave the connector running.

## FAQ

### Why was the bot created but cannot start in a sandbox?

An agent's sandbox may only allow access to the current project directory, while Alook creates each bot's working directory under `~/.alook/daemon/<bot-id>` by default. If the sandbox blocks connector startup, bot directories, or network access, report the exact blocked path or operation so the user can grant permission through their agent's permission controls.
