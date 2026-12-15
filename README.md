<p align="center">
  <img src="docs/logo.png" alt="DrawMate icon: a coral pencil drawing a stroke that turns blue-violet" width="96">
</p>

<h1 align="center">DrawMate</h1>

<p align="center"><strong>Claude Code can't draw. Now it can.</strong></p>

<p align="center">
  <a href="https://github.com/Ankit-Raikwal/drawmate/actions/workflows/ci.yml"><img src="https://github.com/Ankit-Raikwal/drawmate/actions/workflows/ci.yml/badge.svg" alt="CI"></a>
  <a href="https://www.npmjs.com/package/drawmate"><img src="https://img.shields.io/npm/v/drawmate" alt="npm version"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
</p>

<p align="center"><a href="#setup">Install</a> · <a href="#what-it-runs">What it runs</a> · <a href="#privacy">Privacy</a></p>

![DrawMate demo: Claude Code asks Gemini for a landing page mockup, refines it, builds it as HTML and CSS, gets a second opinion from Gemini, then makes an app icon](docs/demo.gif)

DrawMate (formerly `claude-gemini-bridge`) is a Claude Code plugin and MCP server that lets Claude hand pictures and questions to Gemini, on the Google AI plan you already pay for, and get the result back in the same chat. Ask for a mockup, Claude writes the brief, Gemini draws it, Claude looks at it, asks for fixes, and can then build it as real code.

No API keys. There are two ways to run it, and you choose: set up one or both.

| | **Way 1: agy** | **Way 2: the Gemini website** |
|---|---|---|
| What it is | Google's own [Antigravity CLI](https://antigravity.google/docs/cli/install), signed in once with your Google account | gemini.google.com in a real browser (Chrome or Edge) on its own profile, signed in once |
| Images | Limited by your Google plan, with a cap that resets every few hours | More a day, also set by your Google plan; the bridge also stops itself at 40 a day (you can change it) |
| Models for questions | Gemini 4 Hydrogen (low to xhigh) | Gemini 4 Hydrogen, and Gemini 4 Neon ("Deeper analysis") |
| Speed | Image about 35–40 s, question about 20 s | Image about 60 s, question 20–35 s, plus a short wait between requests |
| Local files | Read directly | Uploaded through the page |
| Account risk | None: Google's Antigravity FAQ allows calling `agy` as a tool from another agent | Google can restrict accounts that automate its website, so we recommend a spare Google account with your AI plan, not your main one |
| Breaks when | Rarely | Google changes the Gemini page (until the bridge is updated) |

With both set up you can pick per request ("draw this on the website", "ask agy"), or set a default: `agy`, `web`, or `both` (whichever has room, switching when one runs out). If you never choose, the default follows what you set up. Every result says which way made it.

| Tool | What it does |
|---|---|
| `gemini_image` | Generate or edit an image (Nano Banana): UI screens, logos, icons, illustrations, edits to your own images. The image shows up in the chat and is saved to `output/`. Reuse a `thread` name to keep editing the same image. `engine`: `agy`, `web` or `both`. |
| `ask_gemini` | Give Gemini a question or task: second opinion, review, research, or analysis of local files. `quality: "best"` is Hydrogen high on agy, Gemini 4 Neon on the website. `engine`: `agy`, `web` or `both`. |
| `gemini_settings` | Show or change your default: `agy`, `web` or `both`. Claude calls it when you say "use the website from now on". |
| `gemini_web_login` | Sets up the website way from inside Claude Code: opens a browser window for you to sign in with a spare Google account, then checks it. Claude calls it only when you ask ("set up the website way"). |
| `gemini_status` | Both ways side by side: set up and signed in, quota left and when it refreshes, today's website use, your default. |
| `gemini_video`, `gemini_job`, `gemini_speech`, `gemini_models` | Optional pro mode, only when `GEMINI_API_KEY` is set. Billed to that key. |

It also installs a `gemini-design` skill that teaches Claude the brief → draw → check → refine → build loop.

## Setup

Needs Node.js 20.12 or later. There are three ways to install it, all running the same code:

| Install as | Command | Good for |
|---|---|---|
| Claude Code plugin | `/plugin install drawmate --marketplace Ankit-Raikwal/drawmate` | Most people: the server and the design skill in one step |
| CLI, from npm | `npx drawmate setup` | Adding it by hand with `claude mcp add` |
| From source | `git clone https://github.com/Ankit-Raikwal/drawmate.git` | Reading or changing the code first |

You don't need `npm install`: the plugin and `npx` fetch DrawMate for you. The first time you run an `npx` command, npm asks `Ok to proceed?`; answer `y`.

Skipped a step? Ask for an image anyway: Claude tells you both ways, asks which one you want, and sets it up with you.

Step by step:

1. Set up one or both ways:
   - **agy:** install Antigravity CLI, then `agy login` with the Google account that has your AI plan.
     - Windows (PowerShell): `irm https://antigravity.google/cli/install.ps1 | iex`
     - macOS / Linux: `curl -fsSL https://antigravity.google/cli/install.sh | bash`
   - **The website:** read [the website way](#the-website-way) first. You don't run anything separately: `npx drawmate setup` asks whether to set it up, and with the plugin you ask Claude to "set up the website way". Either opens a browser window where you sign in with a spare account.
2. Add it to Claude Code as a plugin or by hand (or [from source](#from-source)):
   - **As a plugin** (the server and the design skill in one step). In Claude Code:
     ```
     /plugin install drawmate --marketplace Ankit-Raikwal/drawmate
     ```
     On Claude Code older than 2.1.275, run `/plugin marketplace add Ankit-Raikwal/drawmate`, then `/plugin install drawmate@drawmate`. The first start builds the bridge from the plugin's own source, which takes a few seconds; if it can't, it runs the same version from npm through `npx`.
   - **By hand**, with the setup check:
     ```
     npx drawmate setup
     ```
     It shows which ways are ready, signs agy in if needed, offers to sign in the website way, installs the design skill to `~/.claude/skills/`, and prints the command to register the server:
     ```
     claude mcp add --scope user gemini -- npx -y drawmate
     ```
     On Windows it prints `cmd /c npx -y drawmate` instead, which Claude Code needs there.

   Use one, not both. Moving to the plugin later? Remove the hand-made setup first: `claude mcp remove gemini --scope user`, and delete `~/.claude/skills/gemini-design`.
3. Restart Claude Code (or run `/reload-plugins`). `/mcp` should show `gemini` connected (as `plugin:drawmate:gemini` for the plugin). Try: "Use Gemini to make a mockup of a login screen for a fitness app."

### From source

```
git clone https://github.com/Ankit-Raikwal/drawmate.git
cd drawmate
npm install && npm run build
npm run setup
```

Use `node dist/index.js web-login` for the website sign-in. Setup prints a registration command that points at your clone.

## What it runs

When you add the marketplace, Claude Code warns that its plugins "can run code on your computer". Here is everything DrawMate runs, so you can decide:

- **What it installs:** one MCP server (`gemini`, started with `node plugin/start.mjs`) and one skill (`gemini-design`, plain instructions for Claude). No hooks, slash commands or agents: it acts only when Claude calls one of its tools.
- **On first start:** it builds itself from the TypeScript in [`src/`](src) (about 2,200 lines) with the TypeScript compiler. If that can't work, it runs the same version from npm through `npx`.
- **Programs it starts:** `agy`, in an empty temporary folder; for the website way, your installed Chrome or Edge, off screen, on its own profile. On Windows it also uses `reg` to find agy and `taskkill` to stop a run that hangs.
- **Where it connects:** Google only (agy, gemini.google.com and Google sign-in), plus npm for that first-start fallback, and Google's Gemini API in pro mode. The hosts are listed in [`.claude-plugin/plugin.json`](.claude-plugin/plugin.json). No telemetry.
- **What it reads and writes:** only the files you ask it to use, plus its own output and settings. See [Privacy](#privacy).

## Way 1: agy

Each tool call runs `agy -p "<task>" --output-format json` in a temporary folder, one call at a time, with a time limit. Input files are copied into that folder for the task and removed afterwards. Generated images are picked up from agy's conversation folder (`~/.gemini/antigravity-cli/brain/<conversation id>/`) and copied into `output/` of the project Claude Code is running in. A `thread` maps to an agy conversation (stored in `output/.gemini-threads.json`), so follow-up edits keep the same design.

Two limits apply, both separate from the Gemini app's own:

- **Antigravity model quota** (a 5-hour window and a weekly window). `agy usage` shows it. One image or question uses only a small part of it.
- **Image generation cap**, separate from that quota. `agy usage` doesn't show it, and it depends on your Google plan. When it runs out, DrawMate moves to the website if it's set up (or offers to, if you chose agy only); otherwise it says when agy resets and offers to set up the website.

To keep use low, the bridge runs `agy` on its cheapest model (`gemini-4-hydrogen-low`) from an empty folder, so it doesn't read your project, sends it one short task per call, and tells it to make exactly one image with no retakes. Use it for tasks, not as a raw chat pipe: Google's Antigravity terms ban using `agy` as a model proxy for an external agent loop.

## The website way

We recommend a spare Google account that has your AI plan (a family-shared member works), not your main one. Google's terms don't allow automating the Gemini website, and Google can restrict accounts that do it.

Sign in once, in whichever way suits you:

- With the plugin: ask Claude to "set up the website way".
- By hand: `npx drawmate setup` asks whether to set it up.
- To sign in again later (for example after Google signs you out): `npx drawmate web-login`. From a clone: `node dist/index.js web-login`.

Each opens Chrome or Edge (whichever is installed) with the bridge's own profile in `~/.claude-gemini-bridge/web/profile`. Sign in with the spare account, wait for the Gemini page, close the window. The bridge checks the sign-in and the website way is ready. Treat that profile folder like a password.

How it works:

- Your installed Chrome or Edge runs as a normal browser process, off screen, controlled with [Patchright](https://github.com/Kaliiiiiiiiii-Vinyzu/patchright). Prompts go in as one paste; images come from Gemini's own full-size download button. A `thread` maps to the Gemini chat.
- It handles the page like a person: a few seconds of moving the cursor after each page load, the cursor travelling to every button in small steps, random pauses. Gemini 4 Neon refuses requests without this.
- It's paced: one request at a time, at least 25 seconds between images and 8 between questions (randomised), daily caps of 40 images and 100 questions. The browser closes after 10 idle minutes.
- If Gemini says the image limit is reached, or Google shows a robot check, it pauses and says until when. If Gemini replies with one of its error messages, the bridge reports an error.
- If Gemini shows a notice that asks you to agree to something (for example before your first upload), the bridge stops and tells you; it never clicks Agree itself.

## Switching

- **Per request:** say which way ("use the website for this one"); Claude passes `engine`.
- **Default:** say "use agy from now on" (or the website, or both); Claude calls `gemini_settings`. Saved in `~/.claude-gemini-bridge/settings.json`.
- **Threads:** an image thread can move to the other way: its last image is sent along to edit. A question thread can't move; switching starts a new conversation, and the reply says so.

## Settings

All optional. With the plugin, set them in your environment before starting Claude Code. By hand, pass them when you register the server, e.g. `claude mcp add --scope user -e GEMINI_BRIDGE_ENGINE=agy gemini -- npx -y drawmate`. From a clone you can put them in a `.env` file instead; see `.env.example`.

- agy: `AGY_PATH`, `GEMINI_BRIDGE_AGY_MODEL`, `GEMINI_BRIDGE_AGY_MODEL_BEST`, `GEMINI_BRIDGE_IMAGE_TIMEOUT`, `GEMINI_BRIDGE_TEXT_TIMEOUT`.
- Website: `GEMINI_BRIDGE_WEB=0` turns it off, `GEMINI_WEB_SHOW=1` shows the browser window, `GEMINI_WEB_DAILY_CAP`, `GEMINI_WEB_DAILY_TEXT_CAP`, `GEMINI_WEB_MIN_GAP` and `GEMINI_WEB_MIN_GAP_TEXT` (seconds), `GEMINI_WEB_IDLE_CLOSE` (minutes), `GEMINI_WEB_BROWSER` (path to Chrome or Edge), `GEMINI_WEB_URL` (e.g. `https://gemini.google.com/u/1/app`).
- Both: `GEMINI_BRIDGE_ENGINE` (`agy`, `web` or `both`) sets a starting default; `gemini_settings` overrides it. `GEMINI_BRIDGE_OUT` sets the output folder.
- Pro mode: `GEMINI_API_KEY` adds video and speech, billed to that key.

## Test without Claude

From a clone:

```
node scripts/smoke.mjs gemini_status '{}'
node scripts/smoke.mjs gemini_image '{"prompt":"app icon for a meditation app, minimal lotus, purple gradient","aspect_ratio":"1:1","thread":"icon","engine":"agy"}'
node scripts/smoke.mjs gemini_image '{"prompt":"make the background teal","thread":"icon"}'
node scripts/smoke.mjs ask_gemini '{"prompt":"why is the sky blue?","engine":"web","quality":"best"}'
```

## Privacy

DrawMate has no server of its own and sends no telemetry. Your prompts, and any files you ask it to use, go to Google: through agy on the Google account you signed in with, or through gemini.google.com in a browser on your computer. In pro mode they go to Google's Gemini API with your key. What Google does with them is covered by Google's terms for that account.

On your computer it keeps generated images in `output/` of your project, thread names in `output/.gemini-threads.json`, and your settings, quota state and the website's browser profile (which holds that Google sign-in) in `~/.claude-gemini-bridge`. If a website step fails, it saves a screenshot of the page in your temp folder (`claude-gemini-bridge/web`) and names it in the error. agy keeps its own conversation history in `~/.gemini/antigravity-cli`. Delete those folders to remove everything.

## Limits

- Neither way makes video or audio; those need pro mode.
- Quotas aren't published, and Google can change Antigravity's terms, the Gemini website, and their limits.

## License

MIT. See [LICENSE](LICENSE).
