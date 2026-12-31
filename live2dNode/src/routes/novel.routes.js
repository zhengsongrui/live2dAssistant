import express from "express";
import {
  handleNovelTts,
  handleNovelAnalyze,
  handleNovelSegmentsTts,
} from "../controllers/novel.controller.js";
import {
  handleProofreadStart,
  handleProofreadStatus,
  handleProofreadStop,
  handleProofreadFiles,
  handleProofreadFile,
} from "../controllers/proofread.controller.js";

const router = express.Router();

// 完整链路接口（保留）：小说文本 -> LLM 角色识别 + 8 维情感向量识别 + 分段情感 TTS + FFmpeg 合并，返回最终音频
router.post("/novelToTts", handleNovelTts);

// 情感分析接口：小说文本 -> LLM 角色识别 + 8 维情感向量识别，返回 JSON segments（每段含 emoVector）
router.post("/novel/analyze", handleNovelAnalyze);

// 情感分析结果转语音接口：JSON segments（含 emoVector）-> 分段情感 TTS + FFmpeg 合并，返回最终音频
router.post("/novel/analyzeToTts", handleNovelSegmentsTts);

// ================= 整本小说精校（JS 规则 1~6 + AI 行内纠错，单任务槽） =================
// 注意：精校的逻辑代码（config / service / controller）与小说 TTS 完全隔离，仅路由注册放在本文件
// 启动精校：请求头带 X-AI-Base-URL / X-AI-Key / X-AI-Model，body 为整本 TXT（text/plain, UTF-8）；忙时 409
router.post("/novel/proofread", handleProofreadStart);
// 进度查询（全局单任务，无需 jobId）
router.get("/novel/proofread/status", handleProofreadStatus);
// 中止当前任务（停掉在途 AI 请求，不再消耗 token）
router.post("/novel/proofread/stop", handleProofreadStop);
// 我（clientId）已完成的精校文件列表（结果留存 7 天）
router.get("/novel/proofread/files", handleProofreadFiles);
// 下载精校结果 TXT
router.get("/novel/proofread/file/:jobId", handleProofreadFile);

export default router;
