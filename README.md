# Resonance mode

[简体中文](README.zh.md)

Read papers with a model in a session-bound annotation workbench.

Run `npm install` in this checkout with Node.js 24 or newer.
In DeepSeek Harness 0.2.2-rc.5, open **Plugins → Add plugin** and choose this directory.
The bundle is listed as **Resonance mode**.

1. In a new session, choose **共振模式 · Resonance** in the Agent preset picker.
   The workbench opens before the first turn.
2. Save text and attachments as materials. Text becomes an independent insight.
   Open an original to highlight it, or make the whole article a selectable annotation.
3. Select one or more annotations and click **Summon model**.
   The model's responses appear as annotations.
   You can edit them or act on deletion marks.
4. Once the first turn starts, **Back to conversation** reveals the session tabs.
   **Resonance** sits between **Chat** and **Trajectory** when those tabs are visible.
   On narrow windows, look in **More conversation views**.

Open the session from its workspace to return to the **Resonance** tab.
To reopen a workbench before its first turn, use **Plugins → Resonance mode** and select it in the bundle details.
Materials and annotations are saved on the Host under the session's identity.
Leaving the workbench clears unsaved edits.

The reader previews PDF, UTF-8 text, PNG, JPEG, WebP and GIF.
Other formats offer the original for download. Files can be up to 20 MiB each.
An image-capable model can inspect raster originals and PDF page images when local canvas rendering is available.
PDF text extraction reads the existing text layer.
Native session forks do not copy the workbench.

[Project notes](docs/README.md)
