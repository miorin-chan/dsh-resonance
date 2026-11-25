# Resonance mode

[简体中文](README.zh.md)

Co-read papers with a model on a session-bound spatial canvas of movable readers and linked annotation cards.

Run `npm install` in this checkout with Node.js 24 or newer.
In DeepSeek Harness `0.2.2-rc.5`, open **Plugins → Add plugin** and choose this directory.
The bundle is listed as **Resonance mode**.

1. In a new session, choose **共振模式 · Resonance** in the Agent preset picker.
   The new-session screen stays unchanged until you send your first message.
2. Once the session starts, open the **Resonance** tab next to **Chat** (the **Chat** tab stays untouched).
   Use **Send** in the native bottom composer to drop free-standing text insights onto the canvas or attach files
   as readable materials.
3. Read materials directly in movable, resizable frames: drag blank canvas to pan, scroll inside readers,
   zoom with Ctrl/Cmd + wheel, highlight Markdown or PDF text and regions in place, edit or reply inline on cards,
   and collapse any reader into an article annotation node.
4. Hold `Shift` (or toggle **Select**) to click or marquee-select annotations,
   then click **Summon model** in the selection bar.
   A live focus indicator and expandable activity drawer stream model reasoning and tool steps
   as response annotations appear on the canvas.

Open a Resonance session from its workspace and select the **Resonance** tab to return to the canvas.
Canvas state and annotations are saved per session in `<workspace>/.dsh/resonance/sessions/<sessionId>.json`,
using monotonic short codes (`M1`, `A1`, ...) alongside stable UUIDs.
Native session forks do not copy the workbench.
Uploaded originals are stored in DSH's global attachment store (`~/.dsh/attachments/v1/objects/...`) by default,
while reads check `<workspace>/.dsh/resonance/attachments/<attachmentId>` first and fall back
to the global store when absent.

The reader previews PDF (loaded on demand), Markdown (rendered and source modes),
UTF-8 text, PNG, JPEG, WebP and GIF; other formats offer a download.
Each send can save up to 20,000 characters and 12 attachments of up to 20 MiB each.
DSH stores uploaded files byte for byte and applies its native image admission and normalization to images.
An image-capable model can inspect raster originals and PDF page images when local canvas rendering is available.
PDF text extraction reads the existing text layer.

[Project notes](docs/README.md)
