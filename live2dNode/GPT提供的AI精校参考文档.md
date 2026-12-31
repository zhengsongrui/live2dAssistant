# AI 小说精校模块开发需求

## 1. 项目目标

在现有 AiReaderRN 小说阅读器中增加 AI 小说精校功能。

采用 Node.js 作为精校服务端，支持调用：
- 在线 AI API（OpenAI 兼容接口）。
- 本地 AI API（LM Studio 等 OpenAI 兼容服务）。

支持 5MB 及以上 TXT 小说的全文精校，具备分块处理、任务进度、断点续传、失败重试和结果合并能力。

**精校原则：校对优先，不得擅自改写剧情、人物设定及作者写作风格。**

## 2. 技术架构

Node.js 负责全部精校业务逻辑，RN 只负责任务交互和结果展示。

技术选型：
- Node.js
- Express 或项目现有 HTTP 框架
- OpenAI Node.js SDK
- p-limit：并发控制
- SQLite：任务及分块状态持久化
- HTTP API：RN 与 Node.js 通信

模型调用必须抽象成统一接口，不允许精校业务直接依赖某个模型供应商。

配置支持：
- API Base URL
- API Key
- Model
- 超时时间
- 最大并发数
- 最大重试次数

## 3. 模块结构

```text
proofreading/
├── parser/
│   ├── novelParser.js
│   └── chapterParser.js
├── splitter/
│   └── textSplitter.js
├── ai/
│   ├── aiClient.js
│   ├── promptBuilder.js
│   └── proofreadService.js
├── task/
│   ├── taskManager.js
│   ├── taskQueue.js
│   └── retryManager.js
├── storage/
│   └── resultStorage.js
├── proofreadController.js
└── index.js
```

## 4. 文本处理要求

### 4.1 文件解析
- 支持 UTF-8 TXT。
- 尽可能兼容 UTF-8 BOM、GBK 等常见编码。
- 保留原始换行符、空行、章节标题。
- 不允许修改原始小说文件。
- 保存原文位置偏移量，便于结果映射和合并。

### 4.2 文本分块

初始参数：
- 每块目标长度：2500 汉字左右。
- 前文参考：300～500 字。
- 后文参考：300～500 字。
- 优先按段落切分。
- 超长段落按句子边界切分。
- 不允许无故丢弃文本。
- 每块拥有唯一 chunkId 和原文起止位置。

前后文仅用于 AI 理解上下文，不属于当前块的输出范围。

### 4.3 精校规则

AI 需要完成：
1. 修正错别字。
2. 修正明显语法错误。
3. 修正缺失及错误标点。
4. 修复明显不合理的断句和换行。
5. 修正明显重复文字。
6. 结合上下文修正明确的指代错误。

严格禁止：
- 修改剧情。
- 擅自修改人物、地点和组织名称。
- 擅自扩写或缩写。
- 将文学表达改写成普通口语。
- 不确定是否错误时擅自修改。
- 输出分析、解释或修改说明。

精校模式应支持配置：
- strict：严格校对。
- normal：深度精校。
- polish：文字润色。

默认使用 strict。

## 5. AI 模型调用

统一使用 OpenAI 兼容接口。

接口示例：

```javascript
const client = new OpenAI({
  apiKey: config.apiKey,
  baseURL: config.baseURL
});
```

模型调用必须支持动态配置：
- 线上 API 地址。
- 本地 API 地址。
- 模型名称。
- API Key。
- temperature。
- 请求超时。

线上与本地模型使用同一套调用逻辑，不允许为不同供应商复制精校业务代码。

需要处理：
- 网络超时。
- 429 限流。
- 服务器错误。
- 空响应。
- 输出截断。
- 无效返回结果。

失败请求最多重试 3 次，使用指数退避。重试失败后记录错误，不影响其他分块继续执行。

## 6. 任务管理

任务状态：

```text
pending
processing
completed
failed
cancelled
```

要求：
- 支持创建精校任务。
- 支持查询整体进度。
- 支持查询章节及分块进度。
- 支持暂停和继续。
- 支持取消。
- 支持单块失败重试。
- Node.js 重启后能够恢复未完成任务。
- 已完成分块不得重复调用 AI。
- 每块完成后立即保存结果。
- 默认并发数为 2～3，可配置。

任务执行不能依赖纯内存状态，必须持久化。

## 7. 数据库设计

### proofreading_task

```text
id
book_id
status
total_chunks
completed_chunks
failed_chunks
created_at
updated_at
```

### proofreading_chunk

```text
id
task_id
chunk_index
chapter_id
start_offset
end_offset
original_text
corrected_text
status
retry_count
error_message
created_at
updated_at
```

任务和分块数据必须能够关联到原始小说。

建立 task_id + chunk_index 唯一约束。

## 8. 结果合并

- 所有分块按照 chunk_index 排序。
- 只有全部必要分块完成后才能生成完整精校结果。
- 保留原始段落顺序和换行结构。
- 前后文参考不得重复合并。
- 不允许遗漏任何原始文本。
- 原始小说与精校版本独立保存。
- 支持导出完整精校 TXT。

## 9. HTTP API

| 方法 | 接口 | 功能 |
|---|---|---|
| POST | /proofread/start | 创建任务 |
| GET | /proofread/:id/status | 查询任务状态 |
| GET | /proofread/:id/chunks | 查询分块进度 |
| POST | /proofread/:id/pause | 暂停任务 |
| POST | /proofread/:id/resume | 恢复任务 |
| POST | /proofread/:id/cancel | 取消任务 |
| POST | /proofread/:id/retry | 重试失败块 |
| GET | /proofread/:id/result | 获取完整精校结果 |

接口返回统一 JSON 格式，包含 success、data、message。

## 10. RN 对接要求

RN 负责：
- 选择小说并发起精校。
- 展示整本小说精校进度。
- 展示章节精校进度。
- 展示已完成、处理中、等待中、失败数量。
- 暂停、继续、取消精校。
- 重试失败分块。
- 读取精校结果。
- 切换原始版本和精校版本。

第一版采用 HTTP 轮询，每 2～3 秒查询一次任务状态。

精校结果按章节同步到 RN 本地 SQLite，避免整本小说完成后才允许阅读。

## 11. 开发约束

1. 先检查 AiReaderRN 当前项目结构、已有 SQLite 数据表、小说解析模块及 Node.js 服务代码。
2. 优先复用已有代码和数据结构，不重复实现已有功能。
3. 不得擅自修改现有阅读器架构。
4. 精校模块保持独立，降低与 TTS、阅读器及小说解析模块的耦合。
5. 原始小说必须保持不变。
6. 不允许仅使用内存保存任务进度。
7. 不允许一次性将整本小说发送给 AI。
8. 不允许把 AI 返回结果直接覆盖原文。
9. 关键操作添加日志，方便定位失败分块。
10. 编写必要的单元测试，重点测试分块完整性、结果合并、断点恢复及模型异常处理。

## 12. 开发顺序

第一阶段：
- 文本解析。
- 文本分块。
- AI Client。
- 精校 Prompt。
- 单块精校。

第二阶段：
- 任务管理。
- 并发控制。
- 数据库持久化。
- 失败重试及断点续传。

第三阶段：
- HTTP API。
- RN 进度展示。
- 章节级结果同步。
- 精校版本管理。

第四阶段：
- Diff 修改对比。
- 人物及专有名词上下文管理。
- 精校质量优化。

**开发前先分析现有项目，输出实施计划和需要修改的文件清单，确认后再分阶段实现。不要一次性重构整个项目。**
