# 共鸣模式项目文档

- [产品设计](../DESIGN.md)：问题、目标体验、边界与成功标准。
- [共享同构库设计](../../../packages/resonance/DESIGN.md)：`@miorin/resonance` 的三层子路径（`core`、
  `node`、`react`）与宿主适配契约。
- [架构设计记录](../../../research/resonance-mode/design/resonance-mode.md)：领域数据模型、分层架构与 DSH 宿主缺口。
- [验证记录](verification.md)：DSH 接入、浏览器用例和复验方式。
- [中文使用指南](../README.zh.md) · [English README](../README.md)

开发约定见 [AGENTS.md](../AGENTS.md) 与 [AGENTS.local.md](../AGENTS.local.md)。

## 附件存放补充

上传的材料原件默认存入 DSH 全局附件库（`~/.dsh/attachments/v1/objects/...`）；
读取时先检查工作区副本 `<workspace>/.dsh/resonance/attachments/<attachmentId>`，缺失再回落全局附件库。
DSH 原生校验并按字节保留上传原件（图片走原生入库与归一化，具备图像能力的模型可读取栅格原图与本地画布渲染的 PDF 页面；
PDF 文本提取读取已有文本层）。
