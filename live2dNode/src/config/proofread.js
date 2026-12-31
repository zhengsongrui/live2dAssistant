// 整本小说精校（JS 规则 1~6 + AI 行内纠错）配置，统一收口（经 .env 可覆盖）
// 注意：AI 地址 / KEY / 模型由客户端在请求头传入（X-AI-Base-URL / X-AI-Key / X-AI-Model），不在此配置
// 留存 7 天（产品规则）、重试 2 次、单次超时 120s、请求体上限 20mb（≈700 万汉字，即整本字数天花板）都是固定值，不做成环境变量
const KEEP_DAYS = 7;
const RETRIES = 2;
const TIMEOUT_MS = 120000;
const BODY_LIMIT = "20mb";

export const proofreadConfig = {
  // 精校结果留存根目录（{dir}/{clientId}/{jobId}/meta.json + output.txt）
  dir: process.env.PROOFREAD_DIR || "tmp/proofread",
  // 留存天数（超期由懒清理删除）
  keepDays: KEEP_DAYS,
  // 每块目标字数（本地 1.7B 建议 600，线上大模型可调 1200~2000）
  chunkChars: Number(process.env.PROOFREAD_CHUNK_CHARS || 600),
  // 单块失败重试次数
  retries: RETRIES,
  // 单次 AI 请求超时（毫秒）
  timeoutMs: TIMEOUT_MS,
  // 上传纯文本的请求体上限（直接透传给 express.text 的 limit；20mb ≈ 700 万汉字，不再额外判字数）
  bodyLimit: BODY_LIMIT,
};
