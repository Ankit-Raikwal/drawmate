# claude-gemini-bridge

Claude Code can't draw. This MCP server lets it hand pictures and questions to Gemini, on the Google AI plan you already pay for, and get the result back in the same chat. Ask for a mockup, Claude writes the brief, Gemini draws it, Claude looks at it, asks for fixes, and can then build it as real code.

No API keys. It runs through Google's own [Antigravity CLI](https://antigravity.google/docs/cli/install) (`agy`), which you sign in to once with your Google account. Google's Antigravity FAQ allows calling `agy` as a tool from another agent.

| Tool | What it does |
|---|---|
| `gemini_image` | Generate or edit an image (Nano Banana): UI screens, logos, icons, illustrations, edits to your own images. The image shows up in the chat and is saved to `output/`. Reuse a `thread` name to keep editing the same image. |
| `ask_gemini` | Give Gemini a question or task: second opinion, review, research, or analysis of local files. |
| `gemini_status` | Is `agy` installed and signed in, how much quota is left, when it refreshes. |
| `gemini_video`, `gemini_job`, `gemini_speech`, `gemini_models` | Optional pro mode, only when `GEMINI_API_KEY` is set. Billed to that key. |

It also installs a `gemini-design` skill that teaches Claude the brief → draw → check → refine → build loop.

## Setup

1. Install Antigravity CLI and sign in once:
   - Windows (PowerShell): `irm https://antigravity.google/cli/install.ps1 | iex`
   - macOS / Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
   - then `agy login` with the Google account that has your AI plan
2. Build the bridge and run its setup check:
   ```
   npm install && npm run build
   npm run setup
   ```
   Setup checks `agy`, signs you in if needed, installs the design skill to `~/.claude/skills/`, and prints the command to register the server, for example:
   ```
   claude mcp add --scope user gemini -- node /path/to/claude-gemini-bridge/dist/index.js
   ```
3. Restart Claude Code. `/mcp` should show `gemini` connected. Try: "Use Gemini to make a mockup of a login screen for a fitness app."

## Quota

Two limits apply, both separate from the Gemini app's own limits:

- **Antigravity model quota** (a 5-hour window and a weekly window). `agy usage` shows it. One image or question uses well under 1% of the 5-hour window.
- **Image generation cap**, per 5-hour window. `agy usage` does not show it. On a Google AI Pro trial it ran out after 13 images while `agy usage` still showed 92% left. When it runs out, `gemini_image` says when it resets and refuses further image calls until then; `ask_gemini` keeps working.

`gemini_status` shows both: the quota percentages and how many images were generated in the current window.

To keep use low, the bridge runs `agy` on its cheapest model (`gemini-4-hydrogen-low`) from an empty folder, so it doesn't read your project, sends it one short task per call, and tells it to make exactly one image with no retakes.

## How it works

Each tool call runs `agy -p "<task>" --output-format json` in a temporary folder, one call at a time, with a time limit. Input files are copied into that folder for the task and removed afterwards. Generated images are picked up from agy's conversation folder (`~/.gemini/antigravity-cli/brain/<conversation id>/`) and copied into `output/` of the project Claude Code is running in. A `thread` maps to an agy conversation id (stored in `output/.gemini-threads.json`), so follow-up edits keep the same design.

## Settings

All optional; see `.env.example`: `AGY_PATH`, `GEMINI_BRIDGE_OUT`, model and timeout overrides, and `GEMINI_API_KEY` for pro mode.

## Test without Claude

```
node scripts/smoke.mjs gemini_status '{}'
node scripts/smoke.mjs gemini_image '{"prompt":"app icon for a meditation app, minimal lotus, purple gradient","aspect_ratio":"1:1","thread":"icon"}'
node scripts/smoke.mjs gemini_image '{"prompt":"make the background teal","thread":"icon"}'
```

## Limits

- `agy` has no video or audio generation; those need pro mode.
- Image quota limits aren't published; Google can change Antigravity's terms and quotas.
- Use it for tasks, not as a raw chat pipe between models: Google's Antigravity terms ban using `agy` as a model proxy for an external agent loop.
