// 纯 JS 精校（确定性，零依赖）：严格对应 js精校规则说明.md 的规则 1~6 与规则 7 统计
// 不变量：只改空白、标点宽度、换行与章节标题行，不改任何文字；对输出再跑一遍结果不变（幂等）
// 固定顺序（不可调换）：1 基础清理 → 2 全半角统一 → 3 标题修复 → 4 句中换行合并 → 5 段落修复 → 6 自动分章

// ================= 常量与阈值 =================
const MAX_HEADING_LENGTH = 40; // 标题行最大长度
const MAX_PARAGRAPH_LENGTH = 200; // 单段最大长度
const PARAGRAPH_TARGET_LENGTH = 120; // 旁白句归并目标长度
const CHAPTER_CHUNK_CHARS = 3000; // 无标题自动分章阈值

// 中文汉字（含扩展 A 区）
const CJK = /[\u3400-\u4DBF\u4E00-\u9FFF]/;
// 中文标点
const CN_PUNCT = /[，。！？：；、“”‘’（）《》〈〉【】「」『』…—]/;
// ASCII 单词字符
const ASCII_WORD = /[A-Za-z0-9_]/;

// 章节标题模式（行首匹配，忽略大小写）
const HEADING_RE =
  /^(?:第[0-9一二三四五六七八九十百千万零〇两]+[章节回卷部篇集]|序章|楔子|前言|引子|后记|尾声|番外|大结局|Chapter\s+\d+)/i;

// 行内标题的前置字符（标题前必须是这些字符之一，即必须是完整句子结尾）
const BEFORE_INLINE = new Set([
  "。", "！", "？", "…", "”", "’", "」", "』", '"', "'", "）", ")", "】",
]);

// 规则 2 行级快速跳过：命中任一字符才处理该行
const WIDTH_FAST = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A,.!?:;。]/;
// 全角字母与全角数字
const FULL_WIDTH_ALNUM = /[\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A]/g;
// 半角标点 -> 全角映射
const PUNCT_MAP = { ",": "，", ".": "。", "!": "！", "?": "？", ":": "：", ";": "；" };

// 分句终止符与终止符后的收尾符号
const SENTENCE_ENDS = new Set(["。", "！", "？", "!", "?", "…", "；", ";"]);
const TRAILING_CLOSERS = new Set([
  "”", "’", '"', "'", "」", "』", "）", ")", "】", "》", "〉", "］", "]",
]);
// 成对引号（开 -> 闭）
const OPEN_QUOTES = { "“": "”", "‘": "’", "「": "」", "『": "』" };
// 硬切软切点
const SOFT_BREAK = /[\s，、；：,;:]/;

/** 中文语境：汉字或中文标点（空串视为非中文语境） */
function isChineseCtx(ch) {
  return !!ch && (CJK.test(ch) || CN_PUNCT.test(ch));
}

/** 是否可识别标题行（各规则统一口径） */
function isHeadingLine(line) {
  const t = line.trim();
  return t !== "" && t.length <= MAX_HEADING_LENGTH && HEADING_RE.test(t);
}

/** 是否对话句（首字符为开引号） */
function isDialogue(sentence) {
  return /^[“‘「『]/.test(sentence);
}

// ================= 规则 1：基础清理 =================
/** 整篇文本 -> 行数组（删零宽/控制字符、全角空格、压缩空白与空行） */
function basicClean(text) {
  const s = text
    .replace(/[\u200B-\u200D\uFEFF]/g, "") // 零宽字符（含 BOM）
    .replace(/\t/g, " ") // 制表符 -> 半角空格
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "") // 不可见控制字符（保留 \n）
    .replace(/\r\n/g, "\n") // 换行归一
    .replace(/\r/g, "\n");

  const raw = s.split("\n").map((line) =>
    line
      .replace(/\u3000/g, " ") // 全角空格 -> 半角空格
      .replace(/ {2,}/g, " ") // 连续空格折叠
      .trim()
  );

  // 空行处理：丢弃首部空行、连续空行只留 1 个
  const lines = [];
  for (const line of raw) {
    if (line === "") {
      if (lines.length === 0 || lines[lines.length - 1] === "") continue;
      lines.push("");
    } else {
      lines.push(line);
    }
  }
  // 丢弃尾部空行
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

// ================= 规则 2：安全全半角统一 =================
/** 按行处理：全角字母数字 -> 半角；省略号统一；中文语境半角标点 -> 全角 */
function normalizeWidthLines(lines) {
  let count = 0;
  const out = lines.map((line) => {
    if (!WIDTH_FAST.test(line)) return line; // 行级快速跳过
    let s = line;

    // 5.1 全角字母与数字 -> 半角
    s = s.replace(FULL_WIDTH_ALNUM, (ch) => {
      count++;
      return String.fromCharCode(ch.charCodeAt(0) - 0xfee0);
    });

    // 5.2 省略号统一（左右任一侧为中文语境才替换，保护英文里的 ...）
    s = s.replace(/\.{3,}|。{2,}/g, (m, offset, full) => {
      const left = offset > 0 ? full[offset - 1] : "";
      const right = offset + m.length < full.length ? full[offset + m.length] : "";
      if (isChineseCtx(left) || isChineseCtx(right)) {
        count++;
        return "……";
      }
      return m;
    });

    // 5.3 中文语境半角标点 -> 全角（连续半角标点串共享同一个「串前字符」）
    let res = "";
    let i = 0;
    while (i < s.length) {
      if (!PUNCT_MAP[s[i]]) {
        res += s[i];
        i++;
        continue;
      }
      let j = i;
      while (j < s.length && PUNCT_MAP[s[j]]) j++;
      const prev = i > 0 ? s[i - 1] : ""; // 串前字符
      for (let k = i; k < j; k++) {
        const ch = s[k];
        const next = k + 1 < s.length ? s[k + 1] : "";
        const nonWord = !ASCII_WORD.test(prev) && !(next && ASCII_WORD.test(next));
        const nonDot = prev !== "." && next !== ".";
        if (nonWord && nonDot && isChineseCtx(prev)) {
          count++;
          res += PUNCT_MAP[ch];
        } else {
          res += ch;
        }
      }
      i = j;
    }
    return res;
  });
  return { lines: out, count };
}

// ================= 规则 3：章节标题修复 =================
/**
 * 拆分「标题前缀 + 其后内容」：成功（标题 + 空白 + 正文）时 split=true
 * 否则 heading=base、body=trimmed（避免把正文误挪进标题导致文字位置变化）
 */
function splitHeadingFromPiece(piece, prefixLen) {
  const base = piece.slice(0, prefixLen);
  const after = piece.slice(prefixLen);
  const trimmed = after.trimStart();
  if (!trimmed) return { heading: base, body: "", split: false };

  const sp = trimmed.indexOf(" ");
  if (sp > 0) {
    const titleToken = trimmed.slice(0, sp);
    const heading = base + (after.startsWith(" ") ? " " : "") + titleToken;
    const body = trimmed.slice(sp).trim();
    if (heading.length <= MAX_HEADING_LENGTH && body) return { heading, body, split: true };
  }
  return { heading: base, body: trimmed, split: false };
}

/** 行内标题：返回 { start, heading, body } 或 null */
function findInlineHeading(line) {
  // 行内匹配需去掉行首锚点 ^
  const re = new RegExp(HEADING_RE.source.replace(/^\^/, ""), "gi");
  let m;
  while ((m = re.exec(line))) {
    const start = m.index;
    if (start === 0) continue; // 行首标题由优先级 2 处理
    if (!BEFORE_INLINE.has(line[start - 1])) continue; // 必须是完整句子结尾
    const prefixLen = m[0].length;
    const afterTitle = line.slice(start + prefixLen, start + prefixLen + 1);
    if (afterTitle && !/\s/.test(afterTitle)) continue; // 排除「第二章的内容」这类叙述

    const tail = line.slice(start);
    const piece = splitHeadingFromPiece(tail, prefixLen);
    if (piece.split) return { start, heading: piece.heading, body: piece.body };
    if (tail.length <= MAX_HEADING_LENGTH && !/[。！？，、；]/.test(tail.slice(-1))) {
      return { start, heading: tail.trim(), body: "" };
    }
  }
  return null;
}

/** 逐行 + 待处理栈：拆出的正文压回栈顶再走一遍同一规则 */
function repairHeadingLines(lines) {
  const out = [];
  let repairedHeadings = 0;
  const queue = [];
  let budget = 0;
  const enqueue = (line, front) => {
    budget += line.length * 3 + 100; // 每喂入一行补充预算（防异常输入死循环）
    if (front) queue.unshift(line);
    else queue.push(line);
  };
  for (const l of lines) enqueue(l, false);

  while (queue.length) {
    if (budget <= 0) {
      out.push(...queue); // 预算耗尽：剩余行按原顺序原样输出
      break;
    }
    budget -= 1;
    const raw = queue.shift();
    const line = raw.trim();
    if (line === "") {
      out.push("");
      continue;
    }
    // 优先级 1：已是标题行 -> 原样保留
    if (isHeadingLine(line)) {
      out.push(line);
      continue;
    }
    // 优先级 2：行首标题但整行超过 40 字 -> 拆成「标题行 + 正文」
    const head = HEADING_RE.exec(line);
    if (head && line.length > MAX_HEADING_LENGTH) {
      const { heading, body } = splitHeadingFromPiece(line, head[0].length);
      out.push(heading);
      if (body) enqueue(body, true);
      repairedHeadings += 1;
      continue;
    }
    // 优先级 3：行内标题 -> 在标题前插入换行
    const inline = findInlineHeading(line);
    if (inline) {
      const before = line.slice(0, inline.start).trim();
      if (before) out.push(before);
      out.push(inline.heading);
      if (inline.body) enqueue(inline.body, true);
      repairedHeadings += 1;
      continue;
    }
    // 优先级 4：普通正文行 -> 原样输出
    out.push(line);
  }
  return { lines: out, repairedHeadings };
}

// ================= 规则 4：句中换行合并 =================
/** 双端均为汉字且非标题行才合并（空行自然成为段落分隔） */
function joinSentenceLines(lines) {
  const out = [];
  let joinedLines = 0;
  let prevIsHeading = false;
  for (const line of lines) {
    const curIsHeading = isHeadingLine(line);
    if (out.length) {
      const last = out[out.length - 1];
      const canJoin =
        !curIsHeading &&
        !prevIsHeading &&
        line !== "" &&
        last !== "" &&
        CJK.test(last.slice(-1)) &&
        CJK.test(line.slice(0, 1));
      if (canJoin) {
        out[out.length - 1] = last + line; // 去掉中间换行
        joinedLines += 1;
        prevIsHeading = false; // 合并结果一定不是标题行
        continue;
      }
    }
    out.push(line);
    prevIsHeading = curIsHeading;
  }
  return { lines: out, joinedLines };
}

// ================= 规则 5：段落修复 =================
/** 分句：单遍扫描 + 引号栈；引号内任何标点都不分句 */
function splitSentences(line) {
  const res = [];
  const stack = [];
  let start = 0;
  let i = 0;
  const pushTo = (end) => {
    const s = line.slice(start, end);
    if (s.trim()) res.push(s);
    start = end;
  };

  while (i < line.length) {
    const ch = line[i];

    // 开引号入栈
    if (OPEN_QUOTES[ch]) {
      stack.push(OPEN_QUOTES[ch]);
      i++;
      continue;
    }
    // 引号闭合到最外层
    if (stack.length && ch === stack[stack.length - 1]) {
      stack.pop();
      i++;
      if (stack.length === 0) {
        // 向前跳过收尾符号，判断引号内容是否以终止符收尾
        let k = i - 2;
        while (k >= start && TRAILING_CLOSERS.has(line[k])) k--;
        if (k >= start && SENTENCE_ENDS.has(line[k])) {
          let e = i;
          while (e < line.length && TRAILING_CLOSERS.has(line[e])) e++;
          pushTo(e);
          i = e;
        }
      }
      continue;
    }
    // 引号内任何标点都不分句
    if (stack.length) {
      i++;
      continue;
    }
    // 引号外遇到终止符：连写终止符一次吞掉，随后的收尾符号归属本句
    if (SENTENCE_ENDS.has(ch)) {
      let e = i + 1;
      while (e < line.length && SENTENCE_ENDS.has(line[e])) e++;
      while (e < line.length && TRAILING_CLOSERS.has(line[e])) e++;
      pushTo(e);
      i = e;
      continue;
    }
    i++;
  }
  // 段末没有终止符的剩余文本作为最后一句保留
  if (start < line.length && line.slice(start).trim()) res.push(line.slice(start));
  return res;
}

/** 硬切：按最大长度切块，窗口后半段找软切点，避免切断高位代理 */
function hardWrap(line) {
  const out = [];
  let start = 0;
  while (start < line.length) {
    if (line.length - start <= MAX_PARAGRAPH_LENGTH) {
      out.push(line.slice(start));
      break;
    }
    let end = start + MAX_PARAGRAPH_LENGTH;
    for (let k = end - 1; k > start + 100; k--) {
      if (SOFT_BREAK.test(line[k])) {
        end = k + 1;
        break;
      }
    }
    const code = line.charCodeAt(end - 1);
    if (code >= 0xd800 && code <= 0xdbff) end -= 1; // 不把 emoji 切成两半
    if (end <= start) end = start + 1;
    out.push(line.slice(start, end));
    start = end;
  }
  return out;
}

/** 逐行独立处理：超长行 -> 分句 -> 对话句独立成段 + 旁白按 120 归并 -> 兜底硬切 */
function repairParagraphs(lines) {
  const out = [];
  let splitParagraphs = 0;
  for (const raw of lines) {
    const line = raw.trim();
    if (line === "") {
      out.push("");
      continue;
    }
    if (isHeadingLine(line) || line.length <= MAX_PARAGRAPH_LENGTH) {
      out.push(line); // 正常短段不动
      continue;
    }

    const sentences = splitSentences(line);
    const paras = [];
    if (sentences.length <= 1) {
      paras.push(...hardWrap(line)); // 无可用断句点
    } else {
      let cur = "";
      const flush = () => {
        if (cur) {
          paras.push(cur);
          cur = "";
        }
      };
      for (const s of sentences) {
        if (isDialogue(s)) {
          flush(); // 先把已累积的旁白段落盘
          paras.push(s); // 对话句单独成段
        } else if (cur && cur.length + s.length > PARAGRAPH_TARGET_LENGTH) {
          flush();
          cur = s;
        } else {
          cur += s;
        }
      }
      flush();
    }

    // 落盘：保证每段都不超过 200 字符（保住二次精校幂等）
    const flat = [];
    for (const p of paras) {
      if (p.length <= MAX_PARAGRAPH_LENGTH) flat.push(p);
      else flat.push(...hardWrap(p));
    }
    out.push(...flat);
    splitParagraphs += Math.max(0, flat.length - 1);
  }
  return { lines: out, splitParagraphs };
}

// ================= 规则 6：无标题自动分章 =================
function generateChapters(lines) {
  if (lines.some((l) => isHeadingLine(l))) return { lines, insertedChapters: 0 };
  const totalChars = lines.reduce((n, l) => n + (l === "" ? 0 : l.trim().length), 0);
  if (totalChars < CHAPTER_CHUNK_CHARS) return { lines, insertedChapters: 0 };

  const out = [];
  let chapterNo = 0;
  let acc = 0;
  for (const l of lines) {
    if (l === "") continue; // 分章后空行被丢弃
    if (chapterNo === 0 || acc >= CHAPTER_CHUNK_CHARS) {
      chapterNo += 1;
      out.push(`第${chapterNo}章`);
      acc = 0;
    }
    out.push(l);
    acc += l.trim().length;
  }
  return { lines: out, insertedChapters: chapterNo };
}

// ================= 规则 7：统计 =================
/** 按标题行分章计数；首个标题行之前的非空白内容记 1 章；全文无标题时整书算 1 章 */
function chapterCountOf(lines) {
  let count = 0;
  let leadingContent = false;
  let anyHeading = false;
  for (const l of lines) {
    if (isHeadingLine(l)) {
      anyHeading = true;
      count++;
    } else if (l !== "" && !anyHeading) {
      leadingContent = true;
    }
  }
  if (leadingContent) count++;
  return count || 1;
}

function statsOf(lines, extra = {}) {
  return {
    totalChars: lines.reduce((n, l) => n + l.length, 0),
    chapterCount: chapterCountOf(lines),
    insertedChapters: extra.insertedChapters ?? 0,
    repairedHeadings: extra.repairedHeadings ?? 0,
    joinedLines: extra.joinedLines ?? 0,
    splitParagraphs: extra.splitParagraphs ?? 0,
    normalizedWidths: extra.normalizedWidths ?? 0,
  };
}

/**
 * 精校主入口：按固定顺序执行 6 条确定性规则
 * @param {string} text 已解码的 Unicode 文本
 * @returns {{ text: string, lines: string[], stats: object }}
 */
export function polishText(text) {
  // 规则 1 基础清理
  let lines = basicClean(typeof text === "string" ? text : "");
  if (!lines.length) return { text: "", lines: [], stats: statsOf([]) };

  // 规则 2 安全全半角统一
  const width = normalizeWidthLines(lines);
  lines = width.lines;

  // 规则 3 章节标题修复
  const heading = repairHeadingLines(lines);
  lines = heading.lines;

  // 规则 4 句中换行合并
  const join = joinSentenceLines(lines);
  lines = join.lines;

  // 规则 5 段落修复
  const para = repairParagraphs(lines);
  lines = para.lines;

  // 规则 6 无标题自动分章
  const chapter = generateChapters(lines);
  lines = chapter.lines;

  return {
    text: lines.join("\n"),
    lines,
    stats: statsOf(lines, {
      insertedChapters: chapter.insertedChapters,
      repairedHeadings: heading.repairedHeadings,
      joinedLines: join.joinedLines,
      splitParagraphs: para.splitParagraphs,
      normalizedWidths: width.count,
    }),
  };
}
