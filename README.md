# Resonance mode

[简体中文](README.zh.md)

Read papers with a model in a session-bound annotation workbench.

Run `npm install` in this checkout with Node.js 24 or newer.
In DeepSeek Harness 0.2.2-rc.5, open **Plugins → Add plugin** and choose this directory.
The bundle is listed as **Resonance mode**.

1. In a new session, choose **共振模式 · Resonance** in the Agent preset picker.
   The workbench appears in the conversation area above the native composer.
2. Use **Send** in the composer to save text as an independent insight and uploaded attachments as materials.
   Replying to a selection, editing an annotation, describing a highlight,
   and entering an excerpt also use the composer.
3. Select one or more annotations and click **Summon model** to start a response.
   The model's responses appear as annotations.

Open a Resonance session from its workspace and select **Chat** if the view tabs are visible.
To reopen a workbench before its first turn, select it in the **Resonance mode** plugin details.
Materials and annotations are saved on the Host under the session's identity.
A restored annotation draft whose target has expired can be kept as a plain draft.

The reader previews PDF, UTF-8 text, PNG, JPEG, WebP and GIF.
Other formats offer a download. Each send can save up to 20,000 characters and 12 attachments of up to 20 MiB each.
DSH stores uploaded files byte for byte and applies its native image admission and normalization to images.
A local path inserted as a reference chip is saved with the insight text.
An image-capable model can inspect raster originals and PDF page images when local canvas rendering is available.
PDF text extraction reads the existing text layer.
Native session forks do not copy the workbench.

[Project notes](docs/README.md)
