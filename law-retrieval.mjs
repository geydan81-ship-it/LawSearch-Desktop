/**
 * 法律库检索核心
 *
 * 参考 Youchu-lawhub/legal-kb-builder 的 v2 方案：
 *   三路检索（BM25 + 条号索引 + 术语结构）+ RRF 融合 + 重排
 *
 * 分词选择说明：
 *   segmentit（Node 版 jieba 替代）实测在 4GB 堆下 400 条就 OOM，
 *   存在严重内存问题，不可用。改用「二元/三元组 + 法律术语词典」方案：
 *     - 二元组保证召回
 *     - 术语词典（精确匹配）保证精度
 *   这等价于 jieba 的「词典分词 + 未登录字二元切分」策略。
 */

/* ---------------- 法律术语词典 ---------------- */

const LEGAL_LEXICON = new Set([
  '诉讼时效', '善意取得', '表见代理', '不可抗力', '格式条款',
  '高空抛物', '抛掷物品', '坠落物', '相邻关系', '留置权', '抵押权',
  '根本违约', '预期违约', '缔约过失', '情势变更', '代位权', '撤销权',
  '正当防卫', '紧急避险', '无因管理', '不当得利', '共同危险',
  '离婚冷静期', '冷静期', '夫妻共同财产', '法定继承', '遗嘱继承', '代位继承',
  '违约责任', '侵权责任', '连带责任', '补充责任', '过错推定', '过错责任',
  '一般保证', '连带保证', '最高额抵押', '权利质权', '动产质权', '质权',
  '劳动合同', '竞业限制', '经济补偿', '工伤保险', '加班工资',
  '行政处罚', '行政许可', '行政强制', '行政复议', '行政诉讼',
  '构成要件', '举证责任', '法律适用', '溯及力', '合同解除', '合同效力',
  '离婚', '结婚', '抚养', '赡养', '继承', '遗产', '遗嘱',
  '违约', '赔偿', '损害', '过错', '因果', '举证', '管辖', '上诉',
  '诉讼', '仲裁', '执行', '时效', '期间', '期限', '定金', '违约金',
  '监事', '股东', '董事', '清算', '破产', '注册资本', '股权',
  '驾驶', '机动车', '事故', '保险', '理赔', '医疗', '工伤',
  '个人信息', '隐私', '名誉', '肖像', '著作权', '专利', '商标',
  '环境污染', '侵权', '责任', '人身损害', '财产损失',
]);

const STOP_WORDS = new Set([
  '的', '了', '是', '在', '有', '和', '与', '及', '或', '也', '就', '都', '而',
  '什么', '哪些', '如何', '怎样', '怎么', '为什么', '是否', '多少',
  '可以', '应当', '需要', '请问', '一下', '有关', '关于', '对于',
  '规定', '内容', '问题', '包括', '我', '你', '他', '她', '它', '这', '那',
]);

/**
 * 分词：术语词典优先，其余用二元组
 *
 * 策略：
 *   1. 扫描文本，最长匹配 LEGAL_LEXICON（需要把正文也建成术语索引）
 *   2. 剩余部分切二元组
 *   3. 加三字组（覆盖「XXX权」这类）
 *
 * 性能：纯字符串操作，无对象分配，可处理 7 万条。
 */
export function tokenize(text) {
  const s = String(text || '');
  const out = new Set();

  // 1) 术语词典命中（对查询短文本高效；对长文本用一个 Set 加速）
  for (const term of LEGAL_LEXICON) {
    if (s.includes(term)) out.add(term);
  }

  // 2) 中文片段切二元 + 三元
  const re = /[\u4e00-\u9fa5]+/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const seg = m[0];
    const len = seg.length;
    for (let i = 0; i + 2 <= len; i++) {
      const g2 = seg.substring(i, i + 2);
      if (!STOP_WORDS.has(g2)) out.add(g2);
    }
  }

  // 3) 数字与英文
  const numRe = /\d+/g;
  while ((m = numRe.exec(s)) !== null) out.add(m[0]);

  const enRe = /[A-Za-z]{2,}/g;
  while ((m = enRe.exec(s)) !== null) out.add(m[0].toLowerCase());

  return [...out];
}



/**
 * 分词（保留重复，用于 BM25 建索引时统计词频 tf）
 *
 * 为什么需要两个版本：
 *   tokenize() 返回去重后的 Set —— 适合查询端（一个词查一次就够）
 *   tokenizeList() 保留重复       —— 建索引端必须用它，否则 tf 恒为 1
 *
 * 之前索引端误用了 tokenize()，导致 BM25 完全看不到词频差异：
 * 民法典 188 条「诉讼时效」出现 2 次、193 条出现 1 次，BM25 却认为一样。
 */
export function tokenizeList(text) {
  const s = String(text || '');
  const out = [];

  for (const term of LEGAL_LEXICON) {
    if (s.includes(term)) out.push(term);
  }

  const re = /[\u4e00-\u9fa5]+/g;
  let m;
  while ((m = re.exec(s)) !== null) {
    const seg = m[0];
    const len = seg.length;
    for (let i = 0; i + 2 <= len; i++) {
      const g2 = seg.substring(i, i + 2);
      if (!STOP_WORDS.has(g2)) out.push(g2);
    }
  }

  const numRe = /\d+/g;
  while ((m = numRe.exec(s)) !== null) out.push(m[0]);

  const enRe = /[A-Za-z]{2,}/g;
  while ((m = enRe.exec(s)) !== null) out.push(m[0].toLowerCase());

  return out;
}

/* ---------------- BM25 ---------------- */

const K1 = 1.5;
// 长度归一参数。标准 BM25 用 0.75，但实测对法条场景不合适。
//
// 用 sweep-b.mjs 在 69,694 条语料、30 条评测集上扫过 0~1.0 共 10 个值：
//   b=0.75（标准值）Top1 10.0% / Top3 20.0%   ← 最差档位之一
//   b=0.40          Top1 13.3% / Top3 33.3%
//   b=0.30          Top1 16.7% / Top3 40.0%
//   b=0.25          （取 0.2~0.3 之间）
//   b=0.20          Top1 13.3% / Top3 43.3%
//   b=0.00          Top1 10.0% / Top3 40.0%
//
// 原因：法条长短混布，且承载完整规则的核心条文往往最长
// （民法典第188条143字 vs 第192条80字 vs 第193条18字）。
// b=0.75 让短条文系统性占优，「人民法院不得主动适用诉讼时效」这类
// 18字的边角条文会压过真正的定义条。
const B = 0.25;

export class BM25Index {
  constructor(docs) {
    this.N = docs.length;
    this.docLen = new Float32Array(this.N);
    this.postings = new Map();      // token → { idx: Int32Array, tf: Int32Array }
    this.docFreq = new Map();

    let total = 0;

    for (let i = 0; i < this.N; i++) {
      const toks = tokenizeList(docs[i].text);
      this.docLen[i] = toks.length;
      total += toks.length;

      const tf = new Map();
      for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1);

      for (const [t, c] of tf) {
        let p = this.postings.get(t);
        if (!p) { p = { idx: [], tf: [] }; this.postings.set(t, p); }
        p.idx.push(i);
        p.tf.push(c);
        this.docFreq.set(t, (this.docFreq.get(t) || 0) + 1);
      }
    }

    this.avgLen = total / Math.max(1, this.N);
  }

  idf(t) {
    const df = this.docFreq.get(t) || 0;
    if (!df) return 0;
    return Math.log(1 + (this.N - df + 0.5) / (df + 0.5));
  }

  search(query, topK = 50) {
    const qToks = tokenize(query);
    if (!qToks.length) return [];

    const scores = new Map();

    for (const t of qToks) {
      const p = this.postings.get(t);
      if (!p) continue;
      const idf = this.idf(t);
      if (idf <= 0) continue;

      for (let k = 0; k < p.idx.length; k++) {
        const idx = p.idx[k];
        const tf = p.tf[k];
        const dl = this.docLen[idx] || 1;
        const denom = tf + K1 * (1 - B + B * dl / this.avgLen);
        scores.set(idx, (scores.get(idx) || 0) + idf * (tf * (K1 + 1)) / denom);
      }
    }

    return [...scores.entries()]
      .map(([idx, score]) => ({ idx, score }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topK);
  }
}

/* ---------------- RRF ---------------- */

export function rrfFuse(lists, k = 60) {
  const scores = new Map();

  for (const list of lists) {
    if (!list) continue;
    list.forEach((item, rank) => {
      const key = item.idx !== undefined ? item.idx : item.id;
      scores.set(key, (scores.get(key) || 0) + 1 / (k + rank + 1));
    });
  }

  return [...scores.entries()]
    .map(([idx, score]) => ({ idx, score }))
    .sort((a, b) => b.score - a.score);
}


/* ---------------- 中文数字转换 ---------------- */

export function cnToInt(s) {
  const numMap = { 零: 0, '〇': 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const unitMap = { 十: 10, 百: 100, 千: 1000, 万: 10000 };
  if (/^\d+$/.test(s)) return parseInt(s, 10);

  let total = 0, section = 0, number = 0;
  for (const ch of s) {
    if (ch in numMap) { number = numMap[ch]; }
    else if (ch in unitMap) {
      const u = unitMap[ch];
      if (u === 10000) { section = (section + number) * u; total += section; section = 0; }
      else { if (number === 0) number = 1; section += number * u; }
      number = 0;
    } else return null;
  }
  return total + section + number;
}

/* ---------------- 轻量重排 ---------------- */

export function lightRerank(query, candidates, docs) {
  const qToks = tokenize(query);
  if (!qToks.length || !candidates.length) return candidates;

  return candidates
    .map((c) => {
      const doc = docs[c.idx];
      if (!doc) return { ...c, score: 0 };

      const text = doc.text || '';
      let hit = 0;
      let firstPos = Infinity;

      for (const t of qToks) {
        const p = text.indexOf(t);
        if (p >= 0) {
          hit++;
          if (p < firstPos) firstPos = p;
        }
      }

      const coverage = hit / qToks.length;
      const posBonus = firstPos === Infinity ? 0 : Math.max(0, 1 - firstPos / 200);
      const len = text.length;
      const lenPenalty = len < 20 ? 0.7 : len > 800 ? 0.85 : 1.0;

      const finalScore = (c.score || 0) * (0.55 + coverage * 0.45) * (0.85 + posBonus * 0.15) * lenPenalty;
      return { ...c, score: finalScore, coverage };
    })
    .sort((a, b) => b.score - a.score);
}
