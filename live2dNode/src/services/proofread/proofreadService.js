// 整本小说精校服务：JS 精校（规则 1~6） + AI 行内纠错，单任务槽 + 文件系统（无数据库）
// 约束：服务端同时只允许一本小说精校；忙时新请求被拒绝；进度/中止/结果留存 7 天
import fs from "node:fs";
import path from "node:path";
import OpenAI from "openai";
import { proofreadConfig } from "../../config/proofread.js";
import { polishText } from "./jsPolish.js";

const SYSTEM_PROMPT = "你只输出合法 JSON。";
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

// 当前正在执行的任务（单任务槽）与最近一次任务（供 done / failed 后查询）
let currentJob = null;
let lastJob = null;

/** clientId / jobId 白名单校验（防路径穿越） */
export function isSafeId(v) {
  return typeof v === "string" && ID_RE.test(v);
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readMeta(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeMeta(job) {
  const meta = {
    id: job.id,
    clientId: job.clientId,
    filename: job.filename,
    status: job.status,
    stats: job.stats,
    failedChunks: job.failedChunks,
    createdAt: job.createdAt,
  };
  fs.writeFileSync(path.join(job.dir, "meta.json"), JSON.stringify(meta));
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/** 文件名仅用于展示与下载头，不参与路径拼接 */
function sanitizeFilename(name) {
  const base = path.basename(String(name || "novel.txt"))
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_")
    .slice(0, 100);
  return base || "novel.txt";
}

function newJobId() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
  return `${stamp}-${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * 解析 AI 返回文本为 lines 数组（容错：剥 think、取代码块、取首个 JSON 对象）
 * @returns {string[] | null} 解析失败返回 null
 */
function parseLinesJson(raw) {
  let s = String(raw ?? "").replace(/<think>[\s\S]*?<\/think>/gi, "");
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) s = fence[1];
  else {
    const m = s.match(/\{[\s\S]*\}/);
    if (m) s = m[0];
  }
  try {
    const data = JSON.parse(s.trim());
    return data && Array.isArray(data.lines) ? data.lines : null;
  } catch {
    return null;
  }
}

/** 单块 prompt：行数组进、行数组出，行数与顺序必须一致（附 2 行 few-shot 帮小模型守行数） */
function buildPrompt(lines) {
  return `请对下面 JSON 里的每一行文本做精校，只做最小必要修改。

规则：
1. 只输出一个 JSON 对象，格式：{"lines":["第一行","第二行"]}；不要输出任何解释、注释或 Markdown 代码块。
2. 输出的 lines 数量必须与输入完全相同、顺序一致；禁止合并行、拆行、增删行；禁止在行内添加换行；输入为空字符串的行必须输出空字符串。
3. 允许修改：错别字、多字、漏字、重复字、明显语法错误、明显错误或缺失的标点、明显乱码与断裂的断句。
4. 禁止修改：剧情、人物/地点/组织名称、作者的文学表达；不确定的地方保持原样。
5. 无法辨认的乱码或意义不明片段保持原样，不得删除原文内容。

示例：
输入：{"lines":["他轻轻的推开门,屋里很安静。","“谁?”他问。"]}
输出：{"lines":["他轻轻地推开门，屋里很安静。","“谁？”他问。"]}

输入：
${JSON.stringify({ lines })}
输出：`;
}

/**
 * AI 单块精校：输入行数组，输出等长行数组
 * 校验：JSON 合法 / lines 是数组 / 长度一致 / 元素均为字符串；输入非空而返回空 -> 回退原行
 * 不做长度幅度校验（乱码行被大幅重写是预期行为）
 * @param {string[]} lines 待精校的行
 * @param {{ baseURL: string, apiKey?: string, model: string }} ai 客户端传入的 AI 参数（只存内存，不落盘、不进日志）
 * @param {AbortSignal} [signal] 中止信号
 * @returns {Promise<string[]>} 精校后的等长行数组
 */
export async function proofreadLines(lines, ai, signal) {
  // 按客户端传入的参数建客户端：OpenAI SDK 复用全局连接池，按次创建代价可忽略
  // SDK 要求 apiKey 非空；本地 LM Studio 不校验 KEY，用占位值
  const client = new OpenAI({ baseURL: ai.baseURL, apiKey: ai.apiKey || "not-needed" });
  const res = await client.chat.completions.create(
    {
      model: ai.model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: buildPrompt(lines) },
      ],
      temperature: 0,
    },
    { timeout: proofreadConfig.timeoutMs, signal }
  );
  const out = parseLinesJson(res.choices?.[0]?.message?.content ?? "");
  if (!Array.isArray(out)) throw new Error("AI 未返回合法 JSON");
  if (out.length !== lines.length) throw new Error(`AI 返回行数不一致：期望 ${lines.length}，实际 ${out.length}`);
  if (out.some((l) => typeof l !== "string")) throw new Error("AI 返回的 lines 含非字符串项");

  return lines.map((src, i) => (src.trim() && !out[i].trim() ? src : out[i]));
}

/** 按行累加切块（不切分单行；空行不计字数） */
function chunkLines(lines) {
  const chunks = [];
  let cur = [];
  let size = 0;
  for (const line of lines) {
    const n = line === "" ? 0 : line.trim().length;
    if (cur.length && size + n > proofreadConfig.chunkChars) {
      chunks.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(line);
    size += n;
  }
  if (cur.length) chunks.push(cur);
  return chunks;
}

/** 单块重试：失败重试 retries 次，仍失败则该块整块回退原文（不重跑整本） */
async function proofreadChunkWithRetry(chunk, job) {
  let lastErr;
  for (let attempt = 0; attempt <= proofreadConfig.retries; attempt++) {
    if (job.aborted) throw new Error("任务已中止");
    try {
      return await proofreadLines(chunk, job.ai, job.controller.signal);
    } catch (err) {
      if (job.aborted) throw new Error("任务已中止");
      lastErr = err;
      await sleep(300 * (attempt + 1));
    }
  }
  job.failedChunks += 1;
  console.warn(`[proofread] job=${job.id} 块失败已回退原文: ${lastErr?.message}`);
  return chunk;
}

/** 后台精校主流程：逐块串行调用 AI，完成后写 output.txt */
async function runJob(job, chunks) {
  const out = [];
  try {
    for (const chunk of chunks) {
      if (job.aborted) throw new Error("任务已中止");
      const lines = await proofreadChunkWithRetry(chunk, job);
      out.push(...lines);
      job.doneChunks += 1;
      writeMeta(job);
    }
    if (job.aborted) throw new Error("任务已中止");

    // 收尾：拼回后再跑一遍 JS 精校（免费，兜格式并保证幂等）
    const final = polishText(out.join("\n"));
    fs.writeFileSync(path.join(job.dir, "output.txt"), final.text, "utf8");
    job.stats = final.stats;
    job.status = "done";
    writeMeta(job);
    console.log(`[proofread] job=${job.id} 完成，块数=${job.totalChunks}，失败回退块=${job.failedChunks}`);
  } catch (err) {
    // 中止 / 失败都不留半成品
    job.status = job.aborted ? "cancelled" : "failed";
    job.error = err.message;
    fs.rmSync(job.dir, { recursive: true, force: true });
    console.warn(`[proofread] job=${job.id} ${job.status}: ${err.message}`);
  } finally {
    job.ai = null; // 密钥只存内存，任务结束即丢弃
    if (currentJob === job) currentJob = null;
  }
}

/** 对外进度视图 */
function progressOf(job) {
  const total = job.totalChunks || 0;
  const done = job.doneChunks || 0;
  return {
    jobId: job.id,
    status: job.status,
    doneChunks: done,
    totalChunks: total,
    percent: total ? Math.min(100, Math.round((done / total) * 100)) : 100,
    elapsedMs: Date.now() - job.createdAt,
    ...(job.status === "done" ? { stats: job.stats, failedChunks: job.failedChunks } : {}),
    ...(job.status === "failed" && job.error ? { error: job.error } : {}),
  };
}

/**
 * 启动精校任务（单任务槽：已有任务在跑则拒绝）
 * JS 精校与分块是纯计算（同步、很快），这里先算完再返回准确的 totalChunks，AI 循环放后台
 * @param {string} clientId 客户端固定 ID
 * @param {string} filename 原文件名（仅展示）
 * @param {string} text 已解码的 UTF-8 全文
 * @param {{ baseURL: string, apiKey?: string, model: string }} ai 客户端传入的 AI 参数（只存内存，不写入 meta.json）
 * @returns {{ busy: boolean, job?: object, jobId?: string, totalChunks?: number }}
 */
export function startJob(clientId, filename, text, ai) {
  sweep();
  if (currentJob) return { busy: true, job: progressOf(currentJob) };

  const polished = polishText(text); // 规则 1~6（同步）
  const chunks = chunkLines(polished.lines);
  const id = newJobId();
  const dir = path.join(proofreadConfig.dir, clientId, id);
  fs.mkdirSync(dir, { recursive: true });

  const job = {
    id,
    clientId,
    filename: sanitizeFilename(filename),
    createdAt: Date.now(),
    status: "running",
    totalChunks: chunks.length,
    doneChunks: 0,
    failedChunks: 0,
    stats: polished.stats,
    ai, // 仅存内存，不写入 meta.json
    aborted: false,
    controller: new AbortController(),
    dir,
  };
  currentJob = job;
  lastJob = job;
  writeMeta(job);

  runJob(job, chunks).catch((err) => console.error("[proofread] 任务异常:", err));
  return { busy: false, jobId: id, totalChunks: chunks.length };
}

/** 查询进度（全局单任务，无需 jobId） */
export function getStatus() {
  const job = currentJob || lastJob;
  if (!job) return { status: "idle" };
  return progressOf(job);
}

/** 中止当前任务：停掉在途 AI 请求，清掉任务目录，不再消耗 token */
export function stopJob() {
  if (!currentJob) return { ok: false, message: "当前没有正在精校的任务" };
  currentJob.aborted = true;
  currentJob.status = "cancelled";
  currentJob.controller.abort();
  return { ok: true };
}

/**
 * 客户端已完成的精校文件列表（按创建时间倒序）
 * @param {string} clientId 客户端固定 ID
 */
export function listFiles(clientId) {
  sweep();
  const base = path.join(proofreadConfig.dir, clientId);
  if (!isDir(base)) return [];
  const files = [];
  for (const jobId of fs.readdirSync(base)) {
    const dir = path.join(base, jobId);
    const meta = readMeta(path.join(dir, "meta.json"));
    if (!meta || meta.status !== "done") continue;
    const output = path.join(dir, "output.txt");
    if (!fs.existsSync(output)) continue;
    files.push({
      jobId: meta.id,
      filename: meta.filename,
      size: fs.statSync(output).size,
      createdAt: meta.createdAt,
      expiresAt: meta.createdAt + proofreadConfig.keepDays * 86400000,
    });
  }
  return files.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * 读取精校结果文本（下载用）
 * @returns {{ text: string, filename: string } | null}
 */
export function readOutput(clientId, jobId) {
  if (!isSafeId(clientId) || !isSafeId(jobId)) return null;
  const dir = path.join(proofreadConfig.dir, clientId, jobId);
  const output = path.join(dir, "output.txt");
  if (!fs.existsSync(output)) return null;
  const meta = readMeta(path.join(dir, "meta.json"));
  return { text: fs.readFileSync(output, "utf8"), filename: meta?.filename || "novel.txt" };
}

/** 懒清理：删除超过 keepDays 的任务目录（无定时器，接口入口顺带调用） */
export function sweep() {
  const root = proofreadConfig.dir;
  if (!isDir(root)) return;
  const expireMs = proofreadConfig.keepDays * 86400000;
  const now = Date.now();
  for (const clientId of fs.readdirSync(root)) {
    const clientDir = path.join(root, clientId);
    if (!isDir(clientDir)) continue;
    for (const jobId of fs.readdirSync(clientDir)) {
      const dir = path.join(clientDir, jobId);
      try {
        const meta = readMeta(path.join(dir, "meta.json"));
        const createdAt = meta?.createdAt ?? fs.statSync(dir).mtimeMs;
        if (now - createdAt > expireMs) fs.rmSync(dir, { recursive: true, force: true });
      } catch {
        /* 目录已不存在或正在写，跳过 */
      }
    }
  }
}

/** 启动时清理上次进程残留的未完成任务目录（不做断点续跑） */
export function cleanupOrphans() {
  const root = proofreadConfig.dir;
  if (!isDir(root)) return;
  for (const clientId of fs.readdirSync(root)) {
    const clientDir = path.join(root, clientId);
    if (!isDir(clientDir)) continue;
    for (const jobId of fs.readdirSync(clientDir)) {
      const dir = path.join(clientDir, jobId);
      const meta = readMeta(path.join(dir, "meta.json"));
      if (meta?.status === "running") fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}

// 模块加载（服务启动）时执行一次残留清理
cleanupOrphans();
