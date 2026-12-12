---
name: gemini-design
description: Design loop with Gemini for visuals. Use when the user wants a UI/UX mockup, app or web screen, landing page, logo, icon, illustration or any picture, or wants a design turned into code. Claude writes the brief, Gemini draws it with the gemini_image tool, Claude checks and refines it, then builds it as code if asked.
---

# Design with Gemini

Claude cannot draw pictures. The `gemini_image` tool (claude-gemini-bridge MCP server) sends the drawing to Gemini on the user's Google AI plan and returns the image. Use this loop.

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

## Limits

- Each image takes about 30-60 seconds. Image generation has its own small cap per 5-hour window (a Google AI Pro trial ran out after 13 images), separate from the percentages `agy usage` shows. Spend it carefully: one image per idea, refine with targeted edits, and ask the user before drawing several directions at once.
- If `gemini_image` says the image limit is used up, tell the user when it resets and offer to finish then. Don't retry before that; `ask_gemini` still works.
- For a sign-in or install problem, run `gemini_status` and tell the user exactly what it says.
- `ask_gemini` is for a second opinion or a question; send it one clear task with all the context it needs.
