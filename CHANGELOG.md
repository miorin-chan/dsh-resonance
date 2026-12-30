# Changelog

## 0.1.9 — 2026-12-30

- Open originals again in DSH 0.4.1, which hands their bytes to the page in another form.
- Back up originals that DSH itself keeps, which "Back up all" silently left out.
- Upgrade `@miorin/resonance` from `0.1.6` to `0.1.7`.
  Drafts stay open when their card leaves the screen or its paper opens,
  and replies keep their text until they are saved or canceled.
  Moved cards no longer stick in a wrong place after a quick undo or a lost connection,
  and the canvas connects again by itself.
  Short passages can be highlighted on a canvas that is zoomed out, and bars and panels stay inside narrow windows.

## 0.1.8 — 2026-12-30

- Support touch navigation on the canvas, keep table highlights aligned and report PDF opening and search errors.

## 0.1.7 — 2026-12-29

- Add a switch for Resonance mode to the Atlas settings.
- Upgrade `@miorin/resonance` from `0.1.4` to `0.1.5`.
  On touch screens, a tap no longer leaves hover styles on the canvas, and a second finger no longer makes it jump.

## 0.1.6 — 2026-12-28

- Download the workbench in the background and run it only when the Resonance tab first opens.
- Fix canvas sizing when the composer overlays the conversation.

## 0.1.5 — 2026-12-26

- Support the DSH 0.4.0 release line.

## 0.1.4 — 2026-12-22

- Upgrade `@miorin/resonance` from `0.1.1` to `0.1.2` so updated localized copy and formal address take effect.
- Expose native plugin details to Atlas, shorten the detail page, and refresh bilingual screenshots.

## 0.1.3 — 2026-12-19

- Upgrade `@miorin/resonance` to `0.1.1` (move overlapping cards off expanding readers
  and keep zoom dock / HUD above the host composer).
- End saved native input turns without triggering an extra model step, and repin DSH `0.3.0-rc.4` types.

## 0.1.2 — 2026-12-15

- Use the shared Resonance library for immutable annotation versions and improved LaTeX rendering on DSH 0.3.0.
