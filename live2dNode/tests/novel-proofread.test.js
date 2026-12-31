// 小说精校（JS 规则 1~6 + AI 行内纠错）测试
// 自包含：本地假 OpenAI 服务 + 临时目录，不需要外部依赖 / 不需要联网
//
// 运行方式：node tests/novel-proofread.test.js
import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

// ================= 假 OpenAI 服务（mock LM Studio） =================
let mockMode = "fix"; // fix | bad-count | empty | shrink
let mockDelayMs = 0;

/** 从 prompt 里取出最后一个 {"lines":[...]} 作为输入 */
function extractLines(userContent) {
  const matches = [...String(userContent).matchAll(/\{"lines":\[.*?\]\}/gs)];
  const last = matches[matches.length - 1];
  return JSON.parse(last[0]).lines;
}

function mockTransform(lines) {
  // 行数不一致：单行输入返回空数组（保证一定与输入行数不同）
  if (mockMode === "bad-count") return lines.length > 1 ? lines.slice(0, lines.length - 1) : [];
  if (mockMode === "empty") return lines.map(() => "");
  if (mockMode === "shrink") return lines.map((l) => (l.length > 20 ? "。" : l));
  // fix：把「他轻轻的」改成「他轻轻地」
  return lines.map((l) => l.replace(/他轻轻的/g, "他轻轻地"));
}

const llmServer = http.createServer((req, res) => {
  let raw = "";
  req.on("data", (c) => (raw += c));
  req.on("end", () => {
    let body = {};
    try {
      body = JSON.parse(raw || "{}");
    } catch {
      /* ignore */
    }
    const user = (body.messages || []).find((m) => m.role === "user")?.content || "";
    let out = [];
    try {
      out = mockTransform(extractLines(user));
    } catch (err) {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: `mock 解析输入失败: ${err.message}` } }));
      return;
    }
    const reply = () => {
      try {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            id: "mock",
            object: "chat.completion",
            created: 0,
            model: "mock",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: JSON.stringify({ lines: out }) },
                finish_reason: "stop",
              },
            ],
          })
        );
      } catch {
        /* 客户端已中止 */
      }
    };
    if (mockDelayMs > 0) setTimeout(reply, mockDelayMs);
    else reply();
  });
});

const delay = (ms) => new Promise((r) => setTimeout(r, ms));

/** 逐条执行测试用例，收集通过/失败结果 */
async function runCase(name, fn) {
  try {
    await fn();
    console.log(`  ✔ ${name}`);
    return true;
  } catch (err) {
    console.error(`  ✘ ${name}`);
    console.error(`      ${err.stack || err.message}`);
    return false;
  }
}

async function main() {
  await new Promise((r) => llmServer.listen(0, "127.0.0.1", r));
  const llmPort = llmServer.address().port;

  // 环境变量必须在动态导入服务前设置（config 在模块加载时读取）
  const tmpDir = path.resolve("tmp", `proofread-test-${Date.now()}`);
  process.env.PROOFREAD_DIR = tmpDir;
  process.env.PROOFREAD_CHUNK_CHARS = "30"; // 仅本开关是环境变量，其余（留存/重试/超时/字数上限）都是代码常量
  // 仅为让 app.js 内其他模块（chat / 小说 TTS）导入时能建 OpenAI 客户端；精校链路完全不读这些变量
  process.env.OPENAI_API_KEY = "unrelated-module-key";
  process.env.OPENAI_BASE_URL = "http://127.0.0.1:1/v1";
  process.env.OPENAI_MODEL = "unrelated-module-model";

  // 精校的 AI 参数由客户端请求头传入（与线上一致）
  const AI_HEADERS = {
    "X-AI-Base-URL": `http://127.0.0.1:${llmPort}/v1`,
    "X-AI-Key": "test-key",
    "X-AI-Model": "mock-model",
  };
  const AI = {
    baseURL: AI_HEADERS["X-AI-Base-URL"],
    apiKey: AI_HEADERS["X-AI-Key"],
    model: AI_HEADERS["X-AI-Model"],
  };

  const { polishText } = await import("../src/services/proofread/jsPolish.js");
  const svc = await import("../src/services/proofread/proofreadService.js");
  const app = (await import("../src/app.js")).default;

  const server = app.listen(0);
  await new Promise((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${server.address().port}`;

  const results = [];
  // headers 传 {} 可模拟“客户端没带 AI 参数”的情况
  const postText = (url, text, headers = AI_HEADERS) =>
    fetch(`${base}${url}`, {
      method: "POST",
      headers: { "Content-Type": "text/plain; charset=utf-8", ...headers },
      body: text,
    });
  const getJson = async (url) => (await fetch(`${base}${url}`)).json();
  async function waitStatus(pred, timeoutMs = 20000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      const s = await getJson("/novel/proofread/status");
      if (pred(s)) return s;
      await delay(40);
    }
    throw new Error("等待任务状态超时");
  }

  console.log("\n[测试] 纯 JS 精校（js精校规则说明.md 规则 1~6）\n");

  // 用例 1：规则 1 基础清理（BOM / 全角空格 / 制表符 / 多空格 / CRLF / 连续空行 / 首尾空行）
  results.push(
    await runCase("规则1：基础清理", async () => {
      const input = "\uFEFF　　第一章\t开始  \r\n\r\n\r\n他轻轻  说道。  \r\n\r\n";
      assert.equal(polishText(input).text, "第一章 开始\n\n他轻轻 说道。");
    })
  );

  // 用例 2：规则 2.3 中文语境半角标点 -> 全角
  results.push(
    await runCase("规则2：中文语境半角标点转全角", async () => {
      assert.equal(polishText("你好,世界!").text, "你好，世界！");
      assert.equal(polishText("他说:好").text, "他说：好");
    })
  );

  // 用例 3：小数点保护
  results.push(
    await runCase("规则2：1.5 倍 不被改写", async () => {
      assert.equal(polishText("1.5 倍").text, "1.5 倍");
      assert.equal(polishText("3:2").text, "3:2");
      assert.equal(polishText("Hello, world").text, "Hello, world");
    })
  );

  // 用例 4：省略号统一（中文语境）
  results.push(
    await runCase("规则2：中文语境省略号统一", async () => {
      assert.equal(polishText("等等...然后").text, "等等……然后");
      assert.equal(polishText("你好。。。").text, "你好……");
    })
  );

  // 用例 5：英文省略号保护
  results.push(
    await runCase("规则2：wait... 不被改写", async () => {
      assert.equal(polishText("wait...").text, "wait...");
    })
  );

  // 用例 6：规则 3 行内标题拆分
  results.push(
    await runCase("规则3：行内标题拆成独立行", async () => {
      assert.equal(polishText("他推开门。第二章 新的开始").text, "他推开门。\n第二章 新的开始");
      assert.equal(polishText("他推开门。第二章").text, "他推开门。\n第二章");
      assert.equal(polishText("他说：第二章是重点。").text, "他说：第二章是重点。");
    })
  );

  // 用例 7：规则 3 行首标题但整行超 40 字
  results.push(
    await runCase("规则3：行首标题超 40 字拆出正文", async () => {
      const input = "第二章 新的开始 他推开门走进了房间，看到满屋子的灰尘和蛛网，还有那张已经褪色的旧桌子。";
      const lines = polishText(input).lines;
      assert.equal(lines[0], "第二章 新的开始");
      assert.ok(lines[1].startsWith("他推开门走进了房间"), "第二行应为正文");
      assert.equal(lines.length, 2);
    })
  );

  // 用例 8：规则 4 句中换行合并
  results.push(
    await runCase("规则4：句中换行合并", async () => {
      const r = polishText("他轻轻\n的拿开被子。");
      assert.equal(r.text, "他轻轻的拿开被子。");
      assert.equal(r.stats.joinedLines, 1);
    })
  );

  // 用例 9：规则 4 空行不跨段合并
  results.push(
    await runCase("规则4：空行分隔不合并", async () => {
      assert.equal(polishText("他推开门。\n\n屋里很安静。").text, "他推开门。\n\n屋里很安静。");
    })
  );

  // 用例 10：规则 5 超长无标点行硬切
  results.push(
    await runCase("规则5：250 字无标点硬切成 200 + 50", async () => {
      const r = polishText("啊".repeat(250));
      assert.equal(r.lines.length, 2);
      assert.equal(r.lines[0].length, 200);
      assert.equal(r.lines[1].length, 50);
      assert.equal(r.stats.splitParagraphs, 1);
    })
  );

  // 用例 11：规则 5 分句 + 对话句独立成段 + 旁白归并
  results.push(
    await runCase("规则5：对话句独立成段，旁白句归并", async () => {
      const narr =
        "他推开门走进房间，看到满屋子的灰尘和蛛网，还有那张已经褪色的旧桌子，于是他轻轻叹了口气，把窗户推开，让阳光照进来，屋里顿时亮了许多，灰尘在光柱里飞舞着，像一群细小的金色蝴蝶。";
      const input = narr.repeat(3) + "“你终于来了。”她说。";
      const lines = polishText(input).lines;
      assert.ok(lines.length >= 3, `应拆成多段，实际 ${lines.length}`);
      assert.ok(lines.some((l) => l.startsWith("“你终于来了。”")), "对话句应独立成段");
      for (const l of lines) assert.ok(l.length <= 200, "每段不得超过 200 字");
    })
  );

  // 用例 12：规则 6 无标题自动分章（7 段各 1000 字 -> 3 章）
  results.push(
    await runCase("规则6：无标题自动分章 3 章", async () => {
      const input = Array.from({ length: 7 }, () => "啊".repeat(1000)).join("\n");
      const r = polishText(input);
      const headings = r.lines.filter((l) => /^第\d+章$/.test(l));
      assert.deepEqual(headings, ["第1章", "第2章", "第3章"]);
      assert.equal(r.stats.insertedChapters, 3);
      assert.equal(r.stats.chapterCount, 3);
    })
  );

  // 用例 13：已有标题不改章节结构
  results.push(
    await runCase("规则6：已有标题时不自动分章", async () => {
      const r = polishText("第一章 开始\n他推开门。");
      assert.equal(r.text, "第一章 开始\n他推开门。");
      assert.equal(r.stats.insertedChapters, 0);
      assert.equal(r.stats.chapterCount, 1);
    })
  );

  // 用例 14：幂等
  results.push(
    await runCase("幂等：输出再跑一遍结果不变", async () => {
      const samples = [
        "\uFEFF　　第一章\t开始  \r\n\r\n\r\n他轻轻  说道。  \r\n\r\n",
        "你好,世界!",
        "他推开门。第二章 新的开始",
        "啊".repeat(250),
        Array.from({ length: 7 }, () => "啊".repeat(1000)).join("\n"),
      ];
      for (const s of samples) {
        const once = polishText(s).text;
        const twice = polishText(once).text;
        assert.equal(twice, once, "二次精校结果应一致");
      }
    })
  );

  // 用例 15：空输入
  results.push(
    await runCase("空输入：返回空文本且统计为 0（chapterCount=1）", async () => {
      const r = polishText("");
      assert.equal(r.text, "");
      assert.deepEqual(r.lines, []);
      assert.equal(r.stats.totalChars, 0);
      assert.equal(r.stats.normalizedWidths, 0);
      assert.equal(r.stats.chapterCount, 1);
    })
  );

  console.log("\n[测试] AI 行内精校（单块校验/回退）\n");

  // 用例 16：AI 正常返回（等长替换，直接返回行数组）
  results.push(
    await runCase("AI 正常：等长替换", async () => {
      mockMode = "fix";
      mockDelayMs = 0;
      const input = ["第一章 开始", "他轻轻的推开门。"];
      const r = await svc.proofreadLines(input, AI);
      assert.deepEqual(r, ["第一章 开始", "他轻轻地推开门。"]);
    })
  );

  // 用例 17：行数不一致 -> 抛错（由上层重试/回退）
  results.push(
    await runCase("AI 返回行数不一致 -> 抛错", async () => {
      mockMode = "bad-count";
      await assert.rejects(() => svc.proofreadLines(["甲。", "乙。", "丙。"], AI), /行数不一致/);
      mockMode = "fix";
    })
  );

  // 用例 18：空串回退（输入非空而 AI 返回空 -> 回退原行）
  results.push(
    await runCase("AI 返回空串 -> 该行回退原行", async () => {
      mockMode = "empty";
      const r = await svc.proofreadLines(["他轻轻的推开门。", ""], AI);
      assert.deepEqual(r, ["他轻轻的推开门。", ""]);
      mockMode = "fix";
    })
  );

  // 用例 19：不做长度幅度校验（乱码长行被大幅缩短应采纳）
  results.push(
    await runCase("无幅度校验：乱码长行被 AI 大幅缩短应采纳", async () => {
      mockMode = "shrink";
      const line = "这这一一段段乱乱码码文文字字数很很短短而且且没没有有意意义义啊".repeat(2);
      const r = await svc.proofreadLines([line], AI);
      assert.equal(r[0], "。");
      mockMode = "fix";
    })
  );

  console.log("\n[测试] 任务契约（上传 / 进度 / 忙碌 409 / 中止）\n");

  const NOVEL = [
    "第一章 开始",
    "他轻轻的推开门,屋里很安静。",
    "“谁?”他问。",
    "他轻轻的笑了笑,没有说话。",
  ].join("\n");
  const EXPECTED = [
    "第一章 开始",
    "他轻轻地推开门，屋里很安静。",
    "“谁？”他问。",
    "他轻轻地笑了笑，没有说话。",
  ].join("\n");

  // 用例 20：无任务时 status 为 idle
  results.push(
    await runCase("初始状态为 idle", async () => {
      const s = await getJson("/novel/proofread/status");
      assert.equal(s.status, "idle");
    })
  );

  // 用例 21：上传启动 -> 202 + jobId/totalChunks -> 完成 -> 下载内容正确
  results.push(
    await runCase("上传启动 -> 轮询到 done -> 下载内容正确", async () => {
      mockMode = "fix";
      mockDelayMs = 200;
      const res = await postText("/novel/proofread?clientId=clientA&filename=%E6%96%97%E7%A0%B4.txt", NOVEL);
      assert.equal(res.status, 202, `期望 202，实际 ${res.status}`);
      const { jobId, totalChunks } = await res.json();
      assert.ok(jobId, "应返回 jobId");
      assert.ok(totalChunks >= 2, `chunkChars=30 应切成多块，实际 ${totalChunks}`);

      const done = await waitStatus((s) => s.status === "done");
      assert.equal(done.doneChunks, totalChunks, "所有块应已完成");
      assert.equal(done.percent, 100);
      assert.equal(done.failedChunks, 0);
      assert.ok(done.stats && typeof done.stats.totalChars === "number", "done 应带 stats");

      const fileRes = await fetch(`${base}/novel/proofread/file/${jobId}?clientId=clientA`);
      assert.equal(fileRes.status, 200);
      assert.match(fileRes.headers.get("content-type") || "", /text\/plain/);
      const text = await fileRes.text();
      assert.equal(text, EXPECTED);
    })
  );

  // 用例 22：忙碌时第二次上传 -> 409 且带当前进度
  results.push(
    await runCase("已有任务在跑时上传 -> 409 且返回当前进度", async () => {
      mockDelayMs = 800;
      const first = await postText("/novel/proofread?clientId=clientA&filename=a.txt", NOVEL);
      assert.equal(first.status, 202);
      const second = await postText("/novel/proofread?clientId=clientB&filename=b.txt", NOVEL);
      assert.equal(second.status, 409, `期望 409，实际 ${second.status}`);
      const body = await second.json();
      assert.equal(body.error, "已有精校任务进行中");
      assert.ok(body.job && body.job.jobId, "409 应带上当前任务进度");
      assert.ok(typeof body.job.doneChunks === "number");
      await waitStatus((s) => s.status === "done");
      mockDelayMs = 0;
    })
  );

  // 用例 23：中止任务 -> cancelled 且目录被删、不产生可下载文件
  results.push(
    await runCase("中止任务 -> cancelled 且不留半成品", async () => {
      mockDelayMs = 800;
      const res = await postText("/novel/proofread?clientId=clientC&filename=c.txt", NOVEL);
      const { jobId } = await res.json();
      const stopRes = await fetch(`${base}/novel/proofread/stop`, { method: "POST" });
      assert.equal(stopRes.status, 200);
      assert.equal((await stopRes.json()).status, "cancelled");

      const s = await waitStatus((x) => x.status === "cancelled");
      assert.equal(s.jobId, jobId);
      await delay(100);
      const fileRes = await fetch(`${base}/novel/proofread/file/${jobId}?clientId=clientC`);
      assert.equal(fileRes.status, 404, "中止后不应存在结果文件");
      assert.equal(fs.existsSync(path.join(tmpDir, "clientC", jobId)), false, "中止后应删除任务目录");
      // 没有任务时再中止 -> 409
      const stop2 = await fetch(`${base}/novel/proofread/stop`, { method: "POST" });
      assert.equal(stop2.status, 409);
      mockDelayMs = 0;
    })
  );

  // 用例 24：AI 一直失败 -> 重试后整块回退原文，任务仍 done 且 failedChunks 计数正确
  results.push(
    await runCase("AI 失败 -> 重试后回退原文，任务仍 done", async () => {
      mockMode = "bad-count";
      mockDelayMs = 0;
      const res = await postText("/novel/proofread?clientId=clientD&filename=d.txt", NOVEL);
      const { jobId, totalChunks } = await res.json();
      const done = await waitStatus((s) => s.status === "done");
      assert.equal(done.failedChunks, totalChunks, "全部块应记入 failedChunks");
      const text = await (await fetch(`${base}/novel/proofread/file/${jobId}?clientId=clientD`)).text();
      // 回退原文 = JS 精校后的结果（只有标点被 JS 改过，错别字没被 AI 修）
      assert.equal(
        text,
        ["第一章 开始", "他轻轻的推开门，屋里很安静。", "“谁？”他问。", "他轻轻的笑了笑，没有说话。"].join("\n")
      );
      mockMode = "fix";
    })
  );

  console.log("\n[测试] 存储契约（列表 / 路径安全 / 懒清理 / 参数校验）\n");

  // 用例 25：文件列表（只列 done、倒序、含过期时间）
  results.push(
    await runCase("文件列表只列 done 且按时间倒序", async () => {
      const data = await getJson("/novel/proofread/files?clientId=clientA");
      assert.ok(Array.isArray(data.files) && data.files.length >= 1);
      for (const f of data.files) {
        assert.ok(f.jobId && f.filename, "列表项应含 jobId 与 filename");
        assert.ok(f.expiresAt > f.createdAt, "expiresAt 应晚于 createdAt");
      }
      for (let i = 1; i < data.files.length; i++) {
        assert.ok(data.files[i - 1].createdAt >= data.files[i].createdAt, "应按创建时间倒序");
      }
      // 中止的任务（clientC）不应出现
      const c = await getJson("/novel/proofread/files?clientId=clientC");
      assert.deepEqual(c.files, []);
    })
  );

  // 用例 26：路径穿越与非法 ID 拒绝
  results.push(
    await runCase("非法 clientId / jobId 被拒绝", async () => {
      const r1 = await fetch(`${base}/novel/proofread/files?clientId=..%2F..%2Fetc`);
      assert.equal(r1.status, 400);
      // 注意：URL 里裸的 .. 或 %2E%2E 会被 fetch/URL 规范化掉，这里用非法字符校验白名单
      const r2 = await fetch(`${base}/novel/proofread/file/job.bad?clientId=clientA`);
      assert.equal(r2.status, 400, "含非法字符的 jobId 应被拒绝");
      const r2b = await fetch(`${base}/novel/proofread/file/notexist001?clientId=clientA`);
      assert.equal(r2b.status, 404, "不存在的 jobId 应返回 404");
      const r3 = await postText("/novel/proofread?filename=x.txt", NOVEL);
      assert.equal(r3.status, 400);
      const r4 = await postText("/novel/proofread?clientId=clientA", "   ");
      assert.equal(r4.status, 400);
      // 字数不再校验：上限只由 express.text 的 bodyLimit（20mb ≈ 700 万汉字）决定
    })
  );

  // 用例 27：懒清理删除过期目录，保留未过期目录
  results.push(
    await runCase("sweep() 删除超过 keepDays 的目录", async () => {
      const oldDir = path.join(tmpDir, "clientE", "old-job");
      fs.mkdirSync(oldDir, { recursive: true });
      fs.writeFileSync(
        path.join(oldDir, "meta.json"),
        JSON.stringify({ id: "old-job", clientId: "clientE", filename: "old.txt", status: "done", createdAt: Date.now() - 8 * 86400000 })
      );
      fs.writeFileSync(path.join(oldDir, "output.txt"), "旧结果");
      svc.sweep();
      assert.equal(fs.existsSync(oldDir), false, "过期目录应被删除");
      assert.equal(fs.existsSync(path.join(tmpDir, "clientA")), true, "未过期目录应保留");
    })
  );

  // 用例 28：AI 参数走请求头（缺参 / 非 http(s) 地址 -> 400，KEY 不落盘）
  results.push(
    await runCase("AI 参数请求头：缺参/非法地址 400，KEY 不落盘", async () => {
      const noModel = await postText("/novel/proofread?clientId=clientA", NOVEL, {
        "X-AI-Base-URL": AI_HEADERS["X-AI-Base-URL"],
      });
      assert.equal(noModel.status, 400, "缺 X-AI-Model 应 400");
      const noUrl = await postText("/novel/proofread?clientId=clientA", NOVEL, { "X-AI-Model": "m" });
      assert.equal(noUrl.status, 400, "缺 X-AI-Base-URL 应 400");
      const badUrl = await postText("/novel/proofread?clientId=clientA", NOVEL, {
        ...AI_HEADERS,
        "X-AI-Base-URL": "ftp://127.0.0.1/v1",
      });
      assert.equal(badUrl.status, 400, "非 http(s) 的地址应 400");
      // KEY 只存内存：meta.json 不得出现
      for (const d of fs.readdirSync(path.join(tmpDir, "clientA"))) {
        const metaFile = path.join(tmpDir, "clientA", d, "meta.json");
        if (!fs.existsSync(metaFile)) continue;
        const raw = fs.readFileSync(metaFile, "utf8");
        assert.ok(!raw.includes("test-key"), "meta.json 不应包含 KEY");
        assert.equal(JSON.parse(raw).ai, undefined, "meta.json 不应有 ai 字段");
      }
    })
  );

  // 汇总
  const passed = results.filter(Boolean).length;
  console.log(`\n[结果] ${passed}/${results.length} 通过\n`);

  // 收尾
  server.close();
  llmServer.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
  process.exitCode = passed === results.length ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
