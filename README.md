# Resonance mode

[简体中文](README.zh.md)

Co-read papers with a model on a workspace-shared spatial canvas of movable readers and linked annotation cards.

- Select **共鸣模式 · Resonance** for a new session, then open the **Resonance** tab
  after the first message (the **Chat** tab stays untouched).
- Send notes or attachments (up to 20,000 characters and 12 files of up to 20 MiB each)
  from the bottom composer directly onto the canvas; supported readers include PDF,
  Markdown, UTF-8 text, and common images.
- Drag or zoom the canvas, highlight text or regions to create inline annotations,
  then `Shift`-select (or toggle **Select**) and click **Summon model**.
- To move or back up a canvas, copy its entire `.dsh/resonance/` folder, including `workbench.json` and `attachments/`.
  Active runs and camera views stay per session.
- Open older canvases on the original machine first to bring in files from the DSH attachment store.
  Re-upload any missing originals before copying the folder.

Requires Node.js 24+. Run `pnpm install` in this directory and select it in **Plugins → Add plugin**.

## Screenshots

The canvas shows two selected annotation cards and selection actions in the document's interface language.

<picture> <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/main-en-dark.png">
<img width="754" alt="Resonance canvas with two selected annotation cards and Summon model"
src="docs/assets/screenshots/main-en-light.png"> </picture>

[Project documentation](docs/README.md)
