# AI 精校接口实施方案（live2dNode，v3：服务端单任务作业 + 文件留存）

> 目标：在 [`novel.routes.js`](../live2dNode/src/routes/novel.routes.js:1) 新增「上传整本 TXT → 服务端精校 → 留存可下载」的精校能力，精校内容 = [`js精校规则说明.md`](../live2dNode/js精校规则说明.md:1) 的 6 条确定性规则 + AI 的错别字/标点/语法级纠错。
> 约束：代码最少、零新依赖、不引入数据库（用文件系统 + 单个内存任务槽）；**精校与小说 TTS 的逻辑代码完全隔离**（`config/proofread.js`、`services/proofread/`、`controllers/proofread.controller.js` 各自独立），**只有路由注册放在同一个 `novel.routes.js`**；**AI 地址 / KEY / 模型由客户端用请求头 `X-AI-Base-URL` / `X-AI-Key` / `X-AI-Model` 传入**（服务端不配置、不落盘、不进日志）。

---

## 0. 两版方案对比与结论

| 维度 | 本方案（服务端作业 + 文件留存） | v2 方案（两个无状态接口 + 客户端循环） |
| --- | --- | --- |
| 客户端复杂度 | **低**：上传 → 轮询进度 → 下载 | 高：切块循环、进度落盘、断点、重试、取消、拼接 |
| 服务端代码量 | 较高：任务槽 + 状态机 + 上传 + 落盘 + 列表 + 清理 + 中止，5 个接口约 220 行 | 低：2 个接口约 90 行 |
| 断网 / APP 退出 | **零损失**：任务在服务端跑完，7 天内随时取 | 零损失（已完成块在客户端落盘） |
| 客户端中止 | 支持（stop 接口 + AbortController 停掉在途请求） | 支持（不发下一请求即可） |
| 长连接 / 网关超时 | 无（上传、轮询、下载都是短请求） | 无 |
| 多客户端 / 多本并发 | **单本全局串行**，忙时 409 拒绝 | 服务端无状态可并发（LLM 侧可能 429） |
| 进程重启 / 断电 | 内存槽丢失，残留目录需处理（启动即清） | 天然无损（进度在客户端） |
| 结果归属 | 服务端按 `clientId` 索引，跨设备/重装可取，7 天过期 | 结果本来就在客户端，无过期问题 |
| 运维成本 | 需磁盘目录、路径穿越防护、7 天懒清理 | 无 |
| 传输方式 | 整本一次上传（`text/plain`，0 依赖） | 每块一次 JSON（总字节≈整本） |

**结论：采用本方案。** 产品形态（后台跑、可中止、可看进度、结果留存）由客户端体验决定，服务端多出的 ~130 行是必要成本；而「全局同时只允许一本」这条约束把持久化难度直接降到最低——**只有一个任务对象，不需要任务表、不需要 SQLite**，磁盘上只需 `meta.json` + `output.txt`。v2 方案在「服务端零状态」上更纯粹，但把循环、进度、续跑全部压给 RN 客户端，客户端代码量反而更大，且无法支持“关闭 APP 后回来取结果”这一核心场景。

从 v2 保留的关键设计：

1. **格式规则全部 JS，AI 只做行内替换**（AI 输入输出都是行数组，行数必须一致，结构由 JS 独占）；
2. **不做长度幅度校验**（乱码行被 AI 大幅重写是预期行为）；
3. **不新增依赖**（上传用 `express.text({ type: "text/plain" })`，不用 multer）；
4. **块级失败回退原文 + 计数**，不因一块失败重跑整本（省 token）；
5. 13 条 md 回归样例 + 幂等断言作为质量底线。

---

## 1. JS / AI 分工（不变）

| 能力 | 归属 | 理由 |
| --- | --- | --- |
| 规则 1 基础清理 / 规则 2 全半角与省略号 / 规则 3 标题修复 / 规则 4 句中换行合并 / 规则 5 段落修复与硬切 / 规则 6 无标题自动分章 | **纯 JS** | 确定性、幂等、可单测、与阅读器及移动端口径一致 |
| 错别字、多字/漏字/重复字、语法与指代、乱码行重整、语义级错误标点 | **AI** | 需语义与上下文 |

---

## 2. 架构：单个内存任务槽 + 文件系统（无数据库）

```mermaid
flowchart TD
  A[POST /novel/proofread 上传 UTF-8 全文] --> B{内存任务槽是否占用}
  B -- 是 --> R[409 拒绝 并返回当前任务进度]
  B -- 否 --> C[创建任务 写 meta.json]
  C --> D[JS 精校 规则1到6 得到 lines 与 stats]
  D --> E[按行分块 约1200字一块 记录 totalChunks]
  E --> F[串行取下一块]
  F --> G[AI 行内纠错 失败重试2次 仍失败则该块回退原文]
  G --> H[更新 doneChunks 与 meta.json 进度]
  H --> I{aborted}
  I -- 是 --> J[中止在途请求 删除任务目录 status cancelled]
  I -- 否 --> K{还有下一块}
  K -- 是 --> F
  K -- 否 --> L[拼回 lines 再跑一遍 JS 精校 写 output.txt]
  L --> M[status done 可下载 保留7天]
  P[POST /novel/proofread/stop] --> I
  Q[GET /novel/proofread/status] --> S[返回 doneChunks 与百分比]
```

设计要点：

- **单任务槽**：模块级变量 `currentJob`（`{ id, clientId, ai, controller, aborted, doneChunks, totalChunks, ... }`）。存在即代表“正在精校”，新上传直接 409。
- **串行执行**：全局只有一本，天然串行，**不需要并发池**，也不会撞 429。
- **中止**：`currentJob.aborted = true` + `controller.abort()`；OpenAI SDK 支持 `create(body, { signal })`，在途块立即中断，循环检查 `aborted` 后退出并清理目录。
- **进度**：块级（1200 字/块，100 万字约 830 块），足够细。
- **重启**：进程重启后内存槽为空 → `status` 返回 `idle`；启动时扫一遍目录，把 `meta.status === "running"` 的残留目录删掉（只 2 行，不做断点续跑——单本重跑成本可接受，不为此引入中间态持久化）。

---

## 3. 存储布局与清理

```
tmp/proofread/                                   # 可用 PROOFREAD_DIR 覆盖
  {clientId}/{jobId}/meta.json                   # id, clientId, filename, size, status, stats, createdAt
  {clientId}/{jobId}/output.txt                  # 精校结果（仅 done 时存在，UTF-8 无 BOM）
```

- `clientId` / `jobId` 只允许 `[A-Za-z0-9_-]`，下载与列表路径一律用白名单校验（杜绝路径穿越）。
- **懒清理**（无定时器、无依赖）：在 `files` / `file` / 上传入口先调 `sweep()`，遍历 `dir/*/*`，目录 `mtimeMs` 超过 `keepDays`（默认 7）即 `fs.rmSync(recursive)`。
- 中止 / 失败的任务目录立即删除，不留半成品。

---

## 4. 接口契约（5 个，沿用现有裸 JSON 风格，无 success 壳）

### 4.1 `POST /novel/proofread?clientId=abc&filename=斗破苍穹.txt` —— 上传并启动

```
Content-Type: text/plain; charset=utf-8
X-AI-Base-URL: http://127.0.0.1:1234/v1     # 必填，须 http(s):// 开头，OpenAI 兼容端点
X-AI-Key: lm-studio                          # 可空（本地 LM Studio 不校验）
X-AI-Model: qwen/qwen3-1.7b                  # 必填
body: 整本 TXT 的 UTF-8 文本
```

| 情况 | 响应 |
| --- | --- |
| 正常 | `202` + `{ "jobId": "20261231-081800-ab12", "totalChunks": 830 }` |
| 已有任务在跑 | `409` + `{ "error": "已有精校任务进行中", "job": { "jobId", "doneChunks", "totalChunks", "percent" } }` |
| 缺/非法 `clientId` | `400` + `{ "error": "缺少或非法的 clientId" }` |
| 缺/非法 `X-AI-Base-URL` / `X-AI-Model` | `400` + `{ "error": "缺少或非法的请求头 X-AI-Base-URL（需 http(s):// 开头）" | "…X-AI-Model" }` |
| 请求体非纯文本 / 空白 | `400` + `{ "error": "请求体需为 text/plain 纯文本（UTF-8）且不能为空" }` |
| 请求体超过 `bodyLimit`（20mb ≈ 700 万汉字） | `413` + `{ "error": "请求体超过上限（20mb）" }`（`express.text` 直接拒绝，不另判字数） |

> 只有这一个接口需要 AI 参数（`status` / `stop` / `files` / `file` 都不需要）。参数放在请求头而不是 query，避免 KEY 进入 URL、访问日志和代理日志。

### 4.2 `GET /novel/proofread/status` —— 进度（全局单任务，无需 jobId）

```json
{ "status": "running", "jobId": "20261231-081800-ab12",
  "doneChunks": 120, "totalChunks": 830, "percent": 14, "elapsedMs": 12345 }
```

- `status` ∈ `idle` | `running` | `done` | `cancelled` | `failed`
- `done` 时附带 `stats` 与 `failedChunks`（AI 回退原文的块数）
- 无任务（首次或重启后）→ `{ "status": "idle" }`

### 4.3 `POST /novel/proofread/stop` —— 中止

| 情况 | 响应 |
| --- | --- |
| 有任务在跑 | `200` + `{ "status": "cancelled" }`（当前在途 AI 请求被 abort，目录被删） |
| 无任务 | `409` + `{ "error": "当前没有正在精校的任务" }` |

### 4.4 `GET /novel/proofread/files?clientId=abc` —— 我的精校文件列表

```json
{ "files": [ { "jobId": "20261231-081800-ab12", "filename": "斗破苍穹.txt",
               "size": 1342177, "createdAt": 1767164280000, "expiresAt": 1767769080000 } ] }
```

按 `createdAt` 倒序；只列 `status === "done"` 的；不存在则 `{ "files": [] }`。

### 4.5 `GET /novel/proofread/file/:jobId?clientId=abc` —— 下载

- `200` + `Content-Type: text/plain; charset=utf-8`、`Content-Disposition: attachment; filename*=UTF-8''<encoded>`，body = 精校结果。
- `404` + `{ "error": "文件不存在或已过期" }`。

---

## 5. 实现细节

### 5.1 `jsPolish.js`（确定性，逐条按 md 规范实现，约 350 行，零依赖）

| 函数 | 对应规范 |
| --- | --- |
| `basicClean(text)` | 规则 1：删 `[\u200B-\u200D\uFEFF]`、`\t`→空格、删不可见控制字符、`\r\n`/`\r`→`\n`、`\u3000`→空格、` {2,}`→空格、trim、空行合并（首尾空行丢弃） |
| `normalizeWidthLines(lines)` | 规则 2：行级过滤 → 5.1 全角字母数字（码位 -0xFEE0）→ 5.2 省略号 → 5.3 中文语境半角标点转全角（三条同时满足才转） |
| `repairHeadingLines(lines)` | 规则 3：待处理栈 + 四优先级 + 预算防死循环 |
| `joinSentenceLines(lines, on)` | 规则 4：跨行状态（上一行是否标题行），双端均为 CJK 才合并 |
| `repairParagraphs(lines)` | 规则 5：超 200 行 → `splitSentences` → 对话句独立成段 + 旁白 120 归并 → `hardWrap` 兜底 |
| `generateChapters(lines)` | 规则 6：全文无标题且非空字 ≥ 3000 时按行切章，插 `第N章`，丢弃空行 |
| `isHeadingLine` / `splitHeadingFromPiece` / `splitSentences` / `hardWrap` | 共用辅助，口径见 md 第 2 / 6 / 8.1 / 8.2 节 |
| `statsOf(...)` | 规则 7 统计口径 |

导出：`polishText(text)` → `{ text, lines, stats }`（没有 options 开关，只有这一个导出）。

### 5.2 `proofreadService.js`（任务 + AI + 存储，约 220 行）

1. `start(clientId, filename, text, ai)`：校验忙碌 → 建目录写 `meta.json`（不含 `ai`）→ 起异步任务（不 await，接口立刻 202）→ 返回 `{ jobId, totalChunks }`；`ai = { baseURL, apiKey, model }` 只挂在任务对象上，任务结束 `job.ai = null`。
   - `totalChunks` 需在 JS 精校+分块后才确定，所以 202 响应里返回的是**启动时的估算**？—— 不：先同步做完 `polishText` 与分块（纯 JS，百万字也就百毫秒级），再返回准确 `totalChunks`，然后再把 AI 循环放到后台异步执行。
2. 分块：按行累加，达到 `chunkChars`（默认 600）切块，**不切分单行**（JS 精校后每行 ≤ 200 字），空行不计字数。
3. 循环：`for` 每块 → 检查 `aborted` → 调 `proofreadLines(block)`（含 2 次重试）→ 失败则该块整块回退原文并 `failedChunks++` → `doneChunks++` 并写 `meta.json`。
4. 收尾：拼回 `lines` → 再跑一遍 `polishText`（免费，兜格式并保证幂等）→ 写 `output.txt` → `meta.status = "done"`。
5. `stop()`：`aborted = true; controller.abort()` → 循环退出 → 删目录 → 状态 `cancelled`。
6. `status()` / `listFiles(clientId)` / `readFile(jobId, clientId)` / `sweep()`：全部走 `fs`，无 DB。

**`proofreadLines(lines, ai, signal)`（AI 单块）**：
- prompt：输入 `{"lines":[...]}`，输出 `{"lines":[...]}`；行数、顺序必须一致；禁止合并行/拆行/增删行/行内换行；只修错别字、多字漏字重复字、明显语法与断句、明显乱码与错标点；禁改剧情、人物地名组织名、文学表达，不确定不改；不输出解释。**附 1 个 2 行 few-shot 例子**（小模型靠例子才守得住行数）。
- 调用：按 `ai` 现场 `new OpenAI({ baseURL: ai.baseURL, apiKey: ai.apiKey || "not-needed" })`（SDK 复用全局连接池，按次创建代价可忽略；SDK 要求 apiKey 非空，本地空 KEY 用占位值），`model: ai.model`、`temperature: 0`、`timeout: timeoutMs`、`signal: controller.signal`；**不传 `response_format`**（LM Studio 兼容端点不一定支持，报 400 就等于白跑一轮）。
- 解析：剥 `<think>...</think>` → 取 json 代码块 → 取首个 `{...}` → `JSON.parse`，与 [`parseSegments()`](../live2dNode/src/services/novel/novelService.js:27) 同款容错。
- 校验（4 行）：JSON 不合法 / `lines` 非数组 / 长度不等 / 存在非字符串项 → 该块失败（重试，仍失败回退原文）；输入行非空而 AI 返回空 → 该行回退原行。
- **不做长度幅度校验**（乱码行被大幅重写是预期）。

### 5.3 配置（独立文件 `src/config/proofread.js`）

```js
// 留存 7 天（产品规则）、重试 2 次、单次超时 120s、请求体上限 20mb（≈700 万汉字，整本字数天花板）都是固定值，不做成环境变量
const KEEP_DAYS = 7;
const RETRIES = 2;
const TIMEOUT_MS = 120000;
const BODY_LIMIT = "20mb";

export const proofreadConfig = {
  dir: process.env.PROOFREAD_DIR || "tmp/proofread",             // 文件留存根目录
  keepDays: KEEP_DAYS,                                           // 留存天数
  chunkChars: Number(process.env.PROOFREAD_CHUNK_CHARS || 600),  // 每块目标字数（本地 1.7B 建议 600，线上大模型可调 1200~2000）
  retries: RETRIES,                                              // 单块失败重试
  timeoutMs: TIMEOUT_MS,                                         // 单次 AI 请求超时（本地 1.7B 实测单块约 27s，留足余量）
  bodyLimit: BODY_LIMIT,                                         // 上传纯文本的请求体上限（透传给 express.text 的 limit，不另判字数）
};
```

只有 `PROOFREAD_DIR` 与 `PROOFREAD_CHUNK_CHARS` 两个环境变量，其余 4 项收紧为文件内常量（原先 6 个 env 属过度配置）。
[`config/novel.js`](../live2dNode/src/config/novel.js:1) 只保留小说 TTS 的 `novelConfig`，不再混放精校配置；**AI 参数不在这里配**（客户端请求头传入），所有精校参数都由服务端独占，不开放给客户端。

### 5.4 本地模型（LM Studio 的 qwen/qwen3-1.7b）适配

联调由客户端请求头决定（例：`X-AI-Base-URL: http://127.0.0.1:1234/v1`、`X-AI-Model: qwen/qwen3-1.7b`；LM Studio 的 OpenAI 兼容端点必须带 `/v1`）。精校**不读** `.env` 的 `OPENAI_*`（那是 chat / 小说 TTS 用的 [`llmConfig`](../live2dNode/src/config/llm.js:2)），所以本地与线上是同一套代码，切换只换客户端传的头。

针对 1.7B 小模型的加固点（都在 `proofreadService.js` 内，合计 ~10 行）：

| 风险 | 加固 |
| --- | --- |
| Qwen3 思考模式输出会带 `<think>...</think>` | 解析前先剥 `/<think>[\s\S]*?<\/think>/gi` |
| LM Studio 不一定支持 `response_format` | 不传该字段，只靠容错解析（见 5.2） |
| 1.7B 难以自觉保持行数 | prompt 给 2 行 few-shot + 硬性声明“lines 数量必须与输入相同”；行数不符即该块失败 → 重试 2 次 → 回退原文 |
| 输出偏长易截断 | `chunkChars` 默认 600；不设 `max_tokens`（用 LM Studio 默认） |
| 本地推理偶发挂起 | `timeoutMs=120000` + `retries=2`；单任务串行不会压满本地模型 |

本地 1.7B 能跑通链路与全部契约，但纠错质量有限；质量不足时把客户端传的 `X-AI-*` 换成线上模型即可，服务端与 JS 精校层完全不受影响。

**真实冒烟记录（qwen/qwen3-1.7b，1 块 / 57 字，27s，failedChunks=0）**：

| 输入 | 输出 |
| --- | --- |
| `他轻轻的推开门,屋里很安静。“谁?”他问。` | `他轻轻地推开门，屋里很安静。“谁？”他问。`（`,?` 已由 JS 规则 2 处理，AI 修 `轻轻的`→`轻轻地`） |
| `他的的心情很不错，在在屋里走来走去，说说笑笑，还还不停的哼着歌。` | `他的心情很不错，在屋内走来走去，说说笑笑，而且还不断哼着歌。` |

注意：小模型会做轻微改写（`在在屋里`→`在屋内`、`还还不停的`→`而且还不断`），属于 prompt 层面“最小必要修改”约束的边界；若要求更保守，可把 prompt 第 3 条收紧为「只删重复字、不替换词组」。真正的质量门槛建议用线上大模型。

**改请求头传参后的二次冒烟（qwen/qwen3-1.7b，1 块 / 30 字，83s，failedChunks=0）**：`.env` 里故意留错的 `OPENAI_*`（`http://127.0.0.1:1/v1`）不影响精校；`他轻轻的推开门，他的的心情很不错，在在屋里走来走去。` → `他轻轻的推开门，他的心情很不错，在屋里走来走去。`；`meta.json` 中确认 **无 KEY、无 `ai` 字段**。

### 5.5 控制器、路由与代码隔离

| 层 | 小说精校 | 小说 TTS |
| --- | --- | --- |
| 配置 | [`config/proofread.js`](../live2dNode/src/config/proofread.js:1) → `proofreadConfig` | [`config/novel.js`](../live2dNode/src/config/novel.js:1) → `novelConfig` |
| 服务 | `services/proofread/`：`jsPolish.js` + `proofreadService.js` | [`services/novel/novelService.js`](../live2dNode/src/services/novel/novelService.js:1) |
| 控制器 | [`controllers/proofread.controller.js`](../live2dNode/src/controllers/proofread.controller.js:1)（5 handler + `X-AI-*` 校验） | [`controllers/novel.controller.js`](../live2dNode/src/controllers/novel.controller.js:1)（3 handler） |
| 路由 | [`routes/novel.routes.js`](../live2dNode/src/routes/novel.routes.js:1)：注册 5 条，handler 从 `proofread.controller.js` 导入 | 同文件：注册 3 条 |

- 5 个 handler：`handleProofreadStart` / `handleProofreadStatus` / `handleProofreadStop` / `handleProofreadFiles` / `handleProofreadFile`，沿用现有日志兜底风格。
- `handleProofreadStart` 校验顺序：`clientId` → `X-AI-Base-URL`（须 `http(s)://`，≤300 字）→ `X-AI-Model`（≤100 字）→ `X-AI-Key`（≤300 字，可空）→ 请求体为 text/plain 且非空白（**不判字数**，上限由 `bodyLimit` 兜），再 `startJob(clientId, filename, req.body, ai)`。
- **密钥安全**：只在内存任务对象 `job.ai` 上；`meta.json` 不含 `ai` 字段；`progressOf()` 不吐任何 AI 参数；任务结束（done / failed / cancelled）即 `job.ai = null`。
- [`app.js`](../live2dNode/src/app.js:29)：新增 `app.use(express.text({ type: "text/plain", limit: proofreadConfig.bodyLimit }))`（限流值取精校配置的 `bodyLimit`，单一来源；现有 `express.json()` 默认 100kb，不适用于上传全文；上传走 `text/plain`，**无需改动 json 限制**，也不引入 multer）；路由挂载后新增 4 行错误兜底，把 body 超限的 `entity.too.large` 转成 JSON `413`；CORS `allowedHeaders` 追加 `X-AI-Base-URL` / `X-AI-Key` / `X-AI-Model`。

---

## 6. 明确不做的事

| 不做 | 理由 |
| --- | --- |
| 数据库 / 任务表 | 全局只允许一本 → 单内存槽 + 两个文件足够 |
| 多本并行 / 并发池 | 业务约束就是单本串行；也天然规避 429 |
| 进程重启的断点续跑 | 收益低、要新增中间态持久化；改为启动时清理残留目录 |
| 进度推送（SSE/WebSocket） | 轮询 `status` 即可，客户端每 2~3 秒一次，代码最少 |
| 文件编码探测（GBK 等） | 接口收 UTF-8 文本，解码是客户端职责（md 规范第一条即要求输入为已解码 Unicode） |
| 前后文参考窗口（overlap） | 需额外切片与拼接映射代码，收益不确定 |
| 改动幅度阈值 | 小说普遍存在乱码/意义不明片段，阈值只会误伤 |
| 断点续传 / 暂停-恢复 | 已用“中止 + 重新上传”覆盖需求 |
| 单本字数上限校验 | 真实上限是请求体 `20mb`（≈700 万汉字）；再判一次字数是重复护栏，还会把线上限砍到 100 万字 |

---

## 7. 改动文件清单（新增 5 个，修改 6 个）

| 文件 | 动作 | 内容 |
| --- | --- | --- |
| `src/config/proofread.js` | 新增 | `proofreadConfig`（6 字段，独立于 `novelConfig`） |
| `src/services/proofread/jsPolish.js` | 新增 | 规则 1~6 + 统计，纯函数零依赖 |
| `src/services/proofread/proofreadService.js` | 新增 | 单任务槽 + 分块循环 + AI（客户端参数）+ 中止 + 文件存储 + 懒清理 |
| `src/controllers/proofread.controller.js` | 新增 | 5 个 handler + `X-AI-*` 头读取与校验 |
| `tests/novel-proofread.test.js` | 新增 | 13 条回归 + 幂等 + AI mock + 任务/存储/契约/请求头校验（28 例） |
| [`src/config/novel.js`](../live2dNode/src/config/novel.js:1) | 修改 | 移除精校配置段（只剩 TTS 的 `novelConfig`） |
| [`src/controllers/novel.controller.js`](../live2dNode/src/controllers/novel.controller.js:1) | 修改 | 移除 5 个精校 handler（只剩 TTS 的 3 个） |
| [`src/routes/novel.routes.js`](../live2dNode/src/routes/novel.routes.js:1) | 修改 | 注册 5 条精校路由，handler 从 `proofread.controller.js` 导入 |
| [`src/app.js`](../live2dNode/src/app.js:1) | 修改 | 新增 `express.text({ type: "text/plain", limit: proofreadConfig.bodyLimit })`；路由后加 `entity.too.large` → JSON `413` 兜底；CORS `allowedHeaders` 追加 `X-AI-*` 三个头 |
| [`API.md`](../live2dNode/API.md:1) | 修改 | 5 个接口说明 + 请求头参数 + 客户端调用流程 |
| [`.env.example`](../live2dNode/.env.example:1) | 修改 | 追加 `PROOFREAD_DIR` / `PROOFREAD_CHUNK_CHARS` 2 个键，并注明 AI 参数由客户端请求头传入 |

不新增依赖：复用现有 `openai` SDK；**不复用** [`chatService.js`](../live2dNode/src/services/llm/chatService.js:12)（猫娘系统提示词 + 联网工具会污染精校），也不复用 [`llmConfig`](../live2dNode/src/config/llm.js:2)（精校的模型参数来自客户端）。

---

## 8. 验收与测试

1. **13 条回归样例**（md 第 12 节）：全部在 `polishText` 层断言。
2. **幂等**：`polishText(polishText(x).text).text === polishText(x).text`。
3. **AI mock 3 例**：正常（等长替换、`failedChunks` 正确）；行数不符或非法 JSON（重试后回退原文，任务仍 `done`，`failedChunks=1`）；空串回退（非空输入 + 空输出 → 回退原行）。
4. **不做幅度校验**：含乱码长行被 AI 返回短行 → 采纳 AI 输出。
5. **任务契约**：上传后立刻返回 `totalChunks`；运行中再次上传 → 409 且带当前进度；`stop` → 状态 `cancelled` 且任务目录被删除；`status` 在 `done` 后带 `stats`。
6. **存储契约**：`files` 只列 `done` 且按时间倒序；`file/:jobId` 内容与 `output.txt` 一致；非法 `jobId`/`clientId`（含 `..`）→ 400/404；`sweep()` 删除超过 `keepDays` 的目录。
7. **并发/单任务**：用 mock 让 AI 调用挂起，验证第二本上传被 409 拒绝。

---

## 9. 执行顺序

1. `services/proofread/jsPolish.js`：规则 1~6 + 辅助函数 + 统计（含 13 条回归口径自检）。
2. `config/proofread.js`：`proofreadConfig`（独立文件，不与 TTS 混放）。
3. `services/proofread/proofreadService.js`：单任务槽 + 分块循环 + `proofreadLines(lines, ai, signal)`（重试/回退）+ 中止 + 文件读写 + `sweep`。
4. `novel.controller.js` + `novel.routes.js`：5 个 handler / 5 条路由。
5. `app.js`：`express.text` 中间件。
6. `tests/novel-proofread.test.js`：回归 + 幂等 + AI mock + 任务/存储契约。
7. `API.md`：接口说明 + 客户端调用流程（上传 → 轮询 → 中止 → 列表 → 下载）。
