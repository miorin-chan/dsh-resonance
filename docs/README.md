# 共鸣模式项目文档

- [产品设计](../DESIGN.md)：画布怎样与 DSH 的会话、输入框、附件、模型与主题相接。
- [共鸣画布设计](../../../packages/resonance/DESIGN.md)：`@miorin/resonance` 的体验规则、与宿主的分工和不变量。
- [架构设计记录](../../../research/resonance-mode/design/resonance-mode.md)：领域数据模型、分层架构与 DSH 宿主缺口。
- [验证记录](verification.md)：DSH 接入、浏览器用例和复验方式。
- [中文使用指南](../README.zh.md) · [English README](../README.md)

开发约定见 [AGENTS.md](../AGENTS.md)。

## 共享包的打包方式

`@miorin/resonance` 只列在 `devDependencies` 里：本地联调使用 `link:../../packages/resonance`，发布前改为精确版本。
构建把它内联进产物，插件因此不依赖这个包本身。
它用到的 `pdfjs-dist`、`unpdf`、`zod` 与可选的 `@napi-rs/canvas` 不打包，由插件以相同的版本列为自己的依赖。
客户端部分进入 `client.js` 与 `client.panel.js`，其中 `react*`、`zod` 与 `@deepseek-ai/*` 由 DSH 提供。
Host 部分进入 `lib/resonance.js`，其他文件都从那里导入，`WorkbenchError` 与 PDF 资源缓存因此各只有一份。
只有 `lib/rpc.js` 例外：它描述的远程接口也进入浏览器，所以从只含 Schema 的 `lib/resonance-core.js` 导入。
PDF 线程的代码单独放在它们旁边的 `lib/pdf-worker.js`。

## 工作台按需加载

每个页面都会加载所有插件的 `client.js`，而多数会话不用共鸣模式。
因此 `client.js` 只含会话页签的登记条件、页签标题与远程接口描述。
画布、它调用 Host 的接口和全部词条由 [panel-chunk.tsx](../src/client/panel-chunk.tsx) 汇总，
构建为 `client.panel.js`，启动后在后台下载，会话首次显示「共鸣」页签时才执行。

- `@miorin/dsh-client-micro-ui/lazy-panel` 决定何时下载，并在文件到达前显示等待、失败与重试。
- 页签标题先于工作台出现，因此单独写在 [tab-labels.ts](../src/client/tab-labels.ts) 里。
- 两个文件都用到的模块只打包进 `client.js`，工作台从那里读取它们的导出。
  拆分方法写在 [build.mts](../scripts/build.mts)。
- 客户端测试检查两个文件的大小：`client.js` 小于 48 KiB，`client.panel.js` 小于 768 KiB。

## 附件存放补充

[工作区文件适配器](../src/lib/dsh-blobs.ts)使用共鸣画布的目录存储。
`@path` 材料直接写入工作区。输入框附件和补传文件从 DSH 的附件服务读取，按字节数与摘要校验，
先存入 `<workspace>/.dsh/resonance/attachments/`，再提交画布记录。
图片使用 DSH 归一化的字节与尺寸。
同一份上传材料共用编码后的附件 `id` 文件名，沿用旧备份路径，例如 `sha256%3a…`。

首次从磁盘读取旧记录时，插件逐项补齐工作区中缺失的 DSH 附件，保留原有记录和全局附件。
原件已经齐全时无需访问全局附件库。画布读取和模型工具都使用工作区原件。
向模型发送图片和 PDF 页面仍通过 DSH 原生附件服务。
