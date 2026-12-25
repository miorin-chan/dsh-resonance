# Agent Guidelines

Bundle-specific rules for `@miorin/dsh-resonance`, supplementing the enclosing workspace `AGENTS.md`,
`AGENTS.local.md`, `plugins/AGENTS.md`, and `.agents/skills/`.

## Scope

This bundle is the DSH Host/Client adapter
over the shared isomorphic library `@miorin/resonance` (`packages/resonance`).
Keep harness-agnostic domain logic, Node storage/PDF/tool engines, eight-locale dictionaries,
and the React spatial canvas in that library; keep DSH presets, Typert RPC, session guards, and slot wiring here.

## Documentation and locales

- Read [DESIGN.md](DESIGN.md) before changing product behavior, and index implementation notes
  and verification records in [docs/README.md](docs/README.md).
- The [Resonance mode study](../../research/resonance-mode/design/resonance-mode.md)
  in the workspace remains the background architecture reference.
- Screenshots are defined in `scripts/shots.mts`; refresh them with `npx @miorin/dsh-plugin-shots --write`.
