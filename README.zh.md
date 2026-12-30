# 共鸣模式

[English](README.md)

在工作区共享的二维空间画布上与模型共读论文并组织有向批注网络。

- 在新会话中选择 **共鸣模式 · Resonance** 预设；
  发出首条消息后切换到 **对话** 旁的 **共鸣** 页签（原有 **对话** 页签保持不变）。
- 通过底部原生输入框向画布投递纯文本见解或阅读材料（单次最多 20,000 字符与 12 份、每份 20 MiB 附件）；
  支持 PDF、Markdown、UTF-8 文本与常见图片格式。
- 平移、缩放画布并就地高亮生成批注卡片，按住 `Shift`（或点击 **选择**）选中批注后点击 **呼唤模型**。
- 迁移或备份时，复制工作区下完整的 `.dsh/resonance/`，包括 `workbench.json` 和 `attachments/`。
  模型运行态与视角位置仍按会话独立保存。
- 旧画布请先在原设备打开一次，让插件从 DSH 附件库补齐原件。
  若有材料显示缺失，可重新上传后再复制。

需要 Node.js 24+。在本目录运行 `pnpm install` 后，通过 **插件 → 添加插件** 选择该目录即可启用。

## 界面截图

画布中展示了两张被选中的批注卡片与底部选区操作条。

<picture> <source media="(prefers-color-scheme: dark)" srcset="docs/assets/screenshots/main-dark.png"> <img
width="754" alt="共鸣画布中选中的两张批注卡片与底部选区操作条" src="docs/assets/screenshots/main-light.png"> </picture>

[项目文档](docs/README.md)
