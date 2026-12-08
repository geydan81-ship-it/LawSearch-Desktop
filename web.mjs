/**
 * 本地 Ollama 网页界面 —— 零依赖，只用 Node 内置模块
 *
 * 启动: node web.mjs   或双击 start-web.bat
 * 地址: http://127.0.0.1:8787
 *
 * 设计要点:
 *   - 前端放在 app.js / index.html，不在模板字符串里
 *   - 用 Ollama 原生 /api/chat，think:false 生效（比 /v1 快 7~25 倍）
 *   - 文档解析交给 extract.py（PDF/EPUB/DOCX/TXT/MD）
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { BM25Index, rrfFuse, lightRerank, tokenize, cnToInt } from './law-retrieval.mjs';
import { normalizeLegalTerms } from './legal-terms.mjs';
// 法条级精排（移植自 Teeeen/legal_rag 的 reranker.py + kg_service.py）
import { rerankSync, buildLawStructure, injectAnchors } from './law-rerank.mjs';
import { fileURLToPath } from 'node:url';

const HOST = 'http://127.0.0.1:11434';
const PORT = Number(process.env.WEB_PORT || 8787);
/**
 * 路径解析：同时支持「开发目录」和「便携包」两种运行方式。
 *
 * 便携包结构：
 *   <根目录>/
 *     app/          ← 本文件所在
 *     data/         ← 索引、会话、上传临时文件
 *     runtime/python/python.exe
 *     runtime/ollama/ollama.exe
 *     plugins/      ← RapidDoc 等插件
 *
 * 开发目录：所有东西都在同一层。
 */
const IS_PORTABLE = !!process.env.LAWB_ROOT;

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = IS_PORTABLE ? process.env.LAWB_ROOT : APP_DIR;
const DATA_DIR = IS_PORTABLE ? (process.env.LAWB_DATA || path.join(ROOT, 'data')) : APP_DIR;
const PLUGINS_DIR = process.env.LAWB_PLUGINS || path.join(ROOT, 'plugins');

const STORE_DIR = path.join(DATA_DIR, '.rag-store');
const STORE = path.join(STORE_DIR, 'index.json');
const UPLOAD_DIR = path.join(DATA_DIR, '.uploads');
const EXTRACT_PY = path.join(APP_DIR, 'extract.py');
const NORMALIZE_PY = path.join(APP_DIR, 'normalize.py');
const INDEX_HTML = path.join(APP_DIR, 'index.html');
const APP_JS = path.join(APP_DIR, 'app.js');
const LAW_JS = path.join(APP_DIR, 'law-ui.js');
const GLASS_JS = path.join(APP_DIR, 'liquid-glass.js');
const CHAT_DIR = path.join(DATA_DIR, '.chat-history');
const SESSION_FILE = path.join(CHAT_DIR, 'sessions.json');
const EMBED_MODEL = 'qwen3-embedding:0.6b';


/**
 * Python 解释器查找顺序：
 *   1. 环境变量 LAWB_PYTHON（便携包启动器传入）
 *   2. 包内 runtime/python/python.exe
 *   3. 开发机上的 DeepSeek Harness 捆绑 Python
 *   4. 系统 PATH 里的 python
 */
const PY_CANDIDATES = [
  process.env.LAWB_PYTHON,
  process.env.PYTHON_BIN,
  path.join(ROOT, 'runtime', 'python', 'python.exe'),
].filter(Boolean);

function findPython() {
  for (const p of PY_CANDIDATES) {
    try { if (fs.existsSync(p)) return p; } catch {}
  }
  return 'python';
}

/** 纯文本解码：按替换字符最少的编码取胜（避免中文变乱码） */
function decodeBytes(buf) {
  if (buf.length >= 2) {
    if (buf[0] === 0xFF && buf[1] === 0xFE) return buf.toString('utf16le');
    if (buf[0] === 0xFE && buf[1] === 0xFF) {
      const sw = Buffer.from(buf); sw.swap16();
      return sw.toString('utf16le');
    }
    if (buf.length >= 3 && buf[0] === 0xEF && buf[1] === 0xBB && buf[2] === 0xBF) {
      return buf.slice(3).toString('utf8');
    }
  }
  const utf8 = buf.toString('utf8');
  const bad = (utf8.match(/\ufffd/g) || []).length;
  if (bad === 0) return utf8;
  // utf8 解不好就试 GBK
  try {
    const gbk = new TextDecoder('gbk').decode(buf);
    const gbad = (gbk.match(/\ufffd/g) || []).length;
    if (gbad < bad) return gbk;
  } catch {}
  return utf8;
}

/** 通用 Python 解析调用 */
function runPython(script, filePath, timeoutMs = 1800000, extraArgs = []) {
  return new Promise((resolve, reject) => {
    const child = spawn(findPython(), [script, filePath, ...extraArgs], { windowsHide: true });
    let out = '', err = '';
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error('解析超时'));
    }, timeoutMs);

    child.stdout.on('data', (d) => { out += d.toString('utf8'); });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(new Error('无法启动 Python: ' + e.message)); });
    child.on('close', () => {
      clearTimeout(timer);
      const line = out.trim().split('\n').filter(Boolean).pop();
      if (!line) return reject(new Error('解析器无输出' + (err ? '：' + err.slice(0, 200) : '')));
      let j;
      try { j = JSON.parse(line); } catch { return reject(new Error('解析结果格式错误')); }
      if (!j.ok) return reject(new Error(j.error || '解析失败'));
      resolve({ text: j.text, meta: j.meta || {} });
    });
  });
}

/**
 * 文档解析总入口。
 *
 * PDF 走两条路：
 *   1) RapidDoc（若可用）—— 版面分析 + 阅读顺序恢复，能真正还原段落结构，
 *      解决单词粘连/行号混入/顺序错乱
 *   2) extract.py —— 内置的轻量方案（pypdf + 正则清洗），作为回退
 * 其它格式（EPUB/DOCX/PPTX/TXT）结构完好，直接用 extract.py。
 */
/**
 * RapidDoc 插件查找。
 *
 * 便携包安装插件后，结构为：
 *   plugins/RapidDoc/
 *     .venv/Scripts/python.exe
 *     run_parse.py
 *
 * 开发机上也可以直接用原来的路径。
 */
const RAPIDDOC_BRIDGE = path.join(APP_DIR, 'rapiddoc_bridge.py');

function rapidDocInfo() {
  const candidates = [
    // 1) 便携包插件目录
    path.join(PLUGINS_DIR, 'RapidDoc'),
    // 2) 开发机默认位置
      // 3) 环境变量指定
    process.env.LAWB_RAPIDDOC,
  ].filter(Boolean);

  for (const dir of candidates) {
    try {
      if (!fs.existsSync(dir)) continue;
      const py = path.join(dir, '.venv', 'Scripts', 'python.exe');
      const run = path.join(dir, 'run_parse.py');
      if (fs.existsSync(py) && fs.existsSync(run) && fs.existsSync(RAPIDDOC_BRIDGE)) {
        return { dir, py, run };
      }
    } catch {}
  }
  return null;
}

function rapidDocAvailable() {
  return !!rapidDocInfo();
}

async function extractDocument(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  const isImage = ['.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp'].includes(ext);
  const isPdf = ext === '.pdf';
  const canRapid = rapidDocAvailable() && process.env.NO_RAPIDDOC !== '1';

  // 图片没有文字层，只能靠 OCR，直接上 RapidDoc
  if (isImage) {
    if (!canRapid) throw new Error('图片需要 OCR，但 RapidDoc 不可用。请检查项目路径。');
    const r = await runPython(RAPIDDOC_BRIDGE, filePath, 1800000, [rapidDocInfo().dir]);
    r.meta.parser = 'rapiddoc';
    return r;
  }

  // PDF：先用内置方案（快，几秒），再视文字质量决定是否用 RapidDoc 救人
  if (isPdf) {
    let builtin = null;
    try {
      builtin = await runPython(EXTRACT_PY, filePath, 600000);
      builtin.meta.parser = 'builtin';
    } catch (e) {
      builtin = { text: '', meta: { parser: 'builtin', error: e.message } };
    }

    const chars = (builtin.text || '').length;
    const enough = chars >= 500;

    // 文字够用就直接返回。RapidDoc 虽好但 184 页要 10 分钟以上，
    // 浏览器等不及会报 Failed to fetch。
    if (enough || !canRapid) {
      if (!enough && !canRapid) {
        throw new Error('未能提取到足够文字（可能是扫描版 PDF），且 RapidDoc 不可用。');
      }
      return builtin;
    }

    // 文字太少：可能是扫描版，用 RapidDoc 做 OCR
    try {
      const rr = await runPython(RAPIDDOC_BRIDGE, filePath, 1800000, [rapidDocInfo().dir]);
      rr.meta.parser = 'rapiddoc';
      rr.meta.reason = 'builtin-too-little';
      return rr;
    } catch (e) {
      builtin.meta.rapiddocError = e.message;
      return builtin;
    }
  }

  // 其它格式（EPUB/DOCX/PPTX/TXT）结构完好，内置解析即可
  const r = await runPython(EXTRACT_PY, filePath);
  r.meta.parser = 'builtin';
  return r;
}

/* ---------------- Ollama ---------------- */

/** 带超时的 fetch，避免后端子进程死亡时无限挂起 */
async function fetchWithTimeout(url, options, timeoutMs) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: ctl.signal });
  } catch (e) {
    if (e.name === 'AbortError') {
      throw new Error(`Ollama 响应超时（${Math.round(timeoutMs / 1000)}秒）。服务可能卡住，请重启 Ollama。`);
    }
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

async function ollamaJSON(pathname, payload, timeoutMs = 180000) {
  const res = await fetchWithTimeout(HOST + pathname, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json; charset=utf-8' },
    body: JSON.stringify(payload),
  }, timeoutMs);
  if (!res.ok) throw new Error(`Ollama ${pathname} ${res.status}: ${await res.text()}`);
  return res.json();
}

async function listModels() {
  const r = await fetchWithTimeout(HOST + '/api/tags', {}, 15000);
  const j = await r.json();
  return (j.models || [])
    .map((m) => ({ name: m.name, size: m.size }))
    .filter((m) => !/embedding|embed/i.test(m.name))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/* ---------------- 切块与向量 ---------------- */

const CHUNK_SIZE_TEXT = 260;   // 散文：中文信息密度高，小块更准
const CHUNK_SIZE_SLIDE = 450;  // 幻灯片：每页是独立语义单元，整页保留，不硬切
const CHUNK_OVERLAP = 50;
const MIN_SCORE = 0.35;
const KEYWORD_BOOST = 0.15;

/**
 * 切块。按段落边界切，尽量不破坏语义。
 * 英文按字符硬切会把单词切断（如 cert|ainty），所以切点要回退到词边界。
 */
/**
 * 法规专用切块：按「第X条」切分。
 * 法律文本一条就是一个语义单元，合并成 260 字的大块会稀释关键词
 * （实测「离婚冷静期」被期间计算类内容盖过）。
 */
function chunkLaw(text, source) {
  const clean = text.replace(/\r\n/g, '\n').trim();
  if (!clean) return [];

  // 中文「第X条」或英文「Article N」
  // 注意：RapidDoc 会输出 Markdown 标题（# Article 49），要允许前置 #
  const cn = /(?=^#{0,6}\s*第[一二三四五六七八九十百千零〇\d]+条[\s　])/gm;
  const en = /(?=^#{0,6}\s*Article\s+\d+[A-Za-z]?\b)/gm;

  const cnCount = (clean.match(/^#{0,6}\s*第[一二三四五六七八九十百千零〇\d]+条[\s　]/gm) || []).length;
  const enCount = (clean.match(/^#{0,6}\s*Article\s+\d+/gm) || []).length;

  let parts;
  if (enCount >= 3 && enCount >= cnCount) {
    parts = clean.split(en).map((s) => s.trim()).filter(Boolean);
  } else if (cnCount >= 3) {
    parts = clean.split(cn).map((s) => s.trim()).filter(Boolean);
  } else {
    return null;
  }

  if (parts.length < 3) return null;

  // 每条独立成块；单条过长也不硬切（保持条文完整）
  const chunks = [];
  let preface = '';
  for (const p of parts) {
    const isArticle = /^#{0,6}\s*(第[一二三四五六七八九十百千零〇\d]+条|Article\s+\d+)/.test(p);
    if (!isArticle) { preface += (preface ? '\n' : '') + p; continue; }
    chunks.push({ text: (preface ? preface + '\n' : '') + p, source });
    preface = '';
  }
  if (preface.trim()) chunks.push({ text: preface.trim(), source });

  // 回填所属章节（法规常有「第一章 总则」这类结构）
  const marks = buildChapterIndex(clean);
  const withCh = chunks
    .filter((c) => c.text.trim().length > 4)
    .map((c) => {
      const pos = clean.indexOf(c.text);
      const { chapter, section } = chapterAt(marks, pos >= 0 ? pos : 0);
      return { ...c, chapter, section };
    });

  return withCh.map((c, i) => ({ ...c, seq: i }));
}

/**
 * 从文本中按行扫描，为每个字符位置记录所属的「章/节」。
 * 返回 [{start, chapter, section}]，供切块时回填元数据。
 */
/**
 * 从文本中按行扫描，为每个字符位置记录所属的「章/节」。
 * 支持的标题格式：
 *   第1章 / 第一章 / Chapter 1 / 1 标题        → 章
 *   第1节 / 第一节 / 1.1 / 2.3.1              → 节
 *   Markdown 标题 # / ## / ###                 → 章 / 节
 *
 * 特别注意：有些 PDF 提取出来**完全没有换行符**（179872 个字符挤成一行），
 * 此时按行扫描会失效。这种情况下改用正则直接在全文里找标记位置。
 */
function buildChapterIndex(text) {
  // 无换行（或极少换行）的文档：用正则全文扫描
  const nlCount = (text.match(/\n/g) || []).length;
  if (nlCount < 3 && text.length > 500) {
    return buildChapterIndexInline(text);
  }

  const marks = [];

  // 章：第X章 / 第X编 / Chapter N / 纯数字「1 标题」（常见于计算机教材）
  const reChapter = /^\s*#{0,6}\s*(第[一二三四五六七八九十百千零〇\d]+[章编]|Chapter\s+\d+|(?<![\d.])\d{1,2}(?=\s+\S))\s*(.+)$/i;
  // 节：第X节 / 1.1 / 1.1.1 / Section N
  const reSection = /^\s*#{0,6}\s*(第[一二三四五六七八九十百千零〇\d]+节|Section\s+\d+|\d+(?:\.\d+)+)\s*(.*)$/i;
  // Markdown 一级标题作为「章」（若无其它章标记）
  const reMdH1 = /^#{1,2}\s+(.+)$/;

  let chapter = '';
  let section = '';
  let pos = 0;
  let sawExplicitChapter = false;

  for (const line of text.split('\n')) {
    const s = line.trim();
    let changed = false;

    if (!s || s.length > 100) { pos += line.length + 1; continue; }

    const mc = s.match(reChapter);
    // 纯数字「1 标题」形式额外要求：标题较短且不是句子的开头
    const isPlainNum = mc && /^\s*#{0,6}\s*\d{1,2}\s+\S/.test(s) && !/第|Chapter/i.test(mc[1]);
    const plainNumOk = !isPlainNum || (s.length <= 40 && !/[。；，,;]$/.test(s));

    if (mc && plainNumOk) {
      chapter = (mc[1] + ' ' + (mc[2] || '')).trim();
      section = '';
      sawExplicitChapter = true;
      changed = true;
    } else {
      const ms = s.match(reSection);
      if (ms) {
        // 排除「1.」「2.」这种列表序号（没有第二层点）
        const isListNo = /^\d+\.$/.test(ms[1]);
        if (!isListNo) {
          section = (ms[1] + ' ' + (ms[2] || '')).trim();
          changed = true;
        }
      }
    }

    if (!changed && !sawExplicitChapter) {
      // 没有显式章标记时，用 Markdown 标题兜底
      const mh = s.match(reMdH1);
      if (mh && mh[1].length <= 60) {
        chapter = mh[1].replace(/^#+\s*/, '').trim();
        section = '';
        changed = true;
      }
    }

    if (changed) marks.push({ start: pos, chapter, section });
    pos += line.length + 1;
  }
  return marks;
}

/**
 * 无换行文本的章节索引。
 * 例：PDF 提取出 "…第 1 章 网络技术基础 1.1 知识点 1.1.1 计算机…" 一整行。
 * 做法：正则找所有「第N章」的位置作为章边界，「N.M」作为节边界。
 */
function buildChapterIndexInline(text) {
  const events = [];

  // 章：第 1 章 标题（标题到下一个数字编号或句式结束为止）
  const reCh = /第\s*(\d+|[一二三四五六七八九十百千]+)\s*[章编]\s*([^\s]{0,30})/g;
  let m;
  while ((m = reCh.exec(text)) !== null) {
    // 排除目录里的点线项「第 1 章 网络技术基础 ....」
    const after = text.slice(m.index, m.index + 80);
    if (/[.．]{3,}/.test(after)) continue;
    events.push({
      start: m.index,
      kind: 'chapter',
      label: ('第' + m[1] + '章 ' + (m[2] || '')).trim(),
    });
  }

  // 节：1.1 / 2.3（不匹配三级 1.1.1）
  // 额外约束：小数点前 1-2 位、后 1-2 位，且前面不是数字、后面不紧跟单位或百分号
  const reSec = /(?<![\d.])(\d{1,2}\.\d{1,2})(?![\d.])(?!\s*[%‰])/g;
  while ((m = reSec.exec(text)) !== null) {
    const num = m[1];
    const [a, b] = num.split('.');
    const major = parseInt(a, 10);
    const minor = parseInt(b, 10);
    // 节号通常满足：主号 1-20，次号 1-20，且主号不大于当前章号太多
    if (major < 1 || major > 30 || minor < 1 || minor > 30) continue;

    // 排除明显是数值的：后面紧跟「倍 / 倍速 / Mbps / 米 / 元 / 年」等
    const tail = text.slice(m.end, m.end + 6);
    if (/^\s*(倍|Mbps|Gbps|KB|MB|GB|米|元|年|月|%|‰|万|千)/.test(tail)) continue;

    // 排除「62.5」这类：主号超过 30 已在上面排除；
    // 再用「主号必须出现在已有的章号集合里」缩小范围
    events.push({ start: m.index, kind: 'section', label: null, num });
  }

  events.sort((a, b) => a.start - b.start);

  const marks = [];
  let chapter = '';
  let section = '';
  for (const e of events) {
    if (e.kind === 'chapter') {
      chapter = e.label;
      section = '';
      marks.push({ start: e.start, chapter, section });
    } else {
      if (!chapter) continue;           // 章之前的编号忽略
      section = e.num;
      marks.push({ start: e.start, chapter, section });
    }
  }
  return marks;
}

/** 查某个字符位置属于哪个章节 */
function chapterAt(marks, pos) {
  if (!marks.length) return { chapter: '', section: '' };
  let lo = 0, hi = marks.length - 1, best = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (marks[mid].start <= pos) { best = mid; lo = mid + 1; }
    else hi = mid - 1;
  }
  return best >= 0 ? marks[best] : { chapter: '', section: '' };
}

function chunkText(text, source, sizeOverride, noOverlap) {
  const CS = sizeOverride || CHUNK_SIZE_TEXT;
  const OV = noOverlap ? 0 : CHUNK_OVERLAP;
  const clean = text.replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!clean) return [];

  const marks = buildChapterIndex(clean);

  // 记录每个段落及其在原文中的起始位置
  const paras = [];
  let cursor = 0;
  for (const p of clean.split(/\n\s*\n/)) {
    const idx = clean.indexOf(p, cursor);
    if (p.trim()) paras.push({ text: p, pos: idx >= 0 ? idx : cursor });
    cursor = idx >= 0 ? idx + p.length : cursor + p.length;
  }

  const chunks = [];
  let buf = '';
  let bufPos = 0;
  const flush = () => {
    const t = buf.trim();
    if (t) {
      const { chapter, section } = chapterAt(marks, bufPos);
      chunks.push({ text: t, chapter, section });
    }
    buf = OV > 0 && t.length > OV ? t.slice(-OV) : '';
    bufPos = bufPos + Math.max(0, buf.length);
  };

  for (const pg of paras) {
    const p = pg.text;
    if (p.length > CS) {
      if (buf.trim()) { chunks.push((() => {
        const { chapter, section } = chapterAt(marks, bufPos);
        return { text: buf.trim(), chapter, section };
      })()); buf = ''; }
      let i = 0;
      while (i < p.length) {
        let end = Math.min(i + CS, p.length);
        if (end < p.length) {
          const sp = p.lastIndexOf(' ', end);
          const nl = p.lastIndexOf('\n', end);
          const cut = Math.max(sp, nl);
          if (cut > i + CS * 0.6) end = cut;
        }
        const piece = p.slice(i, end).trim();
        if (piece) {
          const { chapter, section } = chapterAt(marks, pg.pos + i);
          chunks.push({ text: piece, chapter, section });
        }
        if (end >= p.length) break;
        i = Math.max(end - OV, i + 1);
      }
      continue;
    }
    if ((buf + '\n\n' + p).length > CS) {
      const t = buf.trim();
      if (t) {
        const { chapter, section } = chapterAt(marks, bufPos);
        chunks.push({ text: t, chapter, section });
      }
      buf = '';
    }
    if (!buf) bufPos = pg.pos;
    buf = buf ? buf + '\n\n' + p : p;
  }
  if (buf.trim()) {
    const { chapter, section } = chapterAt(marks, bufPos);
    chunks.push({ text: buf.trim(), chapter, section });
  }

  return chunks.map((c, i) => ({
    text: c.text,
    chapter: c.chapter || '',
    section: c.section || '',
    source,
    seq: i,
  }));
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return dot / (Math.sqrt(na) * Math.sqrt(nb) || 1);
}

/**
 * 提取用于加权的关键词。
 *
 * 关键改进：不再用「相邻二字组」。
 * 二字组太碎——「以太网 交换技术」会拆出「以太/太网/交换/换技/技术」，
 * 其中「交换」能匹配到「交换机」、「技术」能匹配到任意段落，
 * 导致无关内容靠碎片命中拿高分。
 *
 * 现在改用：按空格/标点切出的**完整词**，并去掉疑问虚词。
 */
function keywords(q) {
  const set = new Set();
  const stop = new Set(['什么', '哪些', '如何', '怎样', '为什么', '是否', '的是', '以下', '下列', '关于', '叙述', '说法', '正确', '错误', '内容', '包括', '采用']);

  for (const seg of q.split(/[\s,，。？?！!、；;：:（）()【】\[\]「」\.．]+/).filter(Boolean)) {
    // 保留中英文数字，去掉其它符号
    const w = seg.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
    if (w.length < 2) continue;
    if (stop.has(w)) continue;
    set.add(w);
  }

  // 没有空格分隔的长中文句（如「以太网采用的是哪种交换技术」）：
  // 用二字组保底，但只保留在词表中"有意义"的组合
  if (set.size <= 1) {
    for (const seg of q.split(/[\s,，。？?！!、；;：:（）()【】\[\]「」\.．]+/).filter(Boolean)) {
      const han = seg.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
      if (han.length < 4) { if (han.length >= 2) set.add(han); continue; }
      // 长句才拆二字组
      for (let i = 0; i < han.length - 1; i++) set.add(han.slice(i, i + 2));
    }
  }
  return [...set];
}

function loadStore() {
  if (!fs.existsSync(STORE)) return { chunks: [] };
  let raw = '';
  try {
    raw = fs.readFileSync(STORE, 'utf8');
  } catch (e) {
    console.error('[store] 读取失败:', e.message);
    return { chunks: [] };
  }

  // 容忍 BOM：某些编辑器 / PowerShell 写出的 UTF-8 带 BOM，
  // 直接 JSON.parse 会失败并导致「文档显示 0 个」这种隐蔽问题。
  if (raw.charCodeAt(0) === 0xFEFF) raw = raw.slice(1);

  try {
    const j = JSON.parse(raw);
    if (!j || !Array.isArray(j.chunks)) {
      console.error('[store] 索引结构异常，期望 { chunks: [] }');
      return { chunks: [] };
    }
    return j;
  } catch (e) {
    console.error('[store] 索引解析失败:', e.message);
    return { chunks: [] };
  }
}

/** 嵌入请求：带超时 + 一次自动重试（应对 llama-server 子进程刚崩溃的情况） */
async function embedTexts(texts) {
  const payload = { model: EMBED_MODEL, input: texts, keep_alive: '60s' };
  try {
    const r = await ollamaJSON('/api/embed', payload, 60000);
    return r.embeddings;
  } catch (e) {
    // 重试一次。Ollama 有时会在子进程异常退出后，靠新请求重新拉起它
    const r = await ollamaJSON('/api/embed', payload, 90000);
    return r.embeddings;
  }
}

async function addDocument(name, text, group, srcPath) {
  const isSlide = /\.pptx?$/i.test(name);

  // 法规文本优先按「第X条」切分；切不出来再退回通用切块
  let chunks = isSlide ? null : chunkLaw(text, name);
  if (!chunks) {
    chunks = chunkText(text, name, isSlide ? CHUNK_SIZE_SLIDE : undefined, isSlide);
  }
  if (!chunks.length) throw new Error('文档没有可用文字');

  const store = loadStore();
  store.chunks = store.chunks.filter((c) => c.source !== name);
  const startIdx = store.chunks.length;
  let srcMtime = null;
  if (srcPath) {
    try { srcMtime = fs.statSync(srcPath).mtimeMs; } catch {}
  }
  const stamp = { group: group || '', srcPath: srcPath || null, srcMtime, updatedAt: Date.now() };
  store.chunks.push(...chunks.map((c) => ({ ...c, vector: null, ...stamp })));

  const fresh = store.chunks.slice(startIdx);
  const B = 16;
  for (let i = 0; i < fresh.length; i += B) {
    const batch = fresh.slice(i, i + B);
    const vs = await embedTexts(batch.map((c) => c.text));
    batch.forEach((c, k) => { c.vector = vs[k]; });
  }

  fs.mkdirSync(STORE_DIR, { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify(store), 'utf8');
  return chunks.length;
}

/**
 * 检索。docFilter 为文档名数组时，只在这些文档里搜；
 * 为 null / 空数组时搜索全部文档。
 */
async function retrieve(q, topK = 6, docFilter = null) {
  const store = loadStore();
  if (!store.chunks.length) return [];

  let pool = store.chunks;
  if (Array.isArray(docFilter) && docFilter.length) {
    const set = new Set(docFilter);
    pool = pool.filter((c) => set.has(c.source));
    if (!pool.length) return [];
  }

  const vs = await embedTexts([q]);
  const qv = vs[0];
  const kws = keywords(q);
  const scored = pool
    .map((c) => {
      const vec = cosine(qv, c.vector);
      const hit = kws.filter((k) => c.text.includes(k)).length;
      const kwRatio = kws.length ? hit / kws.length : 0;
      return {
        text: c.text,
        source: c.source,
        chapter: c.chapter || '',
        section: c.section || '',
        vec,
        score: vec + kwRatio * KEYWORD_BOOST,
      };
    })
    .sort((a, b) => b.score - a.score)
    .filter((c) => c.vec >= MIN_SCORE);

  if (!scored.length) return [];

  /*
   * 文档聚焦：若第一名所属文档明显强于其他文档（领先 15% 以上），
   * 就只返回该文档的结果，避免大文档的弱相关内容挤占上下文。
   * 只有一部文档时此逻辑不生效。
   */
  const top = scored[0];
  const topDocScores = scored.filter((c) => c.source === top.source);
  const otherScores = scored.filter((c) => c.source !== top.source);
  const otherBest = otherScores.length ? otherScores[0].score : 0;

  let finalPool = scored;
  if (otherScores.length && top.score > otherBest * 1.15) {
    finalPool = topDocScores;
  }

  // 同一文档内也要过滤弱相关结果：
  // 分数低于第一名 80% 的，基本是碎片命中，清掉避免干扰定位。
  if (finalPool.length > 1) {
    const best = finalPool[0].score;
    finalPool = finalPool.filter((c, i) => i === 0 || c.score >= best * 0.9);
  }

  return finalPool.slice(0, topK);
}

/* ---------------- 会话历史 ---------------- */

function loadSessions() {
  if (!fs.existsSync(SESSION_FILE)) return { sessions: [] };
  try {
    const j = JSON.parse(fs.readFileSync(SESSION_FILE, 'utf8'));
    if (!Array.isArray(j.sessions)) return { sessions: [] };
    return j;
  } catch {
    return { sessions: [] };
  }
}

function saveSessions(data) {
  fs.mkdirSync(CHAT_DIR, { recursive: true });
  fs.writeFileSync(SESSION_FILE, JSON.stringify(data), 'utf8');
}

function newId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function listSessions() {
  const { sessions } = loadSessions();
  // 只返回摘要，不带完整消息，减少传输
  return sessions
    .map((s) => ({
      id: s.id,
      title: s.title,
      updatedAt: s.updatedAt,
      messageCount: (s.messages || []).length,
      docFilter: s.docFilter || null,
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

function getSession(id) {
  const { sessions } = loadSessions();
  return sessions.find((s) => s.id === id) || null;
}

/** 保存/更新会话。title 为空时用首条用户消息生成 */
function saveSession({ id, title, messages, docFilter }) {
  const data = loadSessions();
  let s = id ? data.sessions.find((x) => x.id === id) : null;

  if (!s) {
    s = {
      id: id || newId(),
      title: '',
      messages: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      docFilter: null,
    };
    data.sessions.push(s);
  }

  if (Array.isArray(messages)) s.messages = messages;
  if (docFilter !== undefined) s.docFilter = docFilter;

  // 标题：取第一条用户消息前 40 字
  if (!s.title) {
    const first = (s.messages || []).find((m) => m.role === 'user');
    if (first) {
      const t = String(first.content).replace(/\s+/g, ' ').trim();
      s.title = t.length > 40 ? t.slice(0, 40) + '…' : t;
    } else {
      s.title = '新会话';
    }
  }
  if (title) s.title = title;

  s.updatedAt = Date.now();
  saveSessions(data);
  return s;
}

function deleteSession(id) {
  const data = loadSessions();
  data.sessions = data.sessions.filter((s) => s.id !== id);
  saveSessions(data);
}

/* ---------------- 文档过滤 ---------------- */

/** 列出文档：块数、分组、原始路径、文件修改时间、是否过期 */
function listDocs() {
  const s = loadStore();
  const map = new Map();
  for (const c of s.chunks) {
    const e = map.get(c.source) || {
      name: c.source,
      chunks: 0,
      group: c.group || '',
      srcPath: null,
      srcMtime: null,
      updatedAt: null,
    };
    e.chunks++;
    if (c.srcPath) e.srcPath = c.srcPath;
    if (c.srcMtime) e.srcMtime = c.srcMtime;
    if (c.updatedAt) e.updatedAt = c.updatedAt;
    map.set(c.source, e);
  }
  // 标记过期：原文件存在但修改时间比索引时间新
  for (const e of map.values()) {
    e.stale = false;
    e.missing = false;
    if (e.srcPath) {
      try {
        const st = fs.statSync(e.srcPath);
        if (e.srcMtime && st.mtimeMs > e.srcMtime + 1000) e.stale = true;
      } catch {
        e.missing = true;   // 原文件已被移动或删除
      }
    }
  }
  return [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'zh'));
}

/**
 * 删除整个文档的索引
 */
function deleteDoc(name) {
  const store = loadStore();
  const before = store.chunks.length;
  store.chunks = store.chunks.filter((c) => c.source !== name);
  if (store.chunks.length === before) return 0;
  fs.mkdirSync(STORE_DIR, { recursive: true });
  fs.writeFileSync(STORE, JSON.stringify(store), 'utf8');
  return before - store.chunks.length;
}

/** 重命名文档（只改索引里的名字，不碰原文件） */
function renameDoc(oldName, newName) {
  const store = loadStore();
  let n = 0;
  for (const c of store.chunks) {
    if (c.source === oldName) { c.source = newName; n++; }
  }
  if (n) {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    fs.writeFileSync(STORE, JSON.stringify(store), 'utf8');
  }
  return n;
}

/** 修改文档分组 */
function setDocGroup(name, group) {
  const store = loadStore();
  let n = 0;
  for (const c of store.chunks) {
    if (c.source === name) { c.group = group || ''; n++; }
  }
  if (n) {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    fs.writeFileSync(STORE, JSON.stringify(store), 'utf8');
  }
  return n;
}

/* ---------------- 批量导入文件夹 ---------------- */

const SUPPORTED_EXT = new Set(['.txt', '.md', '.markdown', '.pdf', '.epub',
                               '.docx', '.wps', '.doc', '.pptx',
                               '.png', '.jpg', '.jpeg', '.bmp', '.tif', '.tiff', '.webp']);

/** 递归列出目录下可导入的文件 */
function scanFolder(dir) {
  const out = [];
  const skipDirs = new Set(['node_modules', '.git', '.rag-store', '.uploads',
                            '.chat-history', 'ollama-models', 'ollama-portable']);
  const walk = (d, depth) => {
    if (depth > 6) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) {
        if (skipDirs.has(e.name) || e.name.startsWith('.')) continue;
        walk(p, depth + 1);
      } else {
        // 跳过 Office 临时锁文件（~$开头）和隐藏文件
        if (e.name.startsWith('~$') || e.name.startsWith('.')) continue;
        const ext = path.extname(e.name).toLowerCase();
        if (SUPPORTED_EXT.has(ext)) {
          out.push({ path: p, name: e.name, size: 0, group: path.basename(d) });
        }
      }
    }
  };
  walk(dir, 0);
  return out;
}

/* ---------------- 智能路由：识别问题里提到的法律 ---------------- */

/** 从文件名提取"法律名"：去掉扩展名、日期、序号、括号说明等 */
function cleanLawName(filename) {
  let s = filename.replace(/\.(docx?|wps|pdf|txt|md|epub|pptx?|markdown)$/i, '');
  s = s.replace(/[（(【\[][^）)】\]]*[）)】\]]/g, '');       // 去掉括号内容
  s = s.replace(/[_\-—\s]*\d{8}\s*$/, '');                  // 去掉末尾日期 20200528
  s = s.replace(/[_\-—\s]*\d{4}[-年.]\d{1,2}[-月.]\d{1,2}日?\s*$/, '');
  s = s.replace(/^\d+[\s._-]*/, '');                        // 去掉开头序号
  s = s.replace(/第[一二三四五六七八九十百千]+[章节部分条].*/g, ''); // 去掉章节
  s = s.replace(/[_-]+/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  return s;
}

/** 法律名归一化：生成一系列可能被用户说出来的写法 */
function lawAliases(name) {
  const set = new Set();
  const add = (s) => { if (s && s.length >= 2) set.add(s); };

  const base = name;
  add(base);

  // 去「中华人民共和国」前缀
  const noPRC = base.replace(/^中华人民共和国/, '').trim();
  add(noPRC);

  const variants = [base, noPRC];

  for (const v of variants) {
    if (!v) continue;

    // 「XX法实施条例」→「XX法」
    const impl = v.match(/^(.+?法)实施条例$/);
    if (impl) add(impl[1]);

    // 「XX法典婚姻家庭编」→「XX法典」「XX法」
    const code = v.match(/^([^：:]+?法典)/);
    if (code) {
      add(code[1]);
      add(code[1].replace(/法典$/, '法'));
    }

    // 去掉「法」「条例」「规定」「办法」后缀，得到核心词
    // 例：劳动合同法 → 劳动合同；消费者权益保护法 → 消费者权益保护
    const core = v.replace(/(实施)?(条例|规定|办法|法)$/, '').trim();
    if (core && core !== v) add(core);

    // 司法解释类：「最高人民法院民事诉讼法解释」→「民诉法解释」「民诉解释」
    const sp = v.match(/^最高人民法院(.+?)(解释|规定|批复|意见)$/);
    if (sp) {
      const law = sp[1];
      add(law);                                   // 民事诉讼法
      add(law.replace(/法$/, ''));                // 民事诉讼
      const short = law
        .replace(/^中华人民共和国/, '')
        .replace(/民事诉讼法?/, '民诉')
        .replace(/行政诉讼法?/, '行诉')
        .replace(/刑事诉讼法?/, '刑诉')
        .replace(/公司法?/, '公司法')
        .trim();
      if (short) {
        add(short + sp[2]);                       // 民诉解释
        add(short + '法' + sp[2]);                // 民诉法解释
      }
      add('司法解释');
    }

    // 去掉试行/修订等尾巴
    const stripped = v.replace(/[（(]?(试行|修订|修正|草案|版)[）)]?$/g, '').trim();
    add(stripped);
  }

  return set;
}

/**
 * 从问题里找出被提到的法律文档。
 * 返回匹配到的文档名数组；没提到则返回 null（表示搜全部）。
 */
function routeByLaw(question, docs) {
  if (!docs || !docs.length) return null;

  const q = question.toLowerCase();
  const hits = new Map();   // docName -> 匹配到的最长别名长度

  for (const d of docs) {
    const lawName = cleanLawName(d.name);
    for (const al of lawAliases(lawName)) {
      const k = al.toLowerCase();
      if (k.length < 2) continue;
      if (!q.includes(k)) continue;
      const prev = hits.get(d.name) || 0;
      if (k.length > prev) hits.set(d.name, k.length);
    }
  }

  if (!hits.size) return null;

  // 取最长匹配（避免「民法典」同时命中「民法典婚姻家庭编」）
  const maxLen = Math.max(...hits.values());
  const winners = [...hits.entries()]
    .filter(([, len]) => len === maxLen)
    .map(([doc]) => doc);

  return { docs: winners, matched: maxLen };
}

/**
 * 内容路由：问题里的关键词在哪部文档中命中最多，就优先那部。
 * 用于「离婚冷静期」「七天无理由退货」这类文件名里没有的意图。
 *
 * 判定标准是「关键词覆盖率」而不是命中次数，
 * 否则块数多的大文档会天然占优（实测行政法教材 2633 块会抢走所有问题）。
 */
function routeByContent(question, chunks, minCoverage = 0.6, minMargin = 1.5) {
  if (!chunks || !chunks.length) return null;

  const kws = keywords(question);
  if (kws.length < 2) return null;

  // 每部文档：该文档中包含各关键词的块数占比，再取平均
  const perDoc = new Map();   // source -> {total, coverSum}
  for (const c of chunks) {
    const e = perDoc.get(c.source) || { total: 0, coverSum: 0 };
    e.total++;
    let present = 0;
    for (const w of kws) if (c.text.includes(w)) present++;
    e.coverSum += present / kws.length;
    perDoc.set(c.source, e);
  }

  const ranked = [...perDoc.entries()]
    .map(([source, e]) => ({ source, score: e.coverSum / e.total, hit: e.coverSum }))
    .filter((x) => x.hit > 0)
    .sort((a, b) => b.score - a.score);

  if (!ranked.length) return null;

  const top = ranked[0];
  const second = ranked[1];

  // 最高覆盖必须够高，且明显领先第二名，否则不强行路由
  if (top.score < minCoverage) return null;
  if (second && top.score < second.score * minMargin) return null;

  return { docs: [top.source], matched: Math.round(top.score * 100), byContent: true };
}

/* ---------------- 双语对照 ---------------- */

/**
 * 从块文本里提取条号。支持：
 *   "Article 49" / "# Article 49" / "第49条" / "第四十九条"
 */
function extractArticleNo(text) {
  const head = text.slice(0, 200);
  let m = head.match(/^\s*#{0,6}\s*Article\s+(\d+[A-Za-z]?)\b/i);
  if (m) return 'A' + m[1].toUpperCase();
  m = head.match(/^\s*#{0,6}\s*第([一二三四五六七八九十百千零〇\d]+)条/);
  if (m) return 'C' + cnNumToArabic(m[1]);
  return null;
}

/** 中文数字转阿拉伯数字 */
function cnNumToArabic(s) {
  if (/^\d+$/.test(s)) return String(parseInt(s, 10));
  const dig = { 零: 0, 〇: 0, 一: 1, 二: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const unit = { 十: 10, 百: 100, 千: 1000 };
  let total = 0, cur = 0;
  for (const ch of s) {
    if (ch in dig) cur = dig[ch];
    else if (ch in unit) {
      if (cur === 0) cur = 1;
      total += cur * unit[ch];
      cur = 0;
    }
  }
  return String(total + cur);
}

function detectLang(text) {
  const han = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  const latin = (text.match(/[A-Za-z]/g) || []).length;
  if (han > latin * 0.3) return 'zh';
  if (latin > 20) return 'en';
  return 'other';
}

/**
 * 找与当前文档对应的"译本"文档。
 * 依据：文件名相似（去掉扩展名、语言后缀后）或条号集合高度重叠。
 */
function findCounterpart(sourceName, allDocs, chunks) {
  const base = sourceName.replace(/\.(docx?|wps|pdf|txt|md|epub|pptx?|markdown)$/i, '')
                         .replace(/[\s_-]*(EN|CN|ZH|中文|英文|中英)$/i, '')
                         .trim();

  // 1) 文件名前缀匹配
  for (const d of allDocs) {
    if (d.name === sourceName) continue;
    const db = d.name.replace(/\.(docx?|wps|pdf|txt|md|epub|pptx?|markdown)$/i, '')
                      .replace(/[\s_-]*(EN|CN|ZH|中文|英文|中英)$/i, '')
                      .trim();
    if (db === base) return d.name;
    if (base && (db.startsWith(base) || base.startsWith(db)) && Math.abs(db.length - base.length) < 12) {
      return d.name;
    }
  }
  return null;
}

/** 建立「条号 -> 块」索引 */
function buildArticleMap(chunks, source) {
  const map = new Map();
  for (const c of chunks) {
    if (c.source !== source) continue;
    const no = extractArticleNo(c.text);
    if (no) map.set(no, c.text);
  }
  return map;
}

/** 把条号 A49 转成 C49（跨语言对齐用） */
function toLangKey(no, lang) {
  if (!no) return null;
  const num = no.slice(1);
  return (lang === 'zh' ? 'C' : 'A') + num;
}

/**
 * 关键词覆盖率检查：问题的核心词在检索到的文本里出现了多少。
 * 用于判断「其实没找到」，避免把相近但不同的内容当答案。
 */
function keywordCoverage(question, texts) {
  const kws = keywords(question).filter((k) => k.length >= 2);
  if (!kws.length) return { coverage: 1, missing: [] };

  // 问题是「计算机发展阶段」→ 二字组是 计算/算机/机发/发展/展阶/阶段
  // 用其中最有区分度的词（去掉纯虚词性组合）
  const meaningful = kws.filter((k) => !/^(的|了|是|在|有|和|与|及|或|个|这|那|什|么|哪些|如何|怎样)/.test(k));
  const pool = meaningful.length ? meaningful : kws;

  const joined = texts.join('\n');
  const missing = pool.filter((k) => !joined.includes(k));
  const coverage = (pool.length - missing.length) / pool.length;
  return { coverage, missing, total: pool.length };
}

/**
 * 检测「主题词被偷换」。
 *
 * 只针对最明确的模式：问题里的主体词在资料中**只以「被扩展」的形式出现**。
 * 例如问「计算机发展」（主体词「计算机」），资料里全是「计算机网络」，
 * 且从未出现过「计算机」单独成词的位置。
 *
 * 不做的判断：短语是否完全匹配（措辞差异太多，容易误伤）。
 *
 * ============================================================================
 * BUG-1 修复记录（原实现不可靠，已重写）
 * ============================================================================
 *
 * 原判据：统计「主体词后面出现过的所有单字」，若**一个虚词都没有**，
 *        就判定「主体总是被扩展」= 偷换主题。
 *        虚词白名单 okChars = {的,与,和,及,是,在,有,中,，,。,、,（,(,空格}
 *
 * 为什么不可靠（实测）：
 *   1) 单字不构成词边界证据。「居住权人」「婚姻关系」「遗嘱形式」里的后缀字
 *      （人/关/形）在法条里是合法的复合构词，补白名单永远补不完。
 *   2) **判定结果由候选集合而非语义决定**。实测同一问题「居住权的设立条件」
 *      喂 6 组全部相关的候选：
 *        仅366 → MISS     366+367 → MISS     366+370 → MISS     367+370 → MISS
 *        366+367+368（368含「的」）→ ok       366+369（369含「的」）→ ok
 *      判定直接分裂成两派 —— 决定因素是候选里有没有恰好含「的」的那条，纯噪声。
 *   3) 法条场景尤甚：单条法条只有几十字，候选又只有 4 条，
 *      nexts 集合极小，「恰好没有虚词后缀」的概率极高 → 几乎必然误报。
 *
 * 新判据（词边界）：
 *   原设计意图的原文是「从未出现过主体词**单独成词**的位置」——
 *   「单独成词」是词法问题，不是单字后缀问题。
 *   改为：只要主体词在资料中**至少有一处**具备词边界，就不是「总被扩展」。
 *     - 词边界 = 其后的字是虚词/标点/结尾/另一词的起点
 *     - 真陷阱「计算机→计算机网络」：每处后面都是「网/科/系」实词 → 无边界 → 仍拦截
 *     - 「居住权人」「居住权期限」：法条里同时存在「居住权」「居住权的」
 *       「设立居住权，」等多种接续 → 有边界 → 不误报
 *
 * 不再维护任何白名单，新词零成本。
 */
function phraseMiss(question, texts) {
  const joined = texts.join('\n');
  const han = question.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
  const core = han.replace(/(有哪些|是什么|有哪些内容|是什么内容|的内容|有什么|怎么样|如何)$/g, '');
  if (!core || core.length < 3) return null;

  if (joined.includes(core)) return null;

  // 原始问题里有空格分隔的并列关键词（如「以太网 交换技术」）→ 不做判断
  if (question.trim().split(/\s+/).filter((x) => x.length >= 2).length >= 2) return null;

  // 「X的Y」结构：主体 X 在资料中只以「被扩展」形式出现 → 判定偷换
  const m = core.match(/^([\u4e00-\u9fa5A-Za-z]{2,10})(的|与|和)/);
  if (m) {
    const subject = m[1];
    // 判据：主体词是否「总被扩成另一个概念」（isTopicSwapped 内部处理所有分支）
    if (isTopicSwapped(joined, subject)) return core;
    return null;
  }

  // 无「的」结构的长短语：检查其前半部分是否在资料中总是被扩展
  // 例「计算机发展阶段」→ 取「计算机」，资料里全是「计算机网络」→ 拦截
  if (!m && core.length >= 5) {
    const head = core.slice(0, 3);
    if (joined.includes(head) && isTopicSwapped(joined, head)) {
      const wantNext = core[3];
      const re = new RegExp(escapeRe(head) + '([\\u4e00-\\u9fa5])', 'g');
      const nexts = new Set();
      let mm;
      while ((mm = re.exec(joined)) !== null) nexts.add(mm[1]);
      if (wantNext && !nexts.has(wantNext)) return core;
    }
  }

  return null;
}

/**
 * 主体词是否在资料中「总被扩成另一个概念」（BUG-1 的最终判据）。
 *
 * ============================================================================
 * 判据演进（三版，前两版都不对，记录在此避免重蹈）
 * ============================================================================
 *
 * 第一版（原始实现）：统计主体词后所有单字，若一个虚词都没有（对照 okChars 白名单）
 *   就判「总被扩展」。→ 白名单穷举不完，且判定由候选集合而非语义决定
 *   （同一问题 6 组相关候选，判定分裂成 MISS/ok 两派）。
 *
 * 第二版（我的「词边界」版，**被 analyst 用全库数据推翻**）：
 *   若主体词在资料中有任意一处后接标点/虚词，就认为不是偷换。
 *   → 把**词法判断当成了语义判断**。
 *   反例：「计算机的发展阶段」在法律库里，网络安全法有「促进计算机的应用和发展」，
 *         「计算机」后面接「的」→ 有词边界 → 被判「不拦截」。
 *   但全库查证：「计算机发展」0 条、「计算机技术」0 条、「计算机应用」0 条，
 *         同时含「计算机」+「发展/阶段/演进」只有 1 条且主题无关。
 *         判「没有找到」才是正确的——返回《计算机信息系统安全保护条例》对用户
 *         **比「没找到」更糟**，用户会以为法律对计算机发展阶段有规定。
 *
 * 第三版（当前，analyst 提的判据）：看命中的是不是**同一个复合概念的延伸**
 *   「居住权」→「居住权人」：同一概念（权利主体）   → 不拦
 *   「计算机」→「计算机信息系统」：两个不同概念       → 拦
 *
 * 实现为四条合取（全部满足才判偷换）：
 *   ① 主体词在资料中**没有任何一处独立出现**（后接非汉字）
 *   ② 最高频的实词后缀占比 ≥ 40%（说明「总被接成同一个复合词」）
 *   ③ 该后缀不属于「主体/属性类」字（人/者/关/系/形/式/期/限/权/利…）
 *      —— 术语+这类字是同一概念的另一面，不是新概念
 *   ④ 「主体+后缀」作为整体在资料中出现 ≥3 次（是固定名词短语，不是临时搭配）
 *
 * 实测支持：
 *   「计算机」208 条中「信」后缀 182 条（87%），「计算机信息系统」54 条 → 满足四条
 *   「居住权」9 条，后缀分散（的3/或2/人2/合2/期2/消2），无集中 → 不满足②
 *   「承运人」741/856（87%）但「人」属主体后缀 → 不满足③
 */
function isTopicSwapped(joined, subject) {
  const re = new RegExp(escapeRe(subject) + '([\\u4e00-\\u9fa5])', 'g');
  let m;
  const nexts = new Map();
  let total = 0;
  while ((m = re.exec(joined)) !== null) {
    nexts.set(m[1], (nexts.get(m[1]) || 0) + 1);
    total++;
  }

  // 主体词后面从来没有接汉字 → 分两种情况，不能一律判偷换：
  //   a) 主体词完全没出现 → 确属「主题不在资料里」，判偷换
  //   b) 主体词出现了、但每次都在**结尾/标点**处收尾（如「离婚后…」的「离婚后」
  //      总是出现在句末）→ 这是正常的词边界，**不能**判偷换。
  //
  // 这个区别是「离婚后孩子归谁抚养」误报的根因（BUG-1 残留）：
  //   长短语分支取 head=「离婚后」，资料里「离婚后，父母对于子女仍有抚养…」
  //   的「离婚后」后面紧跟「，」，因此 nexts 为空、total=0，
  //   原实现 `if (!total) return true` 把它当成「主体词完全没出现」而拦截，
  //   但民法典第1084条讲的正是离婚后子女抚养 —— 这是荒谬的误报。
  if (!total) return joined.includes(subject) ? false : true;

  // ① 独立出现（后接非汉字）
  let standalone = 0;
  const re2 = new RegExp(escapeRe(subject) + '([^\\u4e00-\\u9fa5])', 'g');
  while (re2.exec(joined) !== null) standalone++;
  if (standalone > 0) return false;

  const sorted = [...nexts.entries()].sort((a, b) => b[1] - a[1]);
  const [topCh, topN] = sorted[0];
  const concentration = topN / total;

  // ② 后缀必须集中
  if (concentration < 0.4) return false;
  // ③ 后缀不能是主体/属性类字
  if (SCOPE_SUFFIX.has(topCh)) return false;

  // ④ 复合词是固定名词短语
  const compound = subject + topCh;
  const compoundCount = (joined.match(new RegExp(escapeRe(compound), 'g')) || []).length;
  return compoundCount >= 3;
}

/**
 * 主体/属性类后缀字：术语 + 这类字构成「同一概念的某个方面」，
 * 不是另一个概念。例：居住权**人**、婚姻**关**系、遗嘱**形**式、遗嘱**期**限。
 */
const SCOPE_SUFFIX = new Set([
  '人', '者', '方', '关', '系', '形', '式', '条', '款', '项',
  '期', '限', '额', '费', '金', '税', '定', '性', '等', '级',
  '种', '类', '范', '围', '权', '利', '义', '务', '责', '任',
  '的', '与', '和', '及', '或', '为', '是', '在', '有', '中',
  '规', '制', '度', '效', '力', '则', '法', '处', '理', '止',
]);

/**
 * 词边界检测（保留给长短语分支使用）
 *
 * 判断 subject 在 joined 中是否「至少有一处单独成词」。
 *
 * 词边界的定义：subject 之后的那一个字，如果不是「构成实词延续的字」，
 * 就说明 subject 在此处是一个独立的词。
 *
 * 对照实测：
 *   「计算机」在「计算机网络的发展阶段…」里 → 后接「网」→ 无边界
 *   「计算机」在「计算机是…」里             → 后接「是」→ 有边界
 *   「居住权」在「居住权人有权…」里         → 后接「人」→ 无边界
 *   「居住权」在「设立居住权，当事人…」里   → 后接「，」→ 有边界
 *
 * 注意不用「实词表」反向判断，而是用「边界符表」正向判断 ——
 * 边界符是封闭集合（标点、空白、常见虚词），维护成本远低于实词表。
 *
 * ⚠️ 注意：本函数**不再作为主判据**。用它做「X的Y」结构判断是错的
 *   （见 isTopicSwapped 的判据演进说明：把词法判断当成了语义判断）。
 *   现在只在「无『的』结构的长短语」分支里作辅助。
 */
function hasWordBoundary(joined, subject) {
  if (!subject) return false;
  const s = String(joined);
  const re = new RegExp(escapeRe(subject) + '([\\s\\S])', 'g');
  let m;
  while ((m = re.exec(s)) !== null) {
    const next = m[1];
    if (!next) return true;                       // 结尾
    if (BOUNDARY_CHARS.has(next)) return true;    // 后接边界符
  }
  return false;
}

/** 边界符：标点、空白、以及「主体词后面常直接接」的虚词/助词 */
const BOUNDARY_CHARS = new Set([
  '，', '。', '、', '；', '：', '！', '？', '（', '）', '(', ')',
  '「', '」', '『', '』', '《', '》', '"', "'", '“', '”', '‘', '’',
  ' ', '\n', '\t', '…', '—', '-', '/', '·',
  '的', '与', '和', '及', '或', '是', '在', '有', '中', '之', '其',
  '等', '为', '对', '向', '被', '由', '应', '得', '可', '不', '也',
]);

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 判断「主体词 + 后缀」是否属于法律文本里的**合法复合构词**。
 *
 * 背景：即使 hasWordBoundary 返回 false（主体词每处后面都接着实词字），
 * 也可能是合法构词而非偷换主题：
 *   「居住权人」——「人」是主体性后缀
 *   「婚姻关系」——「关系」是关系性后缀
 *   「遗嘱形式」——「形式」是属性性后缀
 * 而真陷阱是：
 *   「计算机网络」——「网络」是**另一个不同的概念**
 *
 * 区分方式：看后缀片段本身是否作为**独立词**在资料中高频出现
 *   「人」「关系」「形式」在法条里大量独立出现 → 合法构词
 *   「网络」在「计算机网络」语境里几乎只作「计算机网络」的一部分 → 可疑
 * 这里采用简洁判据：后缀首字若属于「常见构词后缀字集合」且该字在资料中
 * 独立出现（前后有边界）≥2 次，视为合法构词。
 */
function isLegalCompound(joined, subject) {
  const re = new RegExp(escapeRe(subject) + '([\\u4e00-\\u9fa5])', 'g');
  let m;
  const suffixes = new Set();
  while ((m = re.exec(joined)) !== null) suffixes.add(m[1]);
  if (!suffixes.size) return false;

  for (const ch of suffixes) {
    if (!LEGAL_SUFFIX_CHARS.has(ch)) continue;
    // 该后缀字在资料中作为独立成分出现的次数
    let count = 0;
    const re2 = new RegExp(ch, 'g');
    let m2;
    while ((m2 = re2.exec(joined)) !== null) {
      count++;
      if (count >= 2) return true;
    }
  }
  return false;
}

/**
 * 法律文本常见构词后缀首字。
 * 这些字紧跟在术语后面构成合法复合词（术语+主体/属性/关系），不是偷换主题。
 * 例：居住权**人**、婚姻**关**系、遗嘱**形**式、合同**条**款、股东**会**
 */
const LEGAL_SUFFIX_CHARS = new Set([
  '人', '者', '方', '关', '形', '条', '款', '项', '制', '权', '利',
  '会', '书', '期', '限', '额', '费', '金', '税', '罪', '罚',
  '定', '性', '等', '级', '种', '类', '范', '围',
]);

/* ---------------- 法律库 ---------------- */

const LAWS_DIR = path.join(DATA_DIR, 'laws');
const LAWS_META = path.join(LAWS_DIR, '_meta.json');

// 法律库更新状态（供前端轮询）
const crawlState = {
  running: false, done: 0, total: 0, ok: 0, fail: 0,
  current: '', phase: '', error: null, log: [],
  startedAt: null, finishedAt: null,
};

function readLawsMeta() {
  try { return JSON.parse(fs.readFileSync(LAWS_META, 'utf8')); }
  catch { return { laws: {} }; }
}

/**
 * 算出台阶真实的时效性。
 *
 * 官方 sxx 字段不可靠（实测：宪法 1982 原版、5 个修正案全标成 3），
 * 所以按日期 + 版本关系推算：
 *   1. 施行日期在未来 → 尚未生效
 *   2. 存在同名（去掉「（XXXX年…）」后缀后）更新的版本 → 已被修订
 *   3. 其它 → 有效
 *
 * @param {object} law 单部法规
 * @param {object[]} allLaws 全部法规（用于比较版本新旧）
 */
function resolveValidity(law, allLaws) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // 1) 未来才施行
  if (law.sxrq) {
    const d = new Date(law.sxrq + 'T00:00:00');
    if (!isNaN(d.getTime()) && d > today) return '尚未生效';
  }

  // 2) 有更新的同名版本
  if (Array.isArray(allLaws) && allLaws.length) {
    const base = (t) => String(t || '')
      .replace(/（[^）]*）/g, '')      // 去掉（2018年修正文本）这类括号后缀
      .replace(/\([^)]*\)/g, '')
      .trim();
    const myBase = base(law.title);
    const myDate = law.gbrq || law.sxrq || '';

    if (myBase && myDate) {
      const newer = allLaws.find((o) => {
        if (o.bbbs === law.bbbs) return false;
        if (base(o.title) !== myBase) return false;
        const od = o.gbrq || o.sxrq || '';
        return od && od > myDate;
      });
      if (newer) return '已被修订';
    }
  }

  // 3) sxx=2 官方标记为已修改
  if (Number(law.sxx) === 2) return '已修改';

  return '有效';
}

/** 法律库概览：分组统计 + 法规清单 */
function lawLibraryOverview() {
  const meta = readLawsMeta();
  const laws = [];

  // 按官方分类树的顺序排列分组，而不是拼音
  const GROUP_ORDER = ['宪法', '法律', '行政法规', '部门规章', '监察法规', '地方法规', '司法解释'];
  const SUB_ORDER = {
    '法律': ['宪法相关法', '民法商法', '行政法', '经济法', '社会法', '生态环境法',
             '刑法', '诉讼与非诉讼程序法', '其他法律', '法律解释', '修正案', '修改、废止的决定',
             '有关法律问题和重大问题的决定'],
    '行政法规': ['行政法规', '修改、废止的决定'],
    '司法解释': ['高法司法解释', '高检司法解释', '联合发布司法解释', '修改、废止的决定'],
  };
  const gIdx = (n) => {
    const i = GROUP_ORDER.indexOf(n);
    return i < 0 ? 99 : i;
  };
  const sIdx = (g, s) => {
    const arr = SUB_ORDER[g] || [];
    const i = arr.indexOf(s);
    return i < 0 ? 99 : i;
  };

  for (const [bbbs, m] of Object.entries(meta.laws || {})) {
    laws.push({
      bbbs,
      title: m.title,
      gbrq: m.gbrq || '',
      group: m.group || '未分类',
      subgroup: m.subgroup || '',
      articleCount: m.articleCount || 0,
    });
  }

  // 统一算一遍时效性（需要全量列表才能比较版本新旧）
  for (const l of laws) {
    l.validity = resolveValidity(l, laws);
  }

  laws.sort((a, b) => {
    const gd = gIdx(a.group) - gIdx(b.group);
    if (gd) return gd;
    if (a.group !== b.group) return a.group.localeCompare(b.group, 'zh');
    const sd = sIdx(a.group, a.subgroup) - sIdx(b.group, b.subgroup);
    if (sd) return sd;
    // 同组内按公布日期倒序（新的在前）
    return (b.gbrq || '').localeCompare(a.gbrq || '');
  });

  // 分组树（保持 laws 的排序顺序）
  const tree = new Map();
  for (const l of laws) {
    if (!tree.has(l.group)) tree.set(l.group, new Map());
    const subs = tree.get(l.group);
    if (!subs.has(l.subgroup)) subs.set(l.subgroup, []);
    subs.get(l.subgroup).push(l.bbbs);
  }

  const groups = [...tree.entries()].map(([name, subs]) => ({
    name,
    count: [...subs.values()].reduce((s, arr) => s + arr.length, 0),
    subgroups: [...subs.entries()].map(([sn, arr]) => ({ name: sn, count: arr.length })),
  }));

  return { total: laws.length, updatedAt: meta.updatedAt || null, groups, laws };
}

/** 读取单部法规完整内容 */
function loadLaw(bbbs) {
  if (!/^[A-Za-z0-9]+$/.test(String(bbbs))) return null;
  try { return JSON.parse(fs.readFileSync(path.join(LAWS_DIR, `${bbbs}.json`), 'utf8')); }
  catch { return null; }
}

/** 全库搜索条文，结果带 anchor 供前端跳转 */
function searchLaws(query, { limit = 50, group = '' } = {}) {
  const q = String(query || '').trim();
  if (!q) return { query: '', total: 0, results: [] };

  const meta = readLawsMeta();
  const entries = Object.entries(meta.laws || {});
  const results = [];

  // 1) 标题命中
  for (const [bbbs, m] of entries) {
    if (group && m.group !== group) continue;
    if ((m.title || '').includes(q)) {
      results.push({
        bbbs, title: m.title, group: m.group, subgroup: m.subgroup, gbrq: m.gbrq,
        hitType: 'title', anchor: '', preview: '',
      });
    }
  }

  // 2) 条文命中（逐部读正文，每部最多 5 条）
  if (q.length >= 2) {
    for (const [bbbs, m] of entries) {
      if (results.length >= limit) break;
      if (group && m.group !== group) continue;

      const law = loadLaw(bbbs);
      if (!law || !Array.isArray(law.blocks)) continue;

      let hits = 0;
      for (const b of law.blocks) {
        if (b.type !== 'article' || !b.text) continue;
        const idx = b.text.indexOf(q);
        if (idx < 0) continue;

        const s = Math.max(0, idx - 25);
        const e = Math.min(b.text.length, idx + q.length + 45);
        results.push({
          bbbs, title: m.title, group: m.group, subgroup: m.subgroup, gbrq: m.gbrq,
          hitType: 'article',
          articleNo: b.no,
          anchor: b.id,
          preview: (s > 0 ? '…' : '') + b.text.slice(s, e) + (e < b.text.length ? '…' : ''),
        });

        if (++hits >= 5 || results.length >= limit) break;
      }
    }
  }

  return { query: q, total: results.length, results };
}

/**
 * 在法律库里检索，把命中的条文转成 sources 格式（供问答使用）。
 *
 * @param {string} question 用户问题
 * @param {boolean} autoRoute 是否按问题里提到的法规名限定范围
 * @param {number} topK 最多返回几条
 */

/* ============================================================
   法律库检索
   ============================================================

   设计目标：用户问一个法律问题，返回最可能对的那 4 条法条。

   核心难点：法规库有 766 部、上万条，字面匹配会严重跑偏。
   例如问「诉讼时效」，竞品方案会返回：
     - 证券市场虚假陈述规定第五条（因为长，包含"诉讼时效"）
     - 拍卖法第六十一条
   而我们应当返回：民法典第一百八十八条（三年，核心规定）

   算法分四步：
     1. 语料预处理：摊平全部条文，算 IDF
     2. 查询理解：分词、同义词扩展、意图识别
     3. 打分：
        - 完整词命中（高权重）
        - 二元组覆盖率（召回）
        - 术语定义条识别（关键）
        - 效力层级加权
        - 长度归一（防长条文霸榜）
     4. 选取：同法规最多 2 条
   ============================================================ */

/** 法规效力层级权重 */
const TIER_WEIGHT = {
  '宪法': 1.15,
  '法律': 1.00,
  '行政法规': 0.85,
  '监察法规': 0.85,
  '司法解释': 0.78,
  '地方法规': 0.60,
};

/**
 * 口语 → 法律术语 的同义映射。
 * 用户不会说「诉讼时效期间自权利人知道…」，所以必须扩展。
 */
const DOMAIN_SYNONYMS = {
  '冷静期': ['离婚', '三十日', '撤回'],
  '婚姻冷静期': ['离婚', '三十日', '撤回'],
  '离婚冷静期': ['离婚', '三十日', '撤回'],
  '违约金': ['违约金', '损失', '过分高于'],
  '定金': ['定金', '双倍返还'],
  '诉讼时效': ['诉讼时效', '期间'],
  '构成要件': ['过错', '损害', '因果关系', '承担'],
  '精神损害': ['精神损害', '赔偿'],
  '不可抗力': ['不可抗力', '不能预见', '不能避免'],
  '格式条款': ['格式条款', '提示', '说明'],
  '正当防卫': ['正当防卫', '不法侵害'],
  '紧急避险': ['紧急避险', '危险'],
  '善意取得': ['善意', '取得', '无权处分'],
  '表见代理': ['表见代理', '有理由相信'],
  '高空抛物': ['抛掷物', '坠落物', '高空'],
  '个人信息': ['个人信息', '处理'],
  '遗产继承': ['继承', '遗产'],
  '劳动合同解除': ['解除劳动合同', '经济补偿'],
  '工伤': ['工伤', '工伤保险'],
};

const STOP_WORDS = new Set([
  '什么', '哪些', '如何', '怎样', '怎么', '为什么', '是否', '可以', '应当',
  '有关', '关于', '规定', '内容', '包括', '问题', '请问', '一下',
]);

/* ---------------- 查询理解 ---------------- */

/** 分词：完整词 + 二元组 */
function analyzeQuery(q) {
  const raw = String(q || '').trim();
  const segs = raw.split(/[\s,，。？?！!、；;：:（）()【】\[\]「」'"“”]+/).filter(Boolean);

  const full = [];
  const bigrams = [];

  for (const seg of segs) {
    const han = seg.replace(/[^\u4e00-\u9fa5A-Za-z0-9]/g, '');
    if (han.length < 2 || STOP_WORDS.has(han)) continue;

    full.push(han);
    for (let i = 0; i + 2 <= han.length; i++) {
      const g = han.slice(i, i + 2);
      if (!STOP_WORDS.has(g)) bigrams.push(g);
    }
  }

  // 同义词扩展
  const expanded = new Set();
  for (const [k, terms] of Object.entries(DOMAIN_SYNONYMS)) {
    if (raw.includes(k)) terms.forEach((t) => expanded.add(t));
  }
  const extra = [...expanded].filter((t) => !full.some((f) => f.includes(t)));

  return {
    raw,
    full: [...new Set(full)],
    bigrams: [...new Set(bigrams)],
    extra,
    domains: detectDomains(raw),
    wantsDefinition: /构成要件|要件|条件|标准|概念|是指|意思/.test(raw),
    wantsEnumeration: /有哪些|包括|几种|哪些|分类/.test(raw),
    // 问「几年」「多长时间」「多久」→ 要的是期间规定条款
    wantsDuration: /几年|多少年|多长时间|多久|期限|期间|时效|几年内/.test(raw),
  };
}


/* ---------------- 领域识别 ---------------- */

/**
 * 返回该问题涉及的领域列表。
 */
/**
 * 法规与领域的匹配度。
 * 返回 1.0（无关）~ 1.5（高度相关）
 */
function domainAffinity(lawTitle, domains) {
  if (!domains.length) return 1.0;
  const title = String(lawTitle || '');

  let best = 1.0;
  for (let i = 0; i < Math.min(2, domains.length); i++) {
    const d = domains[i];
    for (const lawName of d.laws) {
      if (title.includes(lawName)) {
        // 排名越靠前的领域，加成越高
        const bonus = i === 0 ? 1.45 : 1.2;
        best = Math.max(best, bonus);
      }
    }
  }
  return best;
}

/* ---------------- 术语定义条定位 ---------------- */

/**
 * 找出每个查询词在**权威法规**中的「定义条」。
 *
 * 判据：
 *   1. 该法规含这个词
 *   2. 在该法规里，这个词首次出现在这条
 *   3. 该法规效力足够高（跳过司法解释、地方性法规）
 *
 * 返回 Set<"bbbs:blockId">
 */
/* ---------------- 主检索 ---------------- */


/* ---------------- 法律库检索：BM25 + RRF + 重排 ---------------- */

let lawIndex = { at: 0, bm25: null, docs: null };

const CORPUS_TTL = 10 * 60 * 1000;

/** 构建 BM25 索引（缓存 10 分钟） */
function getLawIndex() {
  const now = Date.now();
  if (lawIndex.bm25 && now - lawIndex.at < CORPUS_TTL) return lawIndex;

  const meta = readLawsMeta();
  const docs = [];

  for (const [bbbs, m] of Object.entries(meta.laws || {})) {
    const law = loadLaw(bbbs);
    if (!law || !Array.isArray(law.blocks)) continue;

    // 每部法规算一次结构锚点（章/节/章首条），随索引缓存。
    // 精排依赖这个信息判断「这条是不是所在章节的第一条」——
    // 法律文本的章名往往就是主题词（民法典第9章就叫「诉讼时效」），
    // 这是免费的主题标注，比字面相似度可靠。
    const struct = buildLawStructure(law);

    for (const b of law.blocks) {
      if (b.type !== 'article' || !b.text) continue;

      // 检索用文本：条号 + 正文（条号也参与匹配，便于「第188条」这类查询）
      // 法规数据有三种格式并存，正文位置不同：
      //   1. paragraphs[]  —— 从官方 docx 解析的（最新）
      //   2. content       —— 从 GitHub LawRefBook 导入的（占 40.3%！）
      //   3. text          —— 少数老数据
      // 只读 paragraphs/text 会导致 2.8 万条条例文在索引里只剩个条号，完全不可检索。
      let body;
      if (Array.isArray(b.paragraphs) && b.paragraphs.length) {
        body = b.paragraphs.join('\n');
      } else if (b.content && String(b.content).trim().length > 0) {
        body = String(b.content).trim();
      } else {
        body = String(b.text || '').replace(/^第[一二三四五六七八九十百千零〇\d]+条\s*/, '').trim();
      }

      // 上下文标头注入（移植自 Teeeen/legal_rag 的 add_contextual_header）
      //
      // 原项目说明：一段「当事人应当按照约定…」的文本脱离了
      // 「这是民法典第595条」的归属，检索时无法捕捉其法律地位。
      // 在正文前注入 [法律名称 | 章节 | 条号] 让索引「看到」归属信息。
      //
      // 原方案用 LLM 为每个 chunk 生成上下文（Anthropic Contextual Retrieval），
      // 但那需要 288 部文档 5-15 美元。我们利用法规已有的结构化元数据
      // 零成本构建同样效果的标头 —— 这也是原项目注明的「零 LLM 成本」变体。
      // 上下文标头默认**关闭**。
      //
      // 曾按 Teeeen/legal_rag 的 add_contextual_header 移植过：
      // 在条文前拼 [法律名称: X | 章节: Y | 条号: Z]。
      // 但 ab-header.mjs 实测（69,694 条语料、33 条评测集）：
      //   不带标头 Top1 15.2% / Top3 33.3%
      //   带标头   Top1 12.1% / Top3 36.4%
      // Top1 反而降 1 条，Top3 只涨 1 条 —— 统计上无意义。
      //
      // 原因推测：标头里反复出现「法律名称」「章节」「条号」这些词，
      // 在所有条文里都一样，IDF 趋近 0，既不能区分文档又稀释了正文权重。
      // 原项目用 LLM 生成的是**针对该 chunk 的内容描述**（不是固定模板），
      // 这才是有效信号；固定模板的标头达不到同样效果。
      //
      // 需要时可用 LAWB_HEADER=1 开启，便于将来接入 LLM 生成的动态上下文。
      const useHeader = process.env.LAWB_HEADER === '1';
      let header = '';
      if (useHeader) {
        const chapterLabel = findChapterLabel(law, b);
        const headerParts = [];
        if (m.title) headerParts.push(`法律名称: ${m.title.replace(/^中华人民共和国/, '')}`);
        if (chapterLabel) headerParts.push(`章节: ${chapterLabel}`);
        if (b.no) headerParts.push(`条号: ${b.no}`);
        header = headerParts.length ? `[${headerParts.join(' | ')}]\n` : '';
      }

      docs.push({
        id: `${bbbs}:${b.id}`,
        // text 用于检索（含标头），body 用于展示（不含标头）
        text: `${header}${b.no} ${body}`,
        bbbs,
        meta: m,
        block: b,
        blockId: b.id,
        title: m.title,
        grp: m.group,
        no: b.no,
        noNum: b.noNum || 0,
        body,
        law,
        // 精排用的结构信号
        chapter: (struct.get(b.id) || {}).chapter || '',
        section: (struct.get(b.id) || {}).section || '',
        scopeFirst: !!(struct.get(b.id) || {}).scopeFirst,
        sectionFirst: !!(struct.get(b.id) || {}).sectionFirst,
      });
    }
  }

  const bm25 = new BM25Index(docs.map((d) => ({ id: d.id, text: d.text })));
  lawIndex = { at: now, bm25, docs };
  return lawIndex;
}

/**
 * 找出某条文所属的章节标题。
 *
 * blocks 是按顺序排列的，从当前条文往前找最近的 chapter/section/part。
 * 拼成「第九章 诉讼时效」这样的路径，供上下文标头使用。
 */
function findChapterLabel(law, block) {
  if (!law || !Array.isArray(law.blocks)) return '';
  const idx = law.blocks.findIndex((x) => x.id === block.id);
  if (idx < 0) return '';

  let section = '';
  let chapter = '';

  // 从本条往前找，遇到最近的「章」就停 —— 章的边界意味着上一章结束，
  // 再往前找到的「节」属于上一章，不能混进来。
  // （之前不设边界，「第九章 诉讼时效」被错标成上一章的「第三节 代理终止」）
  for (let i = idx - 1; i >= 0; i--) {
    const t = law.blocks[i].type;
    const label = law.blocks[i].label || '';
    if (t === 'chapter') { chapter = label; break; }
    if (t === 'section' && !section) section = label;
    if (t === 'part' || t === 'subpart') break;
  }

  // 只保留最有信息量的两级：章 + 节
  const parts = [chapter, section].filter(Boolean);
  return parts.join(' ');
}

/**
 * 领域识别：判断问题属于哪个法律领域。
 * 用于给相关法规加分，排除跨领域干扰。
 */
// 领域规则：问题关键词 → 应优先匹配的法规。
//
// 注意 laws 数组：民法典施行后，物权法/合同法/侵权责任法/婚姻法/继承法 均已废止，
// 不再作为「该领域的应匹配法规」。原先「物权: [民法典, 物权法]」这类写法会让
// 废止法律拿到 1.5 倍领域加成，与别处的 0.55 降权互相抵消（BUG-3）。
// 移除后每个领域仍能匹配到民法典，不会失效。
const DOMAIN_RULES = [
  { name: '物权', kws: ['善意取得', '物权', '所有权', '抵押权', '质权', '留置权', '占有', '相邻关系', '登记'], laws: ['民法典'] },
  { name: '合同', kws: ['合同', '违约', '履行', '解除', '撤销', '定金', '违约金', '不可抗力', '格式条款'], laws: ['民法典'] },
  { name: '侵权', kws: ['侵权', '损害', '过错', '因果关系', '赔偿责任', '人身伤害'], laws: ['民法典'] },
  { name: '婚姻', kws: ['离婚', '结婚', '婚姻', '抚养', '赡养', '继承', '遗嘱', '夫妻', '冷静期'], laws: ['民法典'] },
  { name: '诉讼', kws: ['诉讼时效', '举证', '管辖', '上诉', '再审', '起诉', '被告', '原告'], laws: ['民事诉讼法', '刑事诉讼法', '行政诉讼法', '民法典'] },
  { name: '劳动', kws: ['劳动合同', '工伤', '工资', '加班', '经济补偿', '竞业限制'], laws: ['劳动合同法', '劳动法', '工伤保险条例'] },
  { name: '公司', kws: ['公司', '股东', '注册资本', '股权', '董事会', '清算', '破产'], laws: ['公司法', '企业破产法'] },
  { name: '知产', kws: ['专利', '商标', '著作权', '版权', '发明'], laws: ['专利法', '商标法', '著作权法'] },
  { name: '行政', kws: ['行政处罚', '行政许可', '行政强制', '行政复议', '行政诉讼'], laws: ['行政处罚法', '行政许可法', '行政强制法', '行政诉讼法'] },
];

function detectDomains(q) {
  const out = [];
  for (const r of DOMAIN_RULES) {
    let s = 0;
    for (const k of r.kws) if (q.includes(k)) s += k.length;
    if (s > 0) out.push({ ...r, score: s });
  }
  return out.sort((a, b) => b.score - a.score);
}

/**
 * 民法典 2021-01-01 施行后被废止/取代的法律（已被法典吸收）。
 *
 * 提升为模块级常量（原先定义在 searchLawSources 函数体内部），
 * 因为 domainBoost 也需要它 —— 两处判据必须共用同一份，否则会漂移。
 *
 * 后三部（涉外经济合同法/技术合同法/经济合同法）是本次补入的：
 * 它们 1999 年《合同法》施行时即已废止，原先漏在列表外。
 */
const OBSOLETE = ['合同法', '物权法', '侵权责任法', '婚姻法', '继承法',
  '民法总则', '担保法', '民法通则', '收养法',
  '涉外经济合同法', '技术合同法', '经济合同法'];

/**
 * 判断一部法规是否已被废止。
 *
 * ⚠️ 不能用 title.includes(o) 做判据：
 *   '中华人民共和国劳动合同法'.includes('合同法') === true
 *   《劳动合同法》2008 年施行、2012 年修订，是**现行有效**法律，
 *   但名字里含「合同法」三个字，用子串匹配会被误判成废止法而扣 0.55 分。
 *   全库扫描发现这类子串误伤共 19 条，真正受影响且未受豁免保护的正是
 *   《劳动合同法》和《劳动合同法实施条例》两条。
 *
 * 判据：
 *   1) 司法解释/意见/通知/批复/规定类 → 一律不算废止
 *      （《关于适用〈物权法〉若干问题的解释（一）》等仍可能有效，不能因
 *        标题含旧法名就丢加成）
 *   2) 其余去掉「中华人民共和国」前缀与括号后缀后，**精确相等**才算废止法
 */
function isObsoleteLaw(title) {
  const t = String(title || '');
  if (/解释|意见|通知|批复|规定|决定/.test(t)) return false;
  const short = t.replace(/^中华人民共和国/, '').replace(/[（(][^）)]*[）)]/g, '').trim();
  return OBSOLETE.includes(short);
}

function domainBoost(title, domains) {
  if (!domains.length) return 1.0;
  // 已废止的法律不享受领域加成。
  //
  // 病因（BUG-3）：旧法已在别处被 OBSOLETE 降权 0.55，但 domainBoost 仍给 1.5 倍，
  //   两者相乘 0.55×1.5=0.825，而民法典 1.0×1.0=1.0 —— 看似民法典领先，
  //   但旧法条文更短、领域词更密，BM25 原始分更高，最终仍压过民法典。
  //   实测：留置权→物权法230（应民法典447）、抵押权→物权法179（应民法典394）。
  if (isObsoleteLaw(title)) return 1.0;
  const t = String(title || '');
  let best = 1.0;
  for (let i = 0; i < Math.min(2, domains.length); i++) {
    for (const ln of domains[i].laws) {
      if (t.includes(ln)) best = Math.max(best, i === 0 ? 1.5 : 1.2);
    }
  }
  return best;
}

/** 效力层级 */
const TIER = { '宪法': 1.15, '法律': 1.0, '行政法规': 0.86, '监察法规': 0.85, '司法解释': 0.80, '地方法规': 0.62 };

/**
 * 语义边界检查：判断条文正文是否「真正」命中了查询词。
 *
 * 背景（诊断结论）：
 *   BM25 用二元组切词，二元组没有语义边界概念。
 *   「正当」在「反**不正当**竞争」里只是子串，却被切成独立 token，
 *   于是「反不正当竞争法」29 条里有 28 条命中；「居住」命中「居住**地**」同理。
 *
 * 判据演进（两版，第一版误杀了正确条文，记录在此避免重蹈）：
 *
 *   第一版（已废弃）：短查询要求整词命中。
 *     → 误杀「婚姻冷静期」→第1077条（原文没有「冷静期」三字，只有「婚姻登记机关」）
 *     → 误杀「侵权责任的构成要件」→第1165条（原文只有「侵权责任」，没有「构成要件」）
 *     实测二元组覆盖率反而分不开：1077 是 25%（低于噪声的 50%），
 *     1165 和噪声 1248 都是 38%。**放宽阈值会把噪声重新放进来。**
 *
 *   第二版（当前）：只识别**子串陷阱**，不做整词硬性要求。
 *     子串陷阱 = 查询的某个词/二元组，在正文中「被一个更长的不同词包住」。
 *       「正当」 → 被「不正当」包住（前插「不」）     ← 陷阱
 *       「居住」 → 被「居住地」包住（后接「地」）      ← 陷阱
 *       「婚姻」 → 正常词，「婚姻登记机关」是合法复合词 ← 不是陷阱
 *       「侵权」 → 正常词，「侵权责任」是合法复合词     ← 不是陷阱
 *     判据：若正文对该二元组的**全部**出现形式都是「被包住」，且不存在任何
 *       「未被包住」的出现，才判为噪声。
 *
 * 这样既滤掉「正当→不正当竞争」「居住→居住地」，又保留
 * 「婚姻→婚姻登记机关」「侵权→侵权责任」这类合法的术语扩展。
 */
function hasSemanticHit(query, doc) {
  const q = String(query || '').replace(/\s+/g, '');
  if (!q) return true;
  const body = String(doc?.body || '');
  if (!body) return false;

  // 豁免 1：章/节名与查询词互为包含（章名即主题，最强语义信号）
  //   完全相等：「居住权」vs 第十四章「居住权」
  //   章名含查询核心词：「婚姻冷静期」的核心词「婚姻」∈ 第四章「离婚」？否。
  //     但第1077条所在章是「离婚」，正文含「婚姻登记机关」，
  //     由下面豁免 3 的术语「婚姻」兜住。
  const strip = (s) => String(s || '').replace(/^第[一二三四五六七八九十百千零〇\d]+[章节编]\s*/, '').replace(/\s+/g, '');
  const chap = strip(doc?.chapter);
  const sect = strip(doc?.section);
  if ((chap && chap === q) || (sect && sect === q)) return true;
  if (chap && chopStop(q).some((t) => t.length >= 2 && chap.includes(t))) return true;

  // 豁免 2：正文含完整查询词
  if (body.includes(q)) return true;

  // 豁免 3：查询的核心术语在正文中有「干净出现」
  //   「婚姻冷静期」→ 术语「婚姻」→ 正文「婚姻登记机关」干净出现 → 通过
  //   「侵权责任的构成要件」→ 术语「侵权责任」→ 正文「侵权责任」→ 通过
  //   「无因管理」→ 正文「管理人/管理事务」→ 通过
  //   噪声「反不正当竞争法」→ 术语「正当」「防卫」都只以「不正当」「防卫勤务」出现 → 拦
  for (const t of chopStop(q)) {
    if (isCleanOccurrence(body, t)) return true;
  }

  // 兜底：没有任何术语干净出现 → 视为二元组噪声
  return false;
}

/** 把查询切成候选术语（去掉疑问尾巴和虚词） */
function chopStop(q) {
  const core = String(q || '').replace(/(有哪些|是什么|有哪些内容|是什么内容|的内容|有什么|怎么样|如何)$/g, '');
  const STOP = /[的了是与和及或在有之其等以并于对为]/;
  const out = [];
  for (const s of core.split(STOP)) if (s.length >= 2) out.push(s);
  // 长片段再拆成 2-4 字子串，保证「婚姻冷静期」能给出「婚姻」「冷静期」
  for (const s of [...out]) {
    if (s.length > 4) for (let i = 0; i + 2 <= s.length; i += 2) out.push(s.slice(i, i + 2));
  }
  return [...new Set(out)];
}

/**
 * 判断 term 在 body 中是否存在「干净出现」。
 *
 * 干净出现 = 至少有一处出现，其两侧不被「构成另一个词」的字包住。
 * 用于区分：
 *   「居住」在「居住权人」中  ← 干净（居住权 是合法复合词）
 *   「居住」在「居住地」中    ← 不干净（居住地 是另一个词）
 *   「正当」在「正当防卫」中  ← 干净
 *   「正当」在「不正当」中    ← 不干净
 *
 * 判定方式：看每次出现的前一个字和后一个字。
 *   前接字若使 term 成为更大的专有词的一部分（如「不+正当」），记为不干净。
 *   这里采用保守策略：只要存在**任意一处**前后都不是「明显构词前缀」的出现，
 *   就算干净出现。构词前缀取常见否定/修饰字：「不」「非」「无」「反」。
 */
function isCleanOccurrence(body, term) {
  if (!term || !body.includes(term)) return false;
  // 只拦「否定/反义前缀」这一类真正的子串陷阱：
  //   「不」+「正当」 → 不正当   ← 语义翻转，必须拦
  //   不拦后接字：「居住地」「婚姻登记机关」都是合法的术语扩展，
  //   拦了会把「婚姻冷静期→第1077条（婚姻登记机关）」误杀（实测踩过）。
  const BAD_PREFIX = '不非无反差伪';
  let from = 0;
  while (true) {
    const i = body.indexOf(term, from);
    if (i < 0) break;
    const prev = i > 0 ? body[i - 1] : '';
    // 「不正当」：term=正当 前接「不」→ 不是干净的「正当」
    const badPrev = prev && BAD_PREFIX.includes(prev);
    if (!badPrev) return true;
    from = i + 1;
  }
  return false;
}

/**
 * 主检索
 *
 * 流程（参考开源实测结论）：
 *   1. BM25 召回 top 50       ← 法律文本的主力
 *   2. 普通查询词二次召回     ← 兜住 BM25 分词失误
 *   3. RRF 融合
 *   4. 轻量重排
 *   5. 领域 + 效力 + 定义条加权
 *   6. 选取
 */
function searchLawSources(question, autoRoute, topK = 4) {
  const { bm25, docs } = getLawIndex();
  if (!docs.length) return [];

  const rawQ = String(question || '').trim();
  if (!rawQ) return [];

  // 术语规范化（移植自 Teeeen/legal_rag）：把「打人」「酒驾」「老赖」这类
  // 口语换成条文里实际使用的「故意伤害」「危险驾驶」「失信被执行人」。
  // 原始问题和规范化后的都参与检索，用 RRF 融合两路结果。
  const q = normalizeLegalTerms(rawQ);

  const domains = detectDomains(q);

  // ---- 1) BM25 召回 ----
  //
  // 分两路召回再 RRF 融合，因为单路召回会被司法解释淹没：
  // 司法解释的标题常常直接含查询词（《关于审理民事案件适用诉讼时效制度
  // 若干问题的规定》），条文粒度细、数量多（551 部），BM25 会把它们刷满前 20。
  // 实测「诉讼时效」的前 20 名里有 16 条是司法解释，
  // 真正的核心法条（民法典第188条）排第 53 位，直接出局。
  //
  //   A 路：全库 top 20（保持原有行为）
  //   B 路：法律/宪法层级 top 20（保证核心法条有机会进场）
  // ---- 1.0) 同义词表（同时服务 1.5 扩展召回 和 C 路语义要素加权） ----
  const SYNONYMS = {
    '冷静期': ['离婚', '三十日', '撤回'],
    '婚姻冷静期': ['离婚', '三十日', '撤回'],
    '离婚冷静期': ['离婚', '三十日', '撤回'],
    '构成要件': ['过错', '损害', '因果关系', '承担侵权责任'],
    '侵权责任': ['侵权', '过错', '损害'],
    '违约金': ['违约金', '过分高于', '损失'],
    '精神损害': ['精神损害', '赔偿'],
    '不可抗力': ['不可抗力', '不能预见', '不能避免'],
    '格式条款': ['格式条款', '提示', '说明'],
    '善意取得': ['善意', '无权处分', '取得'],
    '表见代理': ['表见代理', '有理由相信'],
    '高空抛物': ['抛掷物品', '坠落', '建筑物'],
    '高空坠物': ['坠落', '抛掷物品'],
    '抛物': ['抛掷物品', '坠落'],
  };

  const bm25Hits = bm25.search(q, 20);
  const widen = bm25.search(q, 300);
  const bm25Core = widen.filter((h) => {
    const g = docs[h.idx]?.grp;
    if (g !== '法律' && g !== '宪法') return false;
    // ★ B 路必须过「语义边界」检查，否则会灌进大量二元组噪声。
    //
    // 为什么需要这一步（实测诊断）：
    //   原先只按层级筛，从 top300 里挑「法律/宪法」层级的 20 条。
    //   但「社区矫正法」「澳门特别行政区基本法」「防震减灾法」「香港驻军法」
    //   「反不正当竞争法」全都是「法律」层级，只要在 top300 里就能进场。
    //   43/43 查询全部出现跨法规污染，正是这条路径的必然结果。
    //
    // 机制（analyst 的表述最准确）：二元组没有语义边界。
    //   「正当」在「反不正当竞争」里只是子串，却被切成独立 token，
    //   于是任何含这两个字的条文都会命中。
    //   「遗产」→「非物质文化**遗产**」同理：完整词但语义完全不同。
    //
    // 判据实测（对 analyst 报的污染源逐条验过）：
    //   噪声源       社区矫正法17 / 澳门基本法24 / 反不正当竞争法16 /
    //                香港驻军法5 / 防震减灾法75 / 红十字会法11
    //                → 含完整查询词的条数为 0（只有二元组）
    //   真相关       人民警察使用武器和警械的规定 第一条（含完整「正当防卫」）
    //                突发事件应对法 第一百零一条（含完整「紧急避险」）
    //                → 含完整查询词，必须保留
    //   因此「是否含完整查询词」能把两者 100% 分开。
    return hasSemanticHit(q, docs[h.idx]);
  }).slice(0, 20);

  //   C 路：法律/宪法层级 + **术语整词命中优先** top 10
  //
  // 解决 BUG-4（侵权责任的构成要件 → 误答 1248 饲养动物/1241 遗失抛弃动物）。
  //
  // 病因实测：正确答案民法典第1165条（过错责任一般条款）在 BM25 里排第 38 名，
  //   A 路（全库 top20）进不去；
  //   B 路取「法律层级 top20」时，前 20 名被司法解释占满
  //   （检察院刑事诉讼规则 404/368、寻衅滋事解释、环境侵权解释…），1165 仍进不去。
  //   第1165条正文只有「行为人因过错侵害他人民事权益造成损害的…」，
  //   压根不含「构成要件」四字，所以在纯字面打分里天然吃亏。
  //
  // C 路的思路：既然「含完整查询术语」是最高置信度的相关性信号
  //   （B 路已用同一判据把噪声 100% 过滤干净），
  //   那就把「法律层级 + 术语命中」的候选**单独排一路**，保证它们不被司法解释淹没。
  //
  // 关键细节：判据不能用「含完整查询词」——「侵权责任的构成要件」这 9 个字
  //   在全库命中 0 条（法条不会这么写）。要退到**核心术语**：
  //   chopStop() 切出「侵权责任」，第1165条正文「…承担侵权责任」含之 → 进 C 路。
  //   这正是 BUG-4 的关键：1165 不含「构成要件」，但含「侵权责任」。
  //
  // 排序不能沿用 BM25 原始顺序，也不能只按「命中术语长度」：
  //   实测「侵权责任的构成要件」里「法律层级+过语义检查」的候选有 108 条，
  //   其中 100+ 条都含「侵权责任」，termScore 全部相同（16），
  //   排序退化成 BM25 原始顺序，第1165条排第 15 位被 slice 截掉。
  //
  // 关键：「侵权责任」是**过泛**的术语，区分不了「一般条款」和「具体情形」。
  //   真正有区分力的是把查询的语义要素落到正文上：
  //     构成要件 → 过错 + 损害 + 承担侵权责任（与 SYNONYMS 表同一映射）
  //   第1165条「行为人因过错侵害他人民事权益造成损害的，应当承担侵权责任」
  //   三个要素全中；第1248条「动物园的动物造成他人损害的…承担侵权责任」
  //   只有「损害+承担」，缺「过错」→ 天然排在后面。
  //
  // 判据：术语命中基础分 + 语义要素覆盖分（要素来自 SYNONYMS，不新造词表）。
  const qTerms = chopStop(q);
  const semaElems = [];
  for (const [k, terms] of Object.entries(SYNONYMS)) {
    if (q.includes(k)) semaElems.push(...terms);
  }
  const termScore = (d) => {
    const body = String(d?.body || '');
    let sc = 0;
    for (const t of qTerms) {
      if (t.length >= 2 && isCleanOccurrence(body, t)) sc += t.length * t.length;
    }
    // 语义要素覆盖：每个命中 +20，明显高于「再命一个泛术语」
    let elemHit = 0;
    for (const e of semaElems) if (body.includes(e)) elemHit++;
    if (semaElems.length) sc += elemHit * 20;
    return sc;
  };
  const bm25Term = widen.filter((h) => {
    const g = docs[h.idx]?.grp;
    if (g !== '法律' && g !== '宪法') return false;
    const d = docs[h.idx];
    const body = String(d?.body || '');
    if (!body) return false;
    // ② 与 B 路同一判据：必须过语义边界检查
    if (!hasSemanticHit(q, d)) return false;
    // 只收「含完整查询词」或「含查询核心术语中干净命中」的
    if (body.includes(q)) return true;
    for (const t of qTerms) {
      if (t.length >= 2 && isCleanOccurrence(body, t)) return true;
    }
    return false;
  })
    .map((h) => ({ h, ts: termScore(docs[h.idx]) }))
    .sort((a, b) => (b.ts - a.ts) || (b.h.score - a.h.score))
    .slice(0, 10)
    .map((x) => x.h);

  // ---- 1.5) 同义扩展召回 ----
  // 口语词在法律文本里写法不同，必须扩展：
  //   「婚姻冷静期」→「离婚」「三十日」「撤回」
  //   「构成要件」  →「过错」「损害」「因果关系」
  //
  // 注：本表同时被上面的 C 路召回用作「语义要素」来源，所以定义在 C 路之前。
  const expandTerms = [];
  for (const [k, terms] of Object.entries(SYNONYMS)) {
    if (q.includes(k)) expandTerms.push(...terms);
  }
  // 每个扩展词单独检索，再列表融合（拼成一句会让 BM25 的 IDF 失真）
  const expandLists = [];
  for (const t of expandTerms) {
    const hits = bm25.search(t, 8);
    if (hits.length) expandLists.push(hits);
  }
  const expandHits = expandLists.length ? rrfFuse(expandLists, 60) : [];

  // ---- 2) 条号直查：「民法典第188条」「刑法第264条」 ----
  //
  // 用户明确说了法律名 + 条号时，这是最强信号，必须精确命中。
  // 之前的实现只在所有法规里按条号匹配，导致「民法典第188条」返回
  // 《民法典时间效力规定》第13条 —— 因为几百部法规都有「第188条」，
  // RRF 里它们同分，谁先入表谁赢。
  //
  // 修法：先提取用户点名的法规，然后只在该法规内匹配条号。
  const artHits = [];
  const artMatch = q.match(/第\s*([一二三四五六七八九十百千零〇\d]+)\s*条/);
  if (artMatch) {
    const num = cnToInt(artMatch[1]);
    if (num) {
      // 从问题里提取法规名。
      //
      // 坑：库里有很多标题含「刑法」的司法解释，例如
      //   「全国人大常委会关于《中华人民共和国刑法》第三百一十三条的解释」
      // 如果按「最长匹配」取，会选中这些司法解释，真正的《刑法》反而落选。
      // 正确做法：优先取「去掉中华人民共和国前缀后最短」的候选，
      // 因为本法的名字总是最短的（刑法 vs 关于刑法…的解释）。
      let namedLaw = null;
      const namedCandidates = [];
      for (const d of docs) {
        const short = String(d.title || '')
          .replace(/^中华人民共和国/, '')
          .replace(/[（(][^）)]*[）)]/g, '')
          .trim();
        if (short.length >= 2 && q.includes(short) && !namedCandidates.includes(short)) {
          namedCandidates.push(short);
        }
      }
      if (namedCandidates.length) {
        namedCandidates.sort((a, b) => a.length - b.length);
        namedLaw = namedCandidates[0];
      }
      docs.forEach((d, idx) => {
        if (d.noNum !== num) return;
        if (!namedLaw) { artHits.push({ idx, score: 10 }); return; }
        const ds = String(d.title || '')
          .replace(/^中华人民共和国/, '')
          .replace(/[（(][^）)]*[）)]/g, '')
          .trim();
        // 法规名精确相等才算命中（避免「民法典」命中「民法典时间效力规定」）
        if (ds === namedLaw) artHits.push({ idx, score: 10 });
      });      if (process.env.LAWB_DEBUG) {
        console.error('[artLookup] q=', q, 'num=', num, 'namedLaw=', JSON.stringify(namedLaw), 'hits=', artHits.length);
      }
      // 点名了法规但该法内没这一条时，退回全库匹配（避免完全查不到）
      if (namedLaw && !artHits.length) {
        docs.forEach((d, idx) => {
          if (d.noNum === num) artHits.push({ idx, score: 5 });
        });
      }
    }
  }

  // ---- 3) RRF 融合 ----
  let fused = rrfFuse([bm25Hits, bm25Core, bm25Term, artHits, expandHits], 60);
  if (!fused.length) return [];

  // ---- 4) 轻量重排（只重排前 40） ----
  const top = fused.slice(0, 25);
  const reranked = lightRerank(q, top, docs);

  // ---- 5) 加权 ----
  const defSet = findDefinitionArticles(docs, q);

  // 记录哪些条目来自同义扩展召回（这些条目原词覆盖率低，需要单独保底）
  const fromExpand = new Set(expandHits.slice(0, 60).map((h) => h.idx));
  // 原词完全没命中的扩展条目，说明是「换了个说法」找到的，值得保留
  const qTokens = tokenize(q).filter((t) => t.length >= 2);
  const expandOnly = new Set();
  for (const h of expandHits.slice(0, 60)) {
    const d = docs[h.idx];
    if (!d) continue;
    const anyHit = qTokens.some((t) => d.body.includes(t));
    if (!anyHit) expandOnly.add(h.idx);
  }

  if (process.env.LAWB_DEBUG) {
    console.error('[search] q=', q, 'bm25=', bm25Hits.length, 'expand=', expandHits.length, 'fused=', fused.length, 'reranked=', reranked.length, 'expandOnly=', expandOnly.size);
  }
  const scored = reranked.map((c) => {
    const d = docs[c.idx];
    let s = c.score;

    // 条号直查命中：用户明确说了「刑法第264条」，这就是最强信号，
    // 直接给到最高优先级，不再参与其他加权项的比较。
    // （之前只靠 RRF 的 1/61 分数，会被效力层级和领域加成淹没）
    if (artHits.some((h) => h.idx === c.idx)) {
      return { ...c, score: 1e6, doc: d };
    }

    s *= TIER[d.meta.group] || 0.85;
    s *= domainBoost(d.meta.title, domains);

    // 已被取代的旧法降权。
    // 民法典 2021-01-01 施行后，合同法、物权法、侵权责任法、婚姻法、继承法、
    // 民法总则、担保法、民法通则 均已废止。库里仍并存，需压低旧法权重，
    // 否则「侵权责任的构成要件」会命中《侵权责任法》第七条（无过错责任）
    // 而不是《民法典》第一千一百六十五条（过错责任一般条款）。
    //
    // 判据统一走 isObsoleteLaw()：原先此处用 title.includes(o) 子串匹配，
    // 会把现行有效的《劳动合同法》误判为废止的《合同法》而扣分（BUG-3 子缺陷）。
    const title = d.meta.title || '';
    if (isObsoleteLaw(title)) s *= 0.55;
    if (defSet.has(d.id)) s *= 2.0;

    // 短条文降权：BM25 的长度归一（b=0.75）会让极短条文得分虚高。
    // 例：「人民法院不得主动适用诉讼时效的规定」只有 18 字，
    //      却因为短而在 BM25 里排到「期间为三年」之前。
    // 定义性句式（含「为X年」「是指」「包括」）除外。
    const blen = (d.body || '').length;
    if (blen < 30) {
      const isDefining = /为[一二三四五六七八九十百\d]|是指|系指|包括/.test(d.body || '');
      if (!isDefining) s *= 0.55;
    } else if (blen < 50) {
      s *= 0.85;
    }

    // 「构成要件」类问题：优先同时含过错 + 损害的规则条款
    // （第1165条「因过错侵害…造成损害的，应当承担」才是有要件列举的那条）
    if (/构成要件|要件|条件/.test(q)) {
      const body = d.body || '';
      const hasFault = /过错/.test(body);
      const hasDamage = /损害/.test(body);
      const hasDuty = /应当承担|承担侵权责任|应当赔偿/.test(body);
      if (hasFault && hasDamage && hasDuty) s *= 1.9;
      // 纯权利宣示型条文降权（「有权请求…承担侵权责任」但无要件）
      else if (!hasFault && /有权请求/.test(body)) s *= 0.6;
    }

    // 用户明确提到法规名 → 强加权
    if (autoRoute) {
      const short = String(d.meta.title || '').replace(/^中华人民共和国/, '').replace(/[（(][^）)]*[）)]/g, '');
      if (short.length >= 2 && q.includes(short)) s *= 1.8;
    }

    // 同义扩展专属命中：原词一个都没匹配上，但扩展词命中
    if (expandOnly.has(c.idx)) s *= 6.0;

    return { ...c, score: s, doc: d };
  }).sort((a, b) => b.score - a.score);

  // ---- 5.5) 法条级精排 ----
  //
  // 移植自 Teeeen/legal_rag 的 reranker.py（两级重排）+ kg_service.py（KG 定位）。
  // 核心洞察：失败案例的共同点是「正确条文的章名就是查询词，错误条文的章名对不上」。
  // 民法典第9章就叫「诉讼时效」、第28章就叫「无因管理」——
  // 法律文本自带的编/章/节结构就是免费的主题标注。
  const findByNo = ({ lawName, no }) => {
    const target = String(no).replace(/\s+/g, '');
    const hit = [];
    docs.forEach((d, idx) => {
      const t = d.title || '';
      if (lawName !== '*' && !t.includes(lawName)) return;
      if (String(d.no || '').replace(/\s+/g, '') !== target) return;
      const cur = scored.find((x) => x.doc === d);
      hit.push(cur || { idx, score: (scored[0]?.score || 1) * 0.6, doc: d });
    });
    return hit;
  };
  // 章名锚定：查询词命中某章章名时，把该章第一条强行拉进候选。
  //
  // 这是 rerank-engineer 报告里那个最关键的洞察：
  // 失败案例的共同点是「正确条文的章名就是查询词」。
  // 民法典第9章就叫「诉讼时效」、第28章就叫「无因管理」——
  // 但光有 scopeFirst 标记没用，因为那条根本没被召回。
  // 必须先把它拉进池子，精排才能发挥作用。
  //
  // 例：问「诉讼时效」，第9章内 192/194/195/196/197 都被召回，
  // 唯独真正的定义条第188条（本章第一条）不在，结局就是选错。
  const chapterAnchors = [];
  const qNorm = q.replace(/\s+/g, '');
  // 章名锚定只在「这部法规本身已被召回」时生效。
  //
  // 原判据只看 qNorm.includes(chapName)，丢了「同一部法规内」这个前提，
  // 导致任意一部有同名章的法规都会把该章第一条塞进候选池。
  // 但诊断证实：analyst 报的主要污染（社区矫正法/澳门基本法/防震减灾法）
  // 章名与查询词并不匹配，所以这条不是主因，只是补一个正确性约束。
  const lawsWithSignal = new Set(scored.map((x) => x.doc.bbbs));
  docs.forEach((d, idx) => {
    if (!d.chapter) return;
    if (!lawsWithSignal.has(d.bbbs)) return;   // ★ 法规本身没被召回 → 不靠单章名硬拉
    const chapName = String(d.chapter).replace(/^第[一二三四五六七八九十百千]+[章节编]\s*/, '').replace(/\s+/g, '');
    if (!chapName || chapName.length < 2) return;
    if (!qNorm.includes(chapName)) return;
    // 只拉该章的第一条（即定义条所在位置）
    if (!d.sectionFirst) return;
    const cur = scored.find((x) => x.doc === d);
    chapterAnchors.push(cur || { idx, score: (scored[0]?.score || 1) * 0.8, doc: d });
  });

  const { list: injected } = injectAnchors(q, scored, findByNo);
  // 章名锚定的结果优先级最高，放在最前面进精排
  const prePool = chapterAnchors.concat(injected.filter((c) => !chapterAnchors.some((a) => a.doc === c.doc)));

  // 候选池深度 15 是实测最优点（12 会漏掉刚好排 13 名的条文）
  const POOL = 30;
  // 说明：池深 15 是 rerank-engineer 实测的最优点，但那是单路召回下的结论。
  // 加了法律层级独立召回后候选变多，需要适度加深。
  const pool = prePool.slice(0, POOL);
  const rest = prePool.slice(POOL);
  const rerankedByStructure = rerankSync(q, pool.map((c) => ({
    id: c.doc.id,
    title: String(c.doc.title || '').replace(/^中华人民共和国/, ''),
    no: c.doc.no,
    body: c.doc.body,
    score: c.score,
    chapter: c.doc.chapter,
    section: c.doc.section,
    scopeFirst: c.doc.scopeFirst,
    sectionFirst: c.doc.sectionFirst,
  })));

  if (process.env.LAWB_DEBUG) {
    console.error('[rerank] q=', q, 'injected=', injected.length, 'pool=', pool.length);
    console.error('[rerank-pool]', pool.map((c) => `${c.doc.no}(${c.doc.chapter})`).join(' | '));
    console.error('[rerank-out]', rerankedByStructure.slice(0, 3).map((x) => `${x.no}=${x.rerankScore?.toFixed?.(2)}`).join(' | '));
  }
  const byId = new Map(pool.map((c) => [c.doc.id, c]));
  const rrScoreById = new Map(rerankedByStructure.map((x) => [x.id, x.rerankScore]));
  let finalScored = rerankedByStructure
    .map((x) => byId.get(x.id))
    .filter(Boolean)
    .concat(rest);

  // ---- 5.5) 废止法降权（BUG-3 的真正修法） ----
  //
  // 为什么必须在精排之后再做一次：
  //   OBSOLETE 的 0.55 降权施加在 `scored` 上（精排**之前**），
  //   但 rerankSync 排序只看自己的 rerankScore（章名/条首/Jaccard 等信号），
  //   不看 c.score。于是降权对精排顺序毫无影响。
  //
  //   典型病症（实测）：
  //     「留置权」→ 物权法第230条 vs 民法典第447条
  //     两者章名都是「留置权」、都是章首条 → rerankScore 完全相同（6.329），
  //     稳定排序保留原始顺序，于是废止的物权法排在第 1 位。
  //     「抵押权」→ 物权法179 vs 民法典394 同理。
  //
  //   修法：对精排结果再乘一次废止系数（且旧法不参与 maxScore 竞争），
  //   保证「同分时新法优先」。
  finalScored = finalScored.map((c) => {
    const t = c.doc?.meta?.title || '';
    if (!isObsoleteLaw(t)) return c;
    const rr = rrScoreById.get(c.doc.id);
    // rerankScore 是主序；同时把 c.score 压低，供 rest 段与归一化使用
    return {
      ...c,
      score: c.score * 0.55,
      _rrPenalized: (typeof rr === 'number' ? rr : c.score) * 0.55,
    };
  }).sort((a, b) => {
    const sa = typeof a._rrPenalized === 'number' ? a._rrPenalized
      : (rrScoreById.get(a.doc.id) ?? a.score);
    const sb = typeof b._rrPenalized === 'number' ? b._rrPenalized
      : (rrScoreById.get(b.doc.id) ?? b.score);
    return sb - sa;
  });

  // ---- 6) 选取：同法规最多 2 条 ----
  //
  // 分数归一化的两个缺陷修复：
  //   (1) 精排算出的排序从未落到输出分上。原先 out[].score 用的是 c.score
  //       （= BM25×各加权因子），而排序用的是 rerankSync 的 rerankScore。
  //       两者脱节，导致「精排排第1的条文输出分却不最高」，
  //       归一化实际是在按 BM25 原始分算，精排的效果被浪费了一半。
  //       → 这里改用 rerankScore 做归一化基准。
  //   (2) 原先 `0.55 + 0.44 * ratio` 在 ratio≈1 时得 0.99，且多条并列时全部顶到
  //       同一个 0.99（实测「无因管理」4 条里 2 条是 0.99）。用户无法区分排序，
  //       前端看着像「4 条同等相关」。
  //       → 改用相对首条的比例线性映射到 0.99→0.50 区间，
  //         保留首条 0.99 但让后续条目按真实差距递减。
  const perLaw = new Map();
  const out = [];

  // 归一化基准备用 rerankScore（含废止降权）；没有的（rest 里的条目）退回 BM25 加权分
  const scoreOf = (c) => {
    if (typeof c._rrPenalized === 'number') return c._rrPenalized;
    const r = rrScoreById.get(c.doc.id);
    return (typeof r === 'number' && r > 0) ? r : c.score;
  };
  const maxScore = finalScored.length ? Math.max(...finalScored.map(scoreOf)) || 1 : 1;

  if (process.env.LAWB_DEBUG) {
    console.error('[final]', finalScored.slice(0, 6).map((c) => {
      const d = c.doc;
      const s = scoreOf(c);
      return `${String(d.meta.title || '').replace(/^中华人民共和国/, '')}${d.block.no}=${s.toFixed(3)}`;
    }).join(' | '));
  }
  // 第一轮：只收现行有效的法规（跳过废止法）
  // 依据：43 条实测里 164 个可见槽位有 90 条跨法规噪声，其中大量是
  //   民法通则/物权法/侵权责任法/合同法/婚姻法/继承法 这些已废止的法，
  //   用户看到「侵权责任法 第八十五条」会误以为现行有效。
  const fill = (allowObsolete) => {
    for (const c of finalScored) {
      if (out.length >= topK) break;
      const d = c.doc;
      if (!allowObsolete && isObsoleteLaw(d.meta?.title || '')) continue;
      if (out.some((o) => o.lawAnchor === d.block.id)) continue;   // 去重
      const n = perLaw.get(d.bbbs) || 0;
      if (n >= 2) continue;
      perLaw.set(d.bbbs, n + 1);

      // 相对首条的比例 → [0.50, 0.99]；首条固定 0.99，差距越大分越低
      const ratio = Math.max(0, Math.min(1, scoreOf(c) / maxScore));
      out.push({
        source: d.meta.title,
        text: `${d.block.no} ${d.body}`,
        chapter: '',
        section: '',
        score: +(0.50 + 0.49 * ratio).toFixed(3),
        paired: false,
        fromLaws: true,
        lawBbbs: d.bbbs,
        lawAnchor: d.block.id,
        lawNo: d.block.no,
      });
    }
  };
  fill(false);
  // 第二轮：结果不足时放宽，允许废止法补位（冷门主题全部命中旧法的情况）
  if (out.length < topK) fill(true);

  return out;
}

/**
 * 找出查询词的「定义条」：
 * 在效力最高的法规里，该词首次出现的那一条。
 */
function findDefinitionArticles(docs, query) {
  const set = new Set();
  const words = [...new Set(tokenize(query).filter((t) => t.length >= 3))];
  if (!words.length) return set;

  // 只看法律层级
  const pool = docs.filter((d) => d.meta.group === '法律' || d.meta.group === '宪法');

  for (const w of words) {
    // 按法规聚合，找 artIndex 最小的
    const firstByLaw = new Map();
    pool.forEach((d, i) => {
      if (!d.body.includes(w)) return;
      const prev = firstByLaw.get(d.bbbs);
      if (!prev || d.block.noNum < prev.block.noNum) {
        firstByLaw.set(d.bbbs, d);
      }
    });
    if (!firstByLaw.size) continue;

    // 去重版本，取最权威的 2 部
    const byBase = new Map();
    for (const [bbbs, d] of firstByLaw) {
      const base = String(d.meta.title || '').replace(/^中华人民共和国/, '').replace(/[（(][^）)]*[）)]/g, '');
      const prev = byBase.get(base);
      if (!prev || (d.meta.gbrq || '') > (prev.meta.gbrq || '')) byBase.set(base, d);
    }

    const ranked = [...byBase.values()].sort((a, b) => {
      const ma = /民法典/.test(a.meta.title) ? 1 : 0;
      const mb = /民法典/.test(b.meta.title) ? 1 : 0;
      return mb - ma;
    });

    ranked.slice(0, 2).forEach((d) => set.add(d.id));
  }

  return set;
}

function sendJSON(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
  res.end(body);
}

function readBody(req, limitBytes) {
  return new Promise((resolve, reject) => {
    const parts = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limitBytes) { reject(new Error(`文件过大（上限 ${Math.round(limitBytes / 1024 / 1024)}MB）`)); req.destroy(); return; }
      parts.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(parts)));
    req.on('error', reject);
  });
}

function readJSONBody(req, limitBytes = 5 * 1024 * 1024) {
  return readBody(req, limitBytes).then((b) => {
    try { return JSON.parse(b.toString('utf8')); }
    catch (e) { throw new Error('JSON 解析失败: ' + e.message); }
  });
}

function serveFile(res, file, type) {
  if (!fs.existsSync(file)) { res.writeHead(404); res.end('not found'); return; }
  const body = fs.readFileSync(file);
  res.writeHead(200, { 'Content-Type': type + '; charset=utf-8', 'Content-Length': body.length });
  res.end(body);
}

/**
 * 生成壁纸缩略图（默认宽 260px，JPEG q80）。
 *
 * 10 张 4K 壁纸共约 24MB，如果列表里全加载原图会非常卡。
 * 这里用本机 Python + Pillow 生成，结果缓存到 wallpapers/.thumbs/，
 * 原图更新（mtime 变化）才重新生成。
 *
 * 如果 Python/Pillow 不可用，调用方会 catch 并回退到原图（功能不丢，只是慢）。
 */


function makeThumbnail(src, dst, width = 260) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(THUMB_PYTHON)) { reject(new Error('no python')); return; }
    const code = [
      'import sys',
      'from PIL import Image',
      'src, dst, w = sys.argv[1], sys.argv[2], int(sys.argv[3])',
      'im = Image.open(src).convert("RGB")',
      'r = w / im.width',
      'im = im.resize((w, max(1, int(im.height * r))), Image.LANCZOS)',
      'im.save(dst, "JPEG", quality=80, optimize=True)',
    ].join('\n');
    const proc = spawn(THUMB_PYTHON, ['-c', code, src, dst, String(width)], { windowsHide: true });
    let err = '';
    proc.stderr.on('data', (d) => { err += d; });
    proc.on('error', reject);
    proc.on('close', (codeN) => {
      if (codeN === 0 && fs.existsSync(dst)) resolve();
      else reject(new Error('thumb failed: ' + err.slice(0, 200)));
    });
  });
}

/* ---------------- 路由 ---------------- */

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
  const p = url.pathname;

  try {
    if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
      serveFile(res, INDEX_HTML, 'text/html');
      return;
    }
    if (req.method === 'GET' && p === '/app.js') {
      serveFile(res, APP_JS, 'application/javascript');
      return;
    }

    if (req.method === 'GET' && p === '/law-ui.js') {
      serveFile(res, LAW_JS, 'application/javascript');
      return;
    }

    if (req.method === 'GET' && p === '/liquid-glass.js') {
      serveFile(res, GLASS_JS, 'application/javascript');
      return;
    }

    // ================= 壁纸 API =================
    //
    // 目录结构：
    //   wallpapers/preset/   10 张预置壁纸（用户从桌面复制）
    //   wallpapers/custom/   用户自己上传的
    //
    // 端点：
    //   GET  /api/wallpapers          列出所有壁纸（文件名 + 大小 + 类型）
    //   GET  /api/wallpaper/file?n=   取原图（支持 preset/ 与 custom/）
    //   GET  /api/wallpaper/thumb?n=  取缩略图（后端用 sharp 生成，缓存到 .thumbs/）
    //   POST /api/wallpaper/upload    上传自定义壁纸（base64 或 multipart 都走 JSON base64，简单）
    //   POST /api/wallpaper/delete    删除自定义壁纸
    // ================= 字体（霞鹜文楷） =================
    // 目录：fonts/wenkai.css + fonts/files/*.woff2（97 个 unicode-range 分片）
    // 浏览器按 unicode-range 只加载实际用到的分片，首屏只有几十 KB
    if (req.method === 'GET' && p === '/fonts/wenkai.css') {
      const cssPath = path.join(APP_DIR, 'fonts', 'wenkai.css');
      if (fs.existsSync(cssPath)) serveFile(res, cssPath, 'text/css');
      else { res.writeHead(404); res.end('no css'); }
      return;
    }
    if (req.method === 'GET' && p.startsWith('/fonts/files/')) {
      const name = path.basename(p);
      if (!/^[a-z0-9-]+\.woff2$/i.test(name)) {
        res.writeHead(400); res.end('bad name'); return;
      }
      const fp = path.join(APP_DIR, 'fonts', 'files', name);
      if (!fs.existsSync(fp)) { res.writeHead(404); res.end('not found'); return; }
      // woff2 长期缓存
      const body = fs.readFileSync(fp);
      res.writeHead(200, {
        'Content-Type': 'font/woff2',
        'Content-Length': body.length,
        'Cache-Control': 'public, max-age=31536000, immutable',
      });
      res.end(body);
      return;
    }

    const WP_ROOT = path.join(APP_DIR, 'wallpapers');
    const WP_PRESET = path.join(WP_ROOT, 'preset');
    const WP_CUSTOM = path.join(WP_ROOT, 'custom');
    const WP_THUMB = path.join(WP_ROOT, '.thumbs');
    const IMG_RE = /\.(jpe?g|png|webp)$/i;

    if (req.method === 'GET' && p === '/api/wallpapers') {
      const listOne = (dir, kind) => {
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir)
          .filter((f) => IMG_RE.test(f))
          .map((f) => {
            const fp = path.join(dir, f);
            let size = 0;
            try { size = fs.statSync(fp).size; } catch {}
            return { name: f, kind, size };
          });
      };
      sendJSON(res, 200, {
        preset: listOne(WP_PRESET, 'preset'),
        custom: listOne(WP_CUSTOM, 'custom'),
      });
      return;
    }

    // 原图：/api/wallpaper/file?n=preset/xxx.jpg 或 custom/xxx.jpg
    if (req.method === 'GET' && p === '/api/wallpaper/file') {
      const rel = url.searchParams.get('n') || '';
      // 安全：只允许 preset/ 和 custom/ 下的纯文件名，禁止路径穿越
      const m = rel.match(/^(preset|custom)\/([^/\\]+)$/);
      if (!m || !IMG_RE.test(m[2])) {
        res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('bad name');
        return;
      }
      const dir = m[1] === 'preset' ? WP_PRESET : WP_CUSTOM;
      const fp = path.join(dir, m[2]);
      if (!fp.startsWith(dir) || !fs.existsSync(fp)) {
        res.writeHead(404); res.end('not found'); return;
      }
      const ext = path.extname(fp).toLowerCase();
      serveFile(res, fp, ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg');
      return;
    }

    // 缩略图：后端生成并缓存，避免前端加载 10 张 4K 原图
    if (req.method === 'GET' && p === '/api/wallpaper/thumb') {
      const rel = url.searchParams.get('n') || '';
      const m = rel.match(/^(preset|custom)\/([^/\\]+)$/);
      if (!m || !IMG_RE.test(m[2])) {
        res.writeHead(400); res.end('bad name'); return;
      }
      const dir = m[1] === 'preset' ? WP_PRESET : WP_CUSTOM;
      const src = path.join(dir, m[2]);
      if (!src.startsWith(dir) || !fs.existsSync(src)) {
        res.writeHead(404); res.end('not found'); return;
      }
      fs.mkdirSync(WP_THUMB, { recursive: true });
      const thumbPath = path.join(WP_THUMB, m[1] + '__' + m[2].replace(/\.[^.]+$/, '') + '.jpg');
      const srcStat = fs.statSync(src);

      // 命中缓存且比原图新 → 直接发
      if (fs.existsSync(thumbPath) && fs.statSync(thumbPath).mtimeMs >= srcStat.mtimeMs) {
        serveFile(res, thumbPath, 'image/jpeg');
        return;
      }
      // 没缓存 → 调本机的缩略图生成脚本（Node + sharp 可选；没有就用原图兜底）
      makeThumbnail(src, thumbPath)
        .then(() => serveFile(res, thumbPath, 'image/jpeg'))
        .catch(() => serveFile(res, src, 'image/jpeg'));   // 兜底：直接给原图
      return;
    }

    // 上传自定义壁纸：JSON base64
    if (req.method === 'POST' && p === '/api/wallpaper/upload') {
      const body = await readJSONBody(req, 40 * 1024 * 1024).catch(() => null);
      if (!body || !body.data || !body.name) {
        sendJSON(res, 400, { error: '缺少 data 或 name' }); return;
      }
      const ext = (path.extname(body.name) || '.jpg').toLowerCase();
      if (!/^\.(jpe?g|png|webp)$/.test(ext)) {
        sendJSON(res, 400, { error: '只支持 jpg/png/webp' }); return;
      }
      fs.mkdirSync(WP_CUSTOM, { recursive: true });
      // 文件名清洗 + 加时间戳防重名
      const safeBase = path.basename(body.name, ext).replace(/[\\/:*?"<>|]/g, '_').slice(0, 60);
      const outName = safeBase + '-' + Date.now() + ext;
      const outPath = path.join(WP_CUSTOM, outName);
      try {
        fs.writeFileSync(outPath, Buffer.from(body.data, 'base64'));
      } catch (e) {
        sendJSON(res, 500, { error: '写入失败: ' + e.message }); return;
      }
      sendJSON(res, 200, { ok: true, name: outName, kind: 'custom' });
      return;
    }

    // 删除自定义壁纸
    if (req.method === 'POST' && p === '/api/wallpaper/delete') {
      const body = await readJSONBody(req, 1024 * 1024).catch(() => null);
      const name = body && body.name;
      if (!name || !IMG_RE.test(name)) { sendJSON(res, 400, { error: 'bad name' }); return; }
      const fp = path.join(WP_CUSTOM, path.basename(name));
      if (!fp.startsWith(WP_CUSTOM) || !fs.existsSync(fp)) { sendJSON(res, 404, { error: 'not found' }); return; }
      try { fs.unlinkSync(fp); } catch (e) { sendJSON(res, 500, { error: e.message }); return; }
      sendJSON(res, 200, { ok: true });
      return;
    }

    if (req.method === 'GET' && p === '/api/models') {
      try {
        sendJSON(res, 200, { models: await listModels() });
      } catch (e) {
        // Ollama 服务未启动/不可达时，仍返回合法结构（含空 models），
        // 避免前端 j.models.length 报 “reading 'length' of undefined”。
        sendJSON(res, 200, { models: [], error: e.message || String(e) });
      }
      return;
    }

    if (req.method === 'GET' && p === '/api/docs') {
      const s = loadStore();
      sendJSON(res, 200, { chunks: s.chunks.length, docs: listDocs() });
      return;
    }

    /* ---- 会话管理 ---- */

    if (req.method === 'GET' && p === '/api/sessions') {
      sendJSON(res, 200, { sessions: listSessions() });
      return;
    }

    if (req.method === 'GET' && p.startsWith('/api/sessions/')) {
      const id = p.slice('/api/sessions/'.length);
      const s = getSession(id);
      if (!s) { sendJSON(res, 404, { error: '会话不存在' }); return; }
      sendJSON(res, 200, s);
      return;
    }

    if (req.method === 'POST' && p === '/api/sessions') {
      const body = await readJSONBody(req);
      const s = saveSession({
        id: body.id,
        title: body.title,
        messages: body.messages,
        docFilter: body.docFilter,
      });
      sendJSON(res, 200, { ok: true, id: s.id, title: s.title });
      return;
    }

    if (req.method === 'DELETE' && p.startsWith('/api/sessions/')) {
      const id = p.slice('/api/sessions/'.length);
      deleteSession(id);
      sendJSON(res, 200, { ok: true });
      return;
    }

    // 检查原文件是否有变动
    if (req.method === 'GET' && p === '/api/docs/status') {
      const docs = listDocs();
      const stale = docs.filter((d) => d.stale);
      const missing = docs.filter((d) => d.missing);
      const linked = docs.filter((d) => d.srcPath);
      sendJSON(res, 200, {
        total: docs.length,
        linked: linked.length,
        stale: stale.map((d) => ({ name: d.name, srcPath: d.srcPath })),
        missing: missing.map((d) => ({ name: d.name, srcPath: d.srcPath })),
      });
      return;
    }

    // ================= 法律库 =================

    // 法律库概览：分组统计 + 法规列表
    if (req.method === 'GET' && p === '/api/laws') {
      sendJSON(res, 200, lawLibraryOverview());
      return;
    }

    // 单部法规的完整内容（供阅读器使用）
    if (req.method === 'GET' && p === '/api/law') {
      const bbbs = url.searchParams.get('bbbs');
      if (!bbbs) { sendJSON(res, 400, { error: '缺少 bbbs' }); return; }
      const law = loadLaw(bbbs);
      if (!law) { sendJSON(res, 404, { error: '未找到该法规' }); return; }
      // 时效性按日期 + 版本关系推算（官方 sxx 不可靠）
      const metaAll = readLawsMeta();
      const allList = Object.entries(metaAll.laws || {}).map(([id, m]) => ({
        bbbs: id, title: m.title, gbrq: m.gbrq,
      }));
      law.validity = resolveValidity({ ...law, bbbs }, allList);
      sendJSON(res, 200, law);
      return;
    }

    // 在全库中搜索条文，返回带跳转位置的结果
    if (req.method === 'GET' && p === '/api/law-search') {
      const q = url.searchParams.get('q') || '';
      const limit = Number(url.searchParams.get('limit') || 50);
      const group = url.searchParams.get('group') || '';
      sendJSON(res, 200, searchLaws(q, { limit, group }));
      return;
    }

    // 触发法律库更新（后台跑，前端轮询进度）
    if (req.method === 'POST' && p === '/api/laws/crawl') {
      const body = await readJSONBody(req).catch(() => ({}));
      const cats = body.categories || ['constitution', 'law', 'regulation', 'supervision', 'judicial'];
      const limit = Number(body.limit || 0);

      if (crawlState.running) {
        sendJSON(res, 200, { ok: false, error: '已经在更新中', ...crawlState });
        return;
      }

      crawlState.running = true;
      crawlState.log = [];
      crawlState.done = 0;
      crawlState.total = 0;
      crawlState.ok = 0;
      crawlState.fail = 0;
      crawlState.current = '';
      crawlState.startedAt = Date.now();

      (async () => {
        try {
          const { crawl } = await import('./law-crawler.mjs');
          await crawl({
            categoryKeys: cats,
            limit,
            incremental: body.incremental !== false,
            delayMs: 300,
            // 明确指定输出目录，避免爬虫和服务端算出来的路径不一致
            dataDir: DATA_DIR,
            pythonExe: findPython(),
            onEvent: (type, payload) => {
              crawlState.lastType = type;
              if (type === 'phase') crawlState.phase = payload.text;
              if (type === 'listDone') {
                crawlState.total += payload.count;
                crawlState.log.push(`「${payload.name}」${payload.count} 部`);
              }
              if (type === 'item') {
                crawlState.current = payload.title || '';
                crawlState.done = payload.index;
                if (!crawlState.total) crawlState.total = payload.total;
                if (payload.status === 'ok') crawlState.ok++;
                if (payload.status === 'fail') crawlState.fail++;
              }
              if (type === 'done') {
                crawlState.ok = payload.ok;
                crawlState.fail = payload.fail;
                crawlState.running = false;
                crawlState.finishedAt = Date.now();
              }
            },
          });
        } catch (e) {
          crawlState.running = false;
          crawlState.error = e.message;
        } finally {
          crawlState.running = false;
        }
      })();

      sendJSON(res, 200, { ok: true, started: true });
      return;
    }

    // 查询更新进度
    if (req.method === 'GET' && p === '/api/laws/crawl-status') {
      sendJSON(res, 200, crawlState);
      return;
    }

    // 用系统默认程序打开原文件
    if (req.method === 'POST' && p === '/api/open') {
      const { name, article } = await readJSONBody(req);
      if (!name) { sendJSON(res, 400, { error: '缺少文档名' }); return; }

      const store = loadStore();
      const chunk = store.chunks.find((c) => c.source === name && c.srcPath);
      if (!chunk || !chunk.srcPath) {
        sendJSON(res, 404, { error: '该文档没有记录原始路径，无法打开。请重新导入一次以建立关联。' });
        return;
      }
      // 路径自愈：文档被移到别处时，在 data\原文 里按文件名找
      let openPath = chunk.srcPath;
      if (!fs.existsSync(openPath)) {
        const base = path.basename(openPath);
        const guess = [
          path.join(DATA_DIR, '原文', base),
          path.join(DATA_DIR, base),
          path.join(ROOT, '原文', base),
        ].find((p) => { try { return fs.existsSync(p); } catch { return false; } });

        if (guess) {
          openPath = guess;
          // 顺便修好索引里的路径，下次不用再找
          try {
            for (const c of store.chunks) {
              if (c.source === name && c.srcPath === chunk.srcPath) c.srcPath = guess;
            }
            fs.writeFileSync(STORE, JSON.stringify(store), 'utf8');
          } catch {}
        } else {
          sendJSON(res, 404, {
            error: '找不到原文件。它可能被移动或删除了。\n' +
                   '可以重新导入一次，或把文件放到 data\\原文 目录下（文件名保持不变）。',
          });
          return;
        }
      }

      try {
        // Windows 下用 start 打开默认程序
        spawn('cmd', ['/c', 'start', '', chunk.srcPath], { detached: true, windowsHide: true }).unref();
        sendJSON(res, 200, { ok: true, path: openPath });
      } catch (e) {
        sendJSON(res, 500, { error: '打开失败：' + e.message });
      }
      return;
    }

    // 扫描文件夹（只列出，不导入）
    if (req.method === 'POST' && p === '/api/scan') {
      const { dir } = await readJSONBody(req);
      if (!dir) { sendJSON(res, 400, { error: '缺少目录路径' }); return; }
      if (!fs.existsSync(dir)) { sendJSON(res, 400, { error: '目录不存在: ' + dir }); return; }
      const files = scanFolder(dir);
      sendJSON(res, 200, { dir, files });
      return;
    }

    // 批量导入指定文件
    if (req.method === 'POST' && p === '/api/import') {
      const { files } = await readJSONBody(req, 2 * 1024 * 1024);
      if (!Array.isArray(files) || !files.length) {
        sendJSON(res, 400, { error: '没有可导入的文件' }); return;
      }
      // SSE 逐条推送进度
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache', Connection: 'keep-alive',
      });

      let ok = 0, fail = 0;
      for (let i = 0; i < files.length; i++) {
        const f = files[i];
        const progress = { i, total: files.length, name: f.name };
        res.write(`event: start\ndata: ${JSON.stringify(progress)}\n\n`);
        try {
          if (!fs.existsSync(f.path)) throw new Error('文件不存在');

          const ext = path.extname(f.name).toLowerCase();
          let text, meta;

          if (['.txt', '.md', '.markdown'].includes(ext)) {
            text = decodeBytes(fs.readFileSync(f.path));
            meta = { format: 'text' };
          } else {
            const r = await extractDocument(f.path);
            text = r.text; meta = r.meta;
          }

          if (!text || !text.trim()) throw new Error('没有提取到文字');
          const n = await addDocument(f.name, text, f.group || '', f.path);
          ok++;
          res.write(`event: done1\ndata: ${JSON.stringify({ ...progress, ok: true, chunks: n, chars: text.length, meta })}\n\n`);
        } catch (e) {
          fail++;
          res.write(`event: done1\ndata: ${JSON.stringify({ ...progress, ok: false, error: e.message })}\n\n`);
        }
      }
      res.write(`event: finish\ndata: ${JSON.stringify({ ok, fail })}\n\n`);
      res.end();
      return;
    }

    // 单个文档：删除 / 重命名 / 改分组
    if (req.method === 'POST' && p === '/api/docs/manage') {
      const { action, name, newName, group } = await readJSONBody(req);
      if (!action || !name) { sendJSON(res, 400, { error: '缺少参数' }); return; }

      const existing = listDocs().some((d) => d.name === name);
      if (!existing) { sendJSON(res, 404, { error: '文档不存在: ' + name }); return; }

      if (action === 'delete') {
        const n = deleteDoc(name);
        sendJSON(res, 200, { ok: true, removed: n });
        return;
      }

      if (action === 'rename') {
        const target = (newName || '').trim();
        if (!target) { sendJSON(res, 400, { error: '新文件名不能为空' }); return; }
        if (target === name) { sendJSON(res, 200, { ok: true, name: target }); return; }
        if (listDocs().some((d) => d.name === target)) {
          sendJSON(res, 409, { error: '已存在同名文档：' + target }); return;
        }
        const n = renameDoc(name, target);
        sendJSON(res, 200, { ok: true, updated: n, name: target });
        return;
      }

      if (action === 'group') {
        const n = setDocGroup(name, group || '');
        sendJSON(res, 200, { ok: true, updated: n, group: group || '' });
        return;
      }

      sendJSON(res, 400, { error: '未知操作: ' + action });
      return;
    }

    if (req.method === 'DELETE' && p === '/api/docs') {
      if (fs.existsSync(STORE)) fs.unlinkSync(STORE);
      sendJSON(res, 200, { ok: true });
      return;
    }

    // 上传原始文件并解析
    if (req.method === 'POST' && p === '/api/upload') {
      const name = decodeURIComponent(url.searchParams.get('name') || 'document');
      const buf = await readBody(req, 60 * 1024 * 1024);
      if (!buf.length) { sendJSON(res, 400, { error: '文件为空' }); return; }

      const ext = path.extname(name).toLowerCase();
      const safe = name.replace(/[\\/:*?"<>|]/g, '_');

      let text, meta;
      if (ext === '.txt' || ext === '.md' || ext === '.markdown') {
        text = buf.toString('utf8');
        meta = { format: 'text' };
      } else {
        fs.mkdirSync(UPLOAD_DIR, { recursive: true });
        const tmp = path.join(UPLOAD_DIR, Date.now() + '_' + safe);
        fs.writeFileSync(tmp, buf);
        try {
          ({ text, meta } = await extractDocument(tmp));
        } finally {
          try { fs.unlinkSync(tmp); } catch {}
        }
      }

      if (!text || !text.trim()) { sendJSON(res, 400, { error: '没有提取到文字' }); return; }
      const n = await addDocument(name, text, url.searchParams.get('group') || '');
      sendJSON(res, 200, { ok: true, chunks: n, chars: text.length, meta });
      return;
    }

    if (req.method === 'POST' && p === '/api/docs') {
      const { name, text } = await readJSONBody(req, 60 * 1024 * 1024);
      if (!name || !text) { sendJSON(res, 400, { error: '缺少 name 或 text' }); return; }
      const n = await addDocument(name, text);
      sendJSON(res, 200, { ok: true, chunks: n });
      return;
    }

    // 流式聊天
    if (req.method === 'POST' && p === '/api/chat') {
      const body = await readJSONBody(req, 10 * 1024 * 1024);
      const { model, messages, useRag, think, docFilter, autoRoute, bilingual } = body;
      // 检索来源：'laws'（法律库，默认）或 'docs'（上传文档），二选一
      const searchMode = body.searchMode === 'docs' ? 'docs' : 'laws';
      const searchLawsOn = searchMode === 'laws';
      const searchDocsOn = searchMode === 'docs';
      if (!model || !Array.isArray(messages)) { sendJSON(res, 400, { error: '参数错误' }); return; }

      // 法律库模式总是要检索；文档模式看 useRag 开关
      const doRetrieve = searchMode === 'laws' || useRag !== false;

      let msgs = messages.slice();
      let sources = [];
      let routeInfo = null;

      if (doRetrieve) {
        const last = [...msgs].reverse().find((m) => m.role === 'user');
        if (last) {
          let effectiveFilter = docFilter;

          // 智能路由：问题里点了法律名，就只在那部法律里搜
          let routed = null;
          if (autoRoute) {
            // 1) 先看问题里是否明说了法律名（最可靠）
            const allDocs = listDocs();
            routed = routeByLaw(last.content, allDocs);

            // 2) 没明说，就按内容关键词分布猜（如「离婚冷静期」→ 民法典）
            if (!routed) {
              const store = loadStore();
              routed = routeByContent(last.content, store.chunks);
            }

            if (routed && routed.docs.length) {
              effectiveFilter = routed.docs;
            }
          }

          // 1) 上传文档检索
          if (searchDocsOn) {
            sources = await retrieve(last.content, 6, effectiveFilter);
          }

          // 2) 法律库检索（把命中的条文转成 sources 格式）
          if (searchLawsOn) {
            const lawHits = searchLawSources(last.content, autoRoute, 4);
            if (lawHits.length) {
              sources = sources.concat(lawHits);
            }
          }

          // 双语对照：命中的条如果能找到对应语言的译本，一并附上
          if (sources.length && bilingual && searchDocsOn) {
            const store = loadStore();
            const docs = listDocs();
            const seen = new Set(sources.map((s) => s.source));
            const extra = [];

            for (const src of [...seen]) {
              const counterpart = findCounterpart(src, docs, store.chunks);
              if (!counterpart) continue;

              const mateMap = buildArticleMap(store.chunks, counterpart);
              if (!mateMap.size) continue;

              const hitArticles = new Set();
              for (const s of sources) {
                if (s.source !== src) continue;
                const no = extractArticleNo(s.text);
                if (no) hitArticles.add(no.slice(1).toUpperCase());
              }
              for (const num of hitArticles) {
                const cand = mateMap.get('A' + num) || mateMap.get('C' + num);
                if (!cand) continue;
                if (sources.some((x) => x.text === cand)) continue;
                extra.push({ text: cand, source: counterpart, vec: 1, score: 1, paired: true });
              }
            }
            if (extra.length) sources = sources.concat(extra);
          }
          if (!sources.length) {
            const hint = routed && routed.docs.length
              ? `在《${routed.docs.join('》《')}》中没有找到相关内容。`
              : '资料中没有找到相关内容。请先上传文档，或换个问法。';
            sendJSON(res, 200, { answer: hint, sources: [] });
            return;
          }

          // 相关性校验：检索到的内容可能只是字面相近，实际答非所问
          // 例：问「计算机的发展阶段」，书里只有「计算机网络的发展阶段」
          //
          // 例外：用户明确说了「刑法第264条」，条号直查已精确命中，
          // 这时 phraseMiss 会把「刑法第264条」当成没找到的主题而误报
          // 「没有找到直接内容」。所以条文号查询跳过这项校验。
          //
          // ===== 只在「法律库」模式启用 =====
          //
          // 背景：本函数（注释里的「书里只有…」）**最初就是为文档模式设计的**，
          // 但一直只有一处调用点、没有区分 searchMode，所以在两个模式下都生效。
          //
          // 为什么文档模式必须关掉（用户实测反馈）：
          //   1) 文档模式的数据是**用户自己上传的**。用户比系统更清楚自己传了什么，
          //      系统没有资格断言「这本资料里没有这个内容」。
          //   2) 教材写法千奇百怪，任何字面判据都会误伤：
          //      用户上传的计算机教材里，讲「计算机网络的发展可以归纳为 4 个阶段」
          //      的 chunk 明明存在，却因为「计算机」被教材名《计算机三级考试指导》
          //      带偏（「计算机三」出现 7 次）而被判「主题偷换」→ 误报「没有找到」。
          //   3) 「有内容却说没找到」比「返回不太相关的内容」更伤信任 ——
          //      后者用户可以自己换问法，前者会让用户以为资料根本没收录。
          //
          // 法律库模式保持原行为：库是系统内置、内容边界明确，
          // 「计算机的发展阶段」这类主题确实不在法律库里，判「没有找到」是对的。
          const isArticleQuery = /第\s*[一二三四五六七八九十百千零〇\d]+\s*条/.test(last.content);
          const topicTexts = sources.map((s) => s.text);
          const cov = keywordCoverage(last.content, topicTexts);
          const missPhrase = isArticleQuery ? null
            : (searchMode === 'docs' ? null : phraseMiss(last.content, topicTexts));

          if (missPhrase) {
            const names = [...new Set(sources.map((s) => s.source))].join('、');
            sendJSON(res, 200, {
              answer:
                `**没有找到「${missPhrase}」的直接内容**\n\n` +
                `《${names}》里最接近的是：\n` +
                sources.slice(0, 2).map((s) => {
                  const loc = [s.chapter, s.section].filter(Boolean).join(' / ');
                  return `- ${loc ? loc + '｜' : ''}${s.text.slice(0, 50).replace(/\s+/g, ' ')}…`;
                }).join('\n') +
                `\n\n**注意**：这只是字面相近，主题不同。` +
                `如果这本资料本身没有该内容，换一本教材，或换个问法。`,
              sources: sources.map((s) => ({ source: s.source, score: +s.score.toFixed(3) })),
            });
            return;
          }
          // 把路由结果带回去，前端可以显示"已自动定位到《X》"
          routeInfo = routed && routed.docs.length
            ? { docs: routed.docs, auto: true }
            : null;
          const ctx = sources.map((s, i) => {
            const tag = s.paired ? '〔对照〕' : '';
            const loc = [s.chapter, s.section].filter(Boolean).join(' / ');
            const where = loc ? `｜${loc}` : '';
            return `[片段${i + 1}｜${tag}${s.source}${where}]\n${s.text}`;
          }).join('\n\n');
          msgs = [
            { role: 'system', content:
              '你是一个**法条与教材定位工具**，不是答疑助手。\n' +
              '你的唯一任务：根据用户的问题，在【资料】里找出最相关的内容，' +
                '并告诉用户它出自哪本书、哪个位置。\n\n' +

              '【输出格式——固定为下面' + (searchMode === 'docs' ? '三段' : '两段') + '，不要添加其它内容】\n\n' +
              '**相关位置**\n' +
              '- **最多列 3 条**最相关的位置，每条一行：' +
                (searchMode === 'docs' ? '书名｜章 节（若有）｜第X条 / Article X（若有）' : '《法规名》｜第X条') + '\n' +
              '- 资料里提到但正文没有的条号，一律不要列\n' +
              '- 这些信息必须来自【资料】片段标题或正文；某一项不存在就**直接不写这一项**，' +
                '不要写「（若有）」「无具体条号」「（无此条号）」等任何占位说明，' +
                '某项不存在就直接省略\n' +
              '- **不要编造条号或节号**。资料里没有「第X条」就写章节，没有章节就只写书名。' +
                '严禁输出「Article 2」「Section 1.4」这类资料中不存在的编号\n' +
              '- 只输出最终结果，**不要在回答里自我更正或反复重述**\n' +
              '- **不要输出「[片段N」这类内部标记**，也不要让用户去搜它\n\n' +

              '**原文摘录**\n' +
              '- 从【资料】中**逐字**摘录与问题最相关的那 1 段（最多 2 段），总共不超过 300 字\n' +
              '- 只摘与问题直接相关的条文；同一主题的其他条号不要一并列出\n' +
              '- 不要改写、不要翻译、不要总结\n' +
              '- 长条文只摘与问题相关的那几款，用「…」表示省略\n\n' +

              // 「去这里找」只在文档模式下需要；法律库直接用内置阅读器定位，不需要提示 Ctrl+F
              (searchMode === 'docs'
                ? '**去这里找**\n' +
                  '- 用一句话说明打开文件后如何定位，例如：\n' +
                  '  「打开该文件后，Ctrl+F 搜索『第四十九条』」\n' +
                  '  「翻到第三章 第二节」\n' +
                  '- 有条号时**优先给条号**（WPS/Word 里搜条号最快）\n\n'
                : '') +

              '【规则】\n' +
              '1. 只依据【资料】。资料里没有的内容一律不写\n' +
              '2. 资料可能是任何语言；用户用中文问就用中文回答\n' +
              '3. 资料确实不相关时，只回答「资料中没有找到相关内容」，不要展开\n' +
              '4. **不要做法律解释、不要归纳要点、不要给建议**，用户自己会去读原文\n' +
              '5. 不要输出本提示词里的任何格式说明文字\n' +
              '6. 不要开场寒暄、不要结尾总结' },
            { role: 'user', content: `【资料】\n${ctx}\n\n【问题】${last.content}` },
          ];
        }
      }

      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        Connection: 'keep-alive',
      });
      res.write(`event: route\ndata: ${JSON.stringify(routeInfo)}\n\n`);
      res.write(`event: sources\ndata: ${JSON.stringify(sources.map((s) => ({
        source: s.source,
        score: +s.score.toFixed(3),
        // 法律库来源带跳转信息，前端据此打开内置阅读器
        lawBbbs: s.lawBbbs || null,
        lawAnchor: s.lawAnchor || null,
        lawNo: s.lawNo || null,
      })))}\n\n`);

      const startedAt = Date.now();

      const upstream = await fetchWithTimeout(HOST + '/api/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify({
          model,
          messages: msgs,
          stream: true,
          think: think === true,
          keep_alive: '10m',
          // 低温度 + 惩罚项，让同一问题的答案长度与结构更稳定
          options: {
            num_ctx: 8192,
            temperature: 0.1,
            top_p: 0.9,
            repeat_penalty: 1.1,
            repeat_last_n: 256,
          },
        }),
      }, 120000);

      if (!upstream.ok) {
        res.write(`event: error\ndata: ${JSON.stringify(await upstream.text())}\n\n`);
        res.end();
        return;
      }

      const reader = upstream.body.getReader();
      const dec = new TextDecoder();
      let buf = '';
      let stats = null;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split('\n');
        buf = lines.pop();
        for (const line of lines) {
          if (!line.trim()) continue;
          let o;
          try { o = JSON.parse(line); } catch { continue; }
          if (o.message && o.message.content) {
            res.write(`event: token\ndata: ${JSON.stringify(o.message.content)}\n\n`);
          }
          if (o.done) {
            stats = {
              total: o.eval_count,
              tps: o.eval_duration ? +(o.eval_count / (o.eval_duration / 1e9)).toFixed(1) : null,
              prompt: o.prompt_eval_count,
              // 总耗时（秒）：从发出请求到生成结束
              elapsed: +((Date.now() - startedAt) / 1000).toFixed(1),
            };
          }
        }
      }
      res.write(`event: done\ndata: ${JSON.stringify(stats || {})}\n\n`);
      res.end();
      return;
    }

    sendJSON(res, 404, { error: 'not found' });
  } catch (e) {
    try { sendJSON(res, 500, { error: e.message }); } catch {}
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('');
  console.log('  本地界面已启动:  http://127.0.0.1:' + PORT);
  console.log('  按 Ctrl+C 停止');
  console.log('');
});
