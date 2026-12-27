# 共鸣模式项目文档

- [产品设计](../DESIGN.md)：问题、目标体验、边界与成功标准。
- [共享同构库设计](../../../packages/resonance/DESIGN.md)：`@miorin/resonance` 的三层子路径（`core`、
  `node`、`react`）与宿主适配契约。
- [架构设计记录](../../../research/resonance-mode/design/resonance-mode.md)：领域数据模型、分层架构与 DSH 宿主缺口。
- [验证记录](verification.md)：DSH 接入、浏览器用例和复验方式。
- [中文使用指南](../README.zh.md) · [English README](../README.md)

开发约定见 [AGENTS.md](../AGENTS.md)。

## 工作台按需加载

每个页面都会加载所有插件的 `client.js`，而多数会话不用共鸣模式。
因此 `client.js` 只含会话页签的登记条件、页签标题与远程接口描述。
画布、它调用 Host 的接口和全部词条由 [panel-chunk.tsx](../src/client/panel-chunk.tsx) 汇总，
构建为 `client.panel.js`，启动后在后台下载，会话首次显示「共鸣」页签时才执行。

- [lazy-panel.tsx](../src/client/lazy-panel.tsx) 决定何时下载，并在文件到达前显示等待、失败与重试，原因写在文件开头。
- 页签标题先于工作台出现，[tab-labels.ts](../src/client/tab-labels.ts) 因此重复了包内的 `tab` 词条，
  由客户端测试保证两者一致。
- 两个文件都用到的模块只打包进 `client.js`，工作台从那里读取它们的导出。
  拆分方法写在 [client-panel.mts](../scripts/client-panel.mts)。

## 附件存放补充

上传的材料原件默认存入 DSH 全局附件库（`~/.dsh/attachments/v1/objects/...`）；
读取时先检查工作区副本 `<workspace>/.dsh/resonance/attachments/<attachmentId>`，缺失再回落全局附件库。
DSH 原生校验并按字节保留上传原件（图片走原生入库与归一化，具备图像能力的模型可读取栅格原图与本地画布渲染的 PDF 页面；
PDF 文本提取读取已有文本层）。
