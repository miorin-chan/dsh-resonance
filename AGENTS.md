# Agent Guidelines

Bundle-specific rules for `@miorin/dsh-resonance`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, `plugins/AGENTS.md`, and `.agents/skills/`.

## Scope

This bundle hosts the canvas of `@miorin/resonance` (`packages/resonance`) in DSH.
Keep whatever another host could use as well in that package; keep DSH presets, Typert RPC, session guards,
native input, attachments, theme mapping, and slot wiring here.

## Documentation and locales

- Read [DESIGN.md](DESIGN.md) before changing how the canvas fits into DSH,
  and the [design of the canvas](../../packages/resonance/DESIGN.md) before changing the canvas itself.
  Index implementation notes and verification records in [docs/README.md](docs/README.md).
- The [Resonance mode study](../../research/resonance-mode/design/resonance-mode.md)
  in the workspace remains the background architecture reference.
- Screenshots are defined in `scripts/shots.mts`; refresh them with `npx @miorin/dsh-plugin-shots --write`.
