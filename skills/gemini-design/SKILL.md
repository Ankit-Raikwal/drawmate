---
name: gemini-design
description: Design loop with Gemini for visuals. Use when the user wants a UI/UX mockup, app or web screen, landing page, logo, icon, illustration or any picture, or wants a design turned into code. Claude writes the brief, Gemini draws it with the gemini_image tool, Claude checks and refines it, then builds it as code if asked.
---

# Design with Gemini

Claude cannot draw pictures. The `gemini_image` tool (DrawMate MCP server) sends the drawing to Gemini on the user's Google AI plan and returns the image. Use this loop.

## 1. Write the brief

Before calling `gemini_image`, gather what the project already says about the design: product name, audience, brand colors, fonts, existing screens, tech stack. Then write one precise brief:

- Screen or asset type and device: "iPhone app screen", "desktop landing page hero", "1:1 app icon".
- Layout from top to bottom, with every component.
- Exact text to render, in quotes. Keep it short; long text renders badly.
- Colors (hex if known), typography feel, corner radius, spacing, light or dark mode.
- Style references in words: "clean fintech", "playful, rounded, pastel".
- `aspect_ratio`: "9:16" phone, "16:9" desktop, "1:1" icon or logo.

Give the call a `thread` name (for example `login-screen`) so later edits reach the same image.

## 2. Check the result

Look at the returned image against the brief: layout, every requested element, text spelled correctly, colors, contrast and readability. Note concrete problems.

## 3. Refine

Call `gemini_image` again with the same `thread`, describing only the change ("make the primary button #2563EB and move 'Forgot password?' under the password field; keep everything else the same"). One or two rounds is usually enough; stop when it meets the brief and tell the user the saved path.

To change an image the user already has, pass it in `input_images` with the change as the prompt.

## 4. Build it (when asked)

Treat the approved image as the design spec and implement it in the project's stack with real components and styles. Match spacing, colors and hierarchy; use real icons and fonts, not a screenshot of the mockup.

## Two ways to run: the user chooses

The bridge runs Gemini in one of two ways, and the user decides which:

- **agy**: Google's Antigravity CLI. Official, no account risk. How many images depends on the user's Google plan.
- **web**: the Gemini website in a browser on the user's spare account. More images a day (the bridge caps at 40), Gemini 4 Neon for questions, a little slower. Google can restrict accounts that automate its website, hence the spare account.
- **both**: whichever has room, switching when one runs out.

If the user names one for a request ("draw this on the website", "use agy"), pass `engine` on that call. If they want it from now on, call `gemini_settings` with `default_engine`. Otherwise leave `engine` out: their default applies. Each result ends with the way that made it; tell the user when it switched (the result says so).

## Limits

- Each image takes about 30-60 seconds on agy, about a minute on the website plus the wait between images. Spend images carefully either way: one image per idea, refine with targeted edits, and ask the user before drawing several directions at once.
- If `gemini_image` says one way's image limit is used up, tell the user when it resets and that the other way is an option (if `gemini_status` shows it ready). Don't retry the same way before the reset.
- If the website stops at a notice that asks the user to agree to something, tell the user what it says; don't try to get around it.
- For a sign-in or install problem, run `gemini_status` and tell the user exactly what it says.
- `ask_gemini` is for a second opinion or a question; send it one clear task with all the context it needs.
