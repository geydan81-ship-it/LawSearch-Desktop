/**
 * 国家法律法规数据库爬取器
 *
 * 数据来源：https://flk.npc.gov.cn（全国人大常委会办公厅）
 *
 * 流程：
 *   1. POST /law-search/search/list 拉法规列表（分类 + 时效性 + 分页）
 *   2. GET  /law-search/download/pc?bbbs=X&format=wps 拿到签名直链
 *   3. 下载 .docx
 *   4. 用 Python 解析成结构化 JSON（章/节/条）
 *   5. 存入 data/laws/
 *
 * 支持：断点续传、增量更新、进度显示、限速
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = process.env.LAWB_ROOT || path.resolve(APP_DIR, '..');
const DATA_DIR = process.env.LAWB_DATA || path.join(ROOT, 'data');
const LAWS_DIR = path.join(DATA_DIR, 'laws');
const CACHE_DIR = path.join(DATA_DIR, '.law-cache');

const API_BASE = 'https://flk.npc.gov.cn';
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';

/* ---------------- 分类定义 ---------------- */

// 官方分类 codeId；一级分组 → 二级细分类
export const CATEGORIES = [
  {
    key: 'constitution', name: '宪法',
    ids: [100],
    children: [],
  },
  {
    key: 'law', name: '法律',
    ids: [101, 102, 110, 120, 130, 140, 150, 155, 160, 170, 180, 190, 195, 200],
    children: [
      { name: '宪法相关法', ids: [110] },
      { name: '民法商法', ids: [120] },
      { name: '行政法', ids: [130] },
      { name: '经济法', ids: [140] },
      { name: '社会法', ids: [150] },
      { name: '刑法', ids: [155] },
      { name: '诉讼与非诉讼程序法', ids: [160] },
      { name: '其他法律', ids: [170] },
      { name: '法律解释', ids: [180] },
      { name: '有关法律问题和重大问题的决定', ids: [190] },
      { name: '修正案', ids: [195] },
      { name: '修改、废止的决定', ids: [200] },
    ],
  },
  {
    key: 'regulation', name: '行政法规',
    ids: [201, 210, 215],
    children: [
      { name: '行政法规', ids: [210] },
      { name: '修改、废止的决定', ids: [215] },
    ],
  },
  {
    key: 'supervision', name: '监察法规',
    ids: [220],
    children: [],
  },
  {
    key: 'judicial', name: '司法解释',
    ids: [311, 320, 330, 340, 350],
    children: [
      { name: '高法司法解释', ids: [320] },
      { name: '高检司法解释', ids: [330] },
      { name: '联合发布司法解释', ids: [340] },
      { name: '修改、废止的决定', ids: [350] },
    ],
  },
  {
    key: 'local', name: '地方法规',
    ids: [221, 222, 230, 260, 270, 290, 295, 300, 305, 310],
    children: [],
  },
];

/**
 * 时效性代码（实测确认，2026-11）：
 *   1 = 有效
 *   2 = 已修改
 *   3 = 有效（新颁布的法）
 *   4 = 尚未生效（施行日期在未来）
 *
 * 注意：官方接口的返回值可能滞后（施行了还标 3/4），
 * 所以入库时用 resolveValidity() 再按日期校验一次。
 */
export const VALIDITY = { 1: '有效', 2: '已修改', 3: '有效', 4: '尚未生效' };

/**
 * 结合 sxx 代码 + 施行日期，算出真实时效性。
 * 施行日期在未来 → 尚未生效；已过 → 以代码为准（3 视为有效）。
 */
export function resolveValidity(sxx, sxrq) {
  const today = new Date();
  today.setHours(0, 0, 0, 0);

  let effectiveFuture = false;
  if (sxrq) {
    const d = new Date(sxrq + 'T00:00:00');
    if (!isNaN(d.getTime()) && d > today) effectiveFuture = true;
  }

  if (effectiveFuture) return '尚未生效';

  const code = Number(sxx);
  if (code === 2) return '已修改';
  if (code === 4) {
    // 代码说未生效但日期已过 → 说明数据滞后，按已生效处理
    return '有效';
  }
  return '有效';
}

/**
 * 官方「法律」类下的二级细分类。
 * 注意：这个映射会随官方调整变化（例如 155 早年是刑法，现在是生态环境法），
 * 所以爬取时会先用 fetchCategoryMap() 从接口动态覆盖。
 */
export const FALLBACK_CODE_MAP = {
  100: '宪法',
  110: '宪法相关法', 120: '民法商法', 130: '行政法', 140: '经济法',
  150: '社会法', 155: '生态环境法', 160: '刑法', 170: '诉讼与非诉讼程序法',
  180: '法律解释', 190: '有关法律问题和重大问题的决定', 195: '修正案', 200: '修改、废止的决定',
  210: '行政法规', 215: '修改、废止的决定',
  220: '监察法规',
  230: '地方性法规', 260: '自治条例', 270: '单行条例',
  290: '经济特区法规', 295: '浦东新区法规', 300: '海南自由贸易港法规', 305: '法规性决定', 310: '修改、废止的决定',
  320: '高法司法解释', 330: '高检司法解释', 340: '联合发布司法解释', 350: '修改、废止的决定',
};

/** 从官方接口读取最新的分类映射 */
export async function fetchCategoryMap() {
  try {
    const r = await fetch(`${API_BASE}/law-search/search/enumData`, {
      headers: { 'User-Agent': UA, 'Referer': API_BASE + '/' },
    });
    const j = await r.json();
    const map = {};
    const walk = (node) => {
      if (node && node.codeId != null && node.name) map[node.codeId] = node.name;
      (node?.children || []).forEach(walk);
    };
    walk(j?.data?.flfgfl);
    return Object.keys(map).length ? map : FALLBACK_CODE_MAP;
  } catch {
    return FALLBACK_CODE_MAP;
  }
}

/* ---------------- 工具 ---------------- */

function log(msg) { console.log(msg); }

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function fmtBytes(b) {
  if (b >= 1024 ** 2) return (b / 1024 ** 2).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(0) + ' KB';
  return b + ' B';
}

function drawBar(cur, total, extra = '') {
  const pct = total > 0 ? (cur / total) * 100 : 0;
  const w = 26;
  const filled = Math.max(0, Math.min(w, Math.round((pct / 100) * w)));
  const bar = '█'.repeat(filled) + '░'.repeat(w - filled);
  process.stdout.write(`\r  [${bar}] ${String(cur).padStart(4)}/${total} (${pct.toFixed(1)}%) ${extra}`.padEnd(110));
}

/* ---------------- HTTP ---------------- */

async function postJSON(url, body) {
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': UA,
      'Accept': 'application/json, text/plain, */*',
      'Origin': API_BASE,
      'Referer': API_BASE + '/',
    },
    body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return r.json();
}

async function downloadFile(url, dest) {
  const r = await fetch(url, { headers: { 'User-Agent': UA } });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length < 100) throw new Error('文件过小，可能无效');
  fs.writeFileSync(dest, buf);
  return buf.length;
}

/* ---------------- 列表拉取 ---------------- */

/**
 * 拉取某一分类下的全部法规（现行有效）
 * @param {number[]} codeIds 分类 ID
 * @param {object} opts
 */
export async function fetchLawList(codeIds, opts = {}) {
  const {
    validity = [1, 3],      // 有效 + 尚未生效
    pageSize = 50,
    maxPages = 200,
    onProgress = null,
  } = opts;

  const all = [];
  let page = 1;
  let total = null;

  while (page <= maxPages) {
    const body = {
      searchRange: 1,
      sxrq: [],
      gbrq: [],
      searchType: 2,
      sxx: validity,
      gbrqYear: [],
      flfgCodeId: codeIds,
      zdjgCodeId: [],
      searchContent: '',
      orderByParam: { order: '-1', sort: '' },
      pageNum: page,
      pageSize,
    };

    let j;
    for (let retry = 0; retry < 3; retry++) {
      try {
        j = await postJSON(`${API_BASE}/law-search/search/list`, body);
        break;
      } catch (e) {
        if (retry === 2) throw e;
        await sleep(1500 * (retry + 1));
      }
    }

    if (j.code !== 200) throw new Error(`接口返回 ${j.code}: ${j.msg}`);
    if (total === null) total = j.total;

    const rows = j.rows || [];
    all.push(...rows);
    if (onProgress) onProgress(all.length, total);

    if (all.length >= total || !rows.length) break;
    page += 1;
    await sleep(300);   // 温和限速
  }

  return { total, rows: all };
}

/* ---------------- 下载 + 解析 ---------------- */

async function downloadDocx(bbbs, destDocx) {
  const meta = await postJSON(
    `${API_BASE}/law-search/download/pc?bbbs=${bbbs}&format=wps`,
    null
  ).catch(async () => {
    // 这个接口是 GET，上面的 POST 会失败，改用 GET
    const r = await fetch(`${API_BASE}/law-search/download/pc?bbbs=${bbbs}&format=wps`, {
      headers: { 'User-Agent': UA, 'Referer': API_BASE + '/' },
    });
    return r.json();
  });

  if (meta.code !== 200 || !meta.data?.url) {
    throw new Error(`获取下载链接失败：${meta.msg || 'unknown'}`);
  }

  return downloadFile(meta.data.url, destDocx);
}

async function downloadDocxGet(bbbs, destDocx) {
  const r = await fetch(`${API_BASE}/law-search/download/pc?bbbs=${bbbs}&format=wps`, {
    headers: { 'User-Agent': UA, 'Referer': API_BASE + '/' },
  });
  const meta = await r.json();
  if (meta.code !== 200 || !meta.data?.url) {
    throw new Error(`获取下载链接失败：${meta.msg || 'unknown'}`);
  }
  return downloadFile(meta.data.url, destDocx);
}

function findPython() {
  const candidates = [
    process.env.LAWB_PYTHON,
    path.join(ROOT, 'runtime', 'python', 'python.exe'),
    'C:\\Users\\Pancake\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\runtime\\primary-runtime\\dependencies\\python\\python.exe',
    'python',
  ].filter(Boolean);
  for (const p of candidates) {
    try { if (p === 'python' || fs.existsSync(p)) return p; } catch {}
  }
  return 'python';
}

function parseDocx(pythonExe, docxPath) {
  return new Promise((resolve, reject) => {
    const script = path.join(APP_DIR, 'law_parse.py');
    const child = spawn(pythonExe, [script, docxPath], { windowsHide: true });

    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) return reject(new Error(err.slice(0, 300) || `解析退出码 ${code}`));
      try {
        resolve(JSON.parse(out));
      } catch (e) {
        reject(new Error('解析结果不是 JSON：' + out.slice(0, 200)));
      }
    });
  });
}

/* ---------------- 主流程 ---------------- */

function loadMeta() {
  try { return JSON.parse(fs.readFileSync(META_FILE, 'utf8')); }
  catch { return { laws: {}, updatedAt: null }; }
}

function saveMeta(meta) {
  fs.mkdirSync(LAWS_DIR, { recursive: true });
  meta.updatedAt = new Date().toISOString();
  fs.writeFileSync(META_FILE, JSON.stringify(meta, null, 1), 'utf8');
}

/**
 * 爬取入口
 * @param {object} opts
 *   - categoryKeys: 要爬的分类 key 数组
 *   - validity: 时效性数组
 *   - limit: 最多下载几部（测试用）
 *   - incremental: 是否增量（跳过已存在且日期未变的）
 *   - onEvent: 进度回调 (type, payload) => void
 */
export async function crawl(opts = {}) {
  const {
    categoryKeys = ['constitution', 'law', 'regulation', 'supervision', 'judicial'],
    validity = [1, 3],
    limit = 0,
    incremental = true,
    delayMs = 400,
    dataDir = null,
    pythonExe: pythonOverride = null,
    onEvent = () => {},
  } = opts;

  // 调用方可以显式指定输出目录（服务端调用时用 DATA_DIR）
  const outDataDir = dataDir || DATA_DIR;
  const outLawsDir = path.join(outDataDir, 'laws');
  const outCacheDir = path.join(outDataDir, '.law-cache');
  const outMetaFile = path.join(outLawsDir, '_meta.json');

  fs.mkdirSync(outLawsDir, { recursive: true });
  fs.mkdirSync(outCacheDir, { recursive: true });

  const readMetaAt = () => {
    try { return JSON.parse(fs.readFileSync(outMetaFile, 'utf8')); }
    catch { return { laws: {}, updatedAt: null }; }
  };
  const writeMetaAt = (m) => {
    m.updatedAt = new Date().toISOString();
    fs.writeFileSync(outMetaFile, JSON.stringify(m, null, 1), 'utf8');
  };

  const meta = readMetaAt();
  const pythonExe = pythonOverride || findPython();

  const cats = CATEGORIES.filter((c) => categoryKeys.includes(c.key));

  // 拉取最新的分类名称映射（官方会调整，如 155 从「刑法」改成「生态环境法」）
  onEvent('phase', { text: '获取分类映射…' });
  const codeMap = await fetchCategoryMap();
  onEvent('phase', { text: `分类映射 ${Object.keys(codeMap).length} 项` });

  /* 1. 拉列表 */
  onEvent('phase', { text: '正在获取法规列表…' });
  let allRows = [];
  for (const cat of cats) {
    onEvent('phase', { text: `获取「${cat.name}」列表…` });
    const { total, rows } = await fetchLawList(cat.ids, {
      validity,
      onProgress: (n, t) => onEvent('listProgress', { name: cat.name, current: n, total: t }),
    });
    onEvent('listDone', { name: cat.name, count: rows.length, total });

    // 标记一级分类 + 细分类（用官方最新名称）
    for (const r of rows) {
      r._group = cat.name;
      r._subgroup = codeMap[r.flfgCodeId] || cat.name;
    }
    allRows.push(...rows);
    await sleep(500);
  }

  // 去重（同一部可能在多个分类里）
  const seen = new Set();
  allRows = allRows.filter((r) => {
    if (seen.has(r.bbbs)) return false;
    seen.add(r.bbbs);
    return true;
  });

  onEvent('phase', { text: `共 ${allRows.length} 部法规待处理` });

  /* 2. 逐部下载解析 */
  let todo = allRows;
  if (incremental) {
    todo = allRows.filter((r) => {
      const old = meta.laws[r.bbbs];
      if (!old) return true;
      // 公布日期变了就重下
      return old.gbrq !== r.gbrq;
    });
    const skipped = allRows.length - todo.length;
    if (skipped > 0) onEvent('phase', { text: `增量模式：跳过 ${skipped} 部未变更的` });
  }

  if (limit > 0 && todo.length > limit) {
    todo = todo.slice(0, limit);
    onEvent('phase', { text: `限制模式：只处理前 ${limit} 部` });
  }

  let ok = 0;
  let fail = 0;
  const failed = [];

  for (let i = 0; i < todo.length; i++) {
    const row = todo[i];
    const label = row.title?.slice(0, 28) || row.bbbs;
    onEvent('item', {
      index: i + 1, total: todo.length,
      title: row.title, group: row._group, subgroup: row._subgroup,
      status: 'downloading',
    });
    drawBar(i + 1, todo.length, label);

    const docx = path.join(outCacheDir, `${row.bbbs}.docx`);
    try {
      await downloadDocxGet(row.bbbs, docx);

      const parsed = await parseDocx(pythonExe, docx);

      const record = {
        bbbs: row.bbbs,
        title: row.title,
        gbrq: row.gbrq,                    // 公布日期
        sxrq: row.sxrq,                    // 施行日期
        sxx: row.sxx,                      // 时效性代码
        validity: resolveValidity(row.sxx, row.sxrq),
        zdjgName: row.zdjgName || '',      // 制定机关
        flxz: row.flxz || '',              // 法规性质
        group: row._group,
        subgroup: row._subgroup,
        ...parsed,                         // { meta, toc, blocks, articleCount }
        fetchedAt: new Date().toISOString(),
      };

      fs.writeFileSync(path.join(outLawsDir, `${row.bbbs}.json`), JSON.stringify(record), 'utf8');
      meta.laws[row.bbbs] = {
        title: row.title, gbrq: row.gbrq, group: row._group, subgroup: row._subgroup,
        articleCount: parsed.articleCount || 0,
        savedAt: new Date().toISOString(),
      };

      try { fs.unlinkSync(docx); } catch {}

      ok++;
      onEvent('item', {
        index: i + 1, total: todo.length, title: row.title,
        status: 'ok', articles: parsed.articleCount,
      });
    } catch (e) {
      fail++;
      failed.push({ title: row.title, bbbs: row.bbbs, error: e.message });
      onEvent('item', {
        index: i + 1, total: todo.length, title: row.title,
        status: 'fail', error: e.message,
      });
      try { fs.unlinkSync(docx); } catch {}
    }

    // 每 20 部存一次进度
    if ((i + 1) % 20 === 0) writeMetaAt(meta);

    await sleep(delayMs);
  }

  process.stdout.write('\n');
  writeMetaAt(meta);

  onEvent('done', { ok, fail, skipped: allRows.length - todo.length, failed });
  return { ok, fail, total: allRows.length, skipped: allRows.length - todo.length, failed };
}

/* ---------------- CLI ---------------- */

const isMain = process.argv[1] && process.argv[1].endsWith('law-crawler.mjs');
if (isMain) {
  const args = process.argv.slice(2);
  const getArg = (name, def) => {
    const i = args.indexOf('--' + name);
    return i >= 0 && args[i + 1] ? args[i + 1] : def;
  };

  const opts = {
    categoryKeys: (getArg('categories', 'constitution,law,regulation,supervision,judicial')).split(','),
    limit: Number(getArg('limit', '0')),
    incremental: getArg('incremental', 'true') !== 'false',
    delayMs: Number(getArg('delay', '400')),
    onEvent: (type, p) => {
      if (type === 'phase') log(`\n  ${p.text}`);
      else if (type === 'listProgress') { /* 静默 */ }
      else if (type === 'listDone') log(`  「${p.name}」共 ${p.count} 部`);
      else if (type === 'item' && p.status === 'fail') log(`\n  ✗ ${p.title}: ${p.error}`);
      else if (type === 'done') {
        log('');
        log(`  完成：成功 ${p.ok}，失败 ${p.fail}，跳过 ${p.skipped}`);
        if (p.failed?.length) {
          log('  失败清单：');
          p.failed.slice(0, 10).forEach((f) => log(`    - ${f.title}: ${f.error}`));
        }
      }
    },
  };

  log('');
  log('  ══════════════════════════════════════════════');
  log('   国家法律法规数据库 · 爬取工具');
  log('  ══════════════════════════════════════════════');
  log(`  分类：${opts.categoryKeys.join(', ')}`);
  log(`  限制：${opts.limit > 0 ? opts.limit + ' 部' : '全部'}`);
  log(`  增量：${opts.incremental ? '是' : '否'}`);

  crawl(opts).catch((e) => {
    log('\n  爬取失败：' + e.message);
    process.exit(1);
  });
}
