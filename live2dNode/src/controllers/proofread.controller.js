// 整本小说精校（AI 精校）控制器：与小说 TTS 控制器完全独立
// AI 地址 / KEY / 模型由客户端请求头传入（X-AI-Base-URL / X-AI-Key / X-AI-Model），服务端不配置、不落盘、不进日志
// 字数不设校验：上限由 express.text 的 bodyLimit 决定（见 app.js / config/proofread.js）
import {
  isSafeId,
  startJob,
  getStatus,
  stopJob,
  listFiles,
  readOutput,
  sweep,
} from "../services/proofread/proofreadService.js";

/** 统一 JSON 错误响应（只用于会写盘/读盘、可能抛错的 handler） */
function failJson(res, err, label) {
  console.error(label, err);
  if (!res.headersSent) res.status(500).json({ error: err.message || "server error" });
}

/** 读取客户端传入的 AI 参数（走请求头，KEY 不出现在 URL 与日志里） */
function readAi(req) {
  return {
    baseURL: String(req.get("x-ai-base-url") || "").trim(),
    apiKey: String(req.get("x-ai-key") || "").trim(),
    model: String(req.get("x-ai-model") || "").trim(),
  };
}

/**
 * 处理 POST /novel/proofread?clientId=xxx&filename=xxx 整本小说精校：
 * body 为 UTF-8 纯文本（text/plain），请求头带 AI 参数 -> JS 精校 + 后台 AI 逐块精校（单任务槽，忙时 409）。
 */
export function handleProofreadStart(req, res) {
  const { clientId, filename } = req.query ?? {};
  const ai = readAi(req);
  if (!isSafeId(clientId)) return res.status(400).json({ error: "缺少或非法的 clientId" });
  if (!/^https?:\/\/\S+$/i.test(ai.baseURL) || ai.baseURL.length > 300) {
    return res.status(400).json({ error: "缺少或非法的请求头 X-AI-Base-URL（需 http(s):// 开头）" });
  }
  if (!ai.model || ai.model.length > 100) {
    return res.status(400).json({ error: "缺少或非法的请求头 X-AI-Model" });
  }
  if (ai.apiKey.length > 300) {
    return res.status(400).json({ error: "请求头 X-AI-Key 过长" });
  }
  if (typeof req.body !== "string" || !req.body.trim()) {
    return res.status(400).json({ error: "请求体需为 text/plain 纯文本（UTF-8）且不能为空" });
  }
  try {
    const r = startJob(clientId, filename, req.body, ai);
    if (r.busy) return res.status(409).json({ error: "已有精校任务进行中", job: r.job });
    res.status(202).json({ jobId: r.jobId, totalChunks: r.totalChunks });
  } catch (err) {
    failJson(res, err, "精校任务启动失败:");
  }
}

/** 处理 GET /novel/proofread/status 精校进度查询（全局单任务，无需 jobId） */
export function handleProofreadStatus(req, res) {
  res.json(getStatus());
}

/** 处理 POST /novel/proofread/stop 中止当前精校任务 */
export function handleProofreadStop(req, res) {
  const r = stopJob();
  if (!r.ok) return res.status(409).json({ error: r.message });
  res.json({ status: "cancelled" });
}

/** 处理 GET /novel/proofread/files?clientId=xxx 查询该客户端已完成的精校文件 */
export function handleProofreadFiles(req, res) {
  const { clientId } = req.query ?? {};
  if (!isSafeId(clientId)) return res.status(400).json({ error: "缺少或非法的 clientId" });
  res.json({ files: listFiles(clientId) });
}

/** 处理 GET /novel/proofread/file/:jobId?clientId=xxx 下载精校结果 TXT */
export function handleProofreadFile(req, res) {
  const { clientId } = req.query ?? {};
  const { jobId } = req.params ?? {};
  if (!isSafeId(clientId) || !isSafeId(jobId)) {
    return res.status(400).json({ error: "缺少或非法的 clientId / jobId" });
  }
  try {
    sweep();
    const r = readOutput(clientId, jobId);
    if (!r) return res.status(404).json({ error: "文件不存在或已过期" });
    res.set("Content-Type", "text/plain; charset=utf-8");
    res.set("Content-Disposition", `attachment; filename*=UTF-8''${encodeURIComponent(r.filename)}`);
    res.send(r.text);
  } catch (err) {
    failJson(res, err, "精校结果下载失败:");
  }
}
