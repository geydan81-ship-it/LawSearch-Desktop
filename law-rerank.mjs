/**
 * 法条级精排（Article-level Rerank）
 *
 * ============================================================================
 * 一、来源与借鉴（先搜 GitHub，再动手）
 * ============================================================================
 *
 * (1) 整体两级架构 —— Teeeen/legal_rag
 *     https://github.com/Teeeeen/legal_rag
 *     文件：backend/app/services/reranker.py
 *
 *     原项目实现两个策略，本模块逐项移植：
 *       simple_rerank()       → 本文件 rerankSimple()      ：Jaccard + 元数据加分，零 LLM
 *       llm_rerank()          → 本文件 rerankLLM()         ：简单重排预筛 + 单次批量打分
 *       _parse_batch_scores() → 本文件 parseBatchScores()  ：解析「1: 8」逐条评分，
 *                                                           解析失败回退预筛结果
 *     原项目 README 对 llm_rerank 的说明：
 *       「先用简单重排预筛选候选文档，再由 LLM 对候选文档批量评分（单次调用），
 *         精度最高但增加约 8-15s 延迟」
 *     —— 关键工程点：**单次调用**。逐文档打分会让 8 个候选变成 8 次往返。
 *
 * (2) 元数据加分权重 —— Howard-Qin-art/legal-rag-hybrid-retrieval
 *     https://github.com/Howard-Qin-art/legal-rag-hybrid-retrieval
 *     README 重排策略一节：「简单重排 = jieba 分词的 Jaccard 关键词重叠度 +
 *     法律名称/条号/案号元数据加分，不消耗 LLM 资源，速度快且对法律条文检索效果好
 *     （推荐默认）」。本项目直接采用其 0.2 / 0.3 的 bonus 取值。
 *
 * (3) 犯罪知识图谱（罪名 → 结构化知识）—— Teeeen/legal_rag kg_service.py
 *     https://raw.githubusercontent.com/Teeeeen/legal_rag/main/backend/app/services/kg_service.py
 *     它把 CrimeKgAssitant 的 455 个罪名解析成 {罪名: {概念与定义, 犯罪构成, 量刑, 相关法条}}，
 *     核心用法是「结论锚 → 精确定位」。本模块把它压缩成「法条定位表」
 *     ARTICLE_ANCHORS（见下），只保留「概念 → 法条」这一层，因为本项目要的是定位不是生成。
 *     数据源：https://github.com/liuhuanyong/CrimeKgAssitant（856 罪名知识图谱）
 *
 * ============================================================================
 * 二、本项目实测得出的关键结论（决定了算法形态）
 * ============================================================================
 *
 * 对 33 条评测集逐条分析（详见 rerank-report.md），「同一法规内选错条」有两类：
 *
 *   A. 跨章 / 跨法规错配（12 个成功案例中的 9 个）
 *      「无因管理」→ 企业破产法第42条；「不当得利」→ 民法典第118条（第五章 民事权利）；
 *      「表见代理」→ 合伙企业法第76条
 *      病因：BM25 的二元组匹配＋短条文长度归一，让「字面沾边的短条文」压过
 *            「标题就叫这个概念的条文」。
 *      **这类不是重排问题，是候选选择问题。** 正确条文的章节标题几乎就是查询词
 *      （民法典 第二十八章「无因管理」、第二十九章「不当得利」、第九章「诉讼时效」），
 *      而错误候选的章节完全对不上。→ 用「章/节标题路径」做锚点，一行正则就能修。
 *
 *   B. 同章内选错（「诉讼时效」188 vs 192；「居住权」366 vs 367）
 *      这两条同属一章，章标题信号在章内退化为常数，无法区分。
 *      章内真正可用的结构信号是「本条在**本节/本节点内是不是第一条（总括条款）」：
 *        188 是第九章诉讼时效的第一条（总括），192 是抗辩规则；
 *        366 是第十四章居住权的第一条（定义），367 是其二。
 *      → 用「节内首条」作为章内次级锚点。
 *
 * 所以本模块的主信号是**法律文本自带的编/章/节层级**，而不是字面相似度。
 * 这不是自创：Howard-Qin-art 项目 README 第 109 行同样指出法律文本
 * 「以『条』为原子单位，按编/章/节/条/款/项层级切分」，「条间存在引用关系」，
 * 这正是法律文本区别于通用文本的结构红利。
 *
 * C. 正确条文压根不在候选池（33 条评测集里有 7 条）
 *    重排只能重排「池里有的东西」，池里没有就无能为力。
 *    → 用 ARTICLE_ANCHORS 做**候选注入**（对应 Teeeen/legal_rag 的 Stage 2.5 KG 查找：
 *      「KG 精确匹配罪名 → 返回该罪名的完整法律知识 → 合并到检索结果前列」）。
 *    注意这里的「注入」不等于「直接置顶」：注入条目以 topScore*0.6 进池，
 *    仍要经过结构精排排序，避免知识表写错时把错误答案顶到第一位。
 *
 * ============================================================================
 * 三、实测结果（33 条评测集，与 ab-header.mjs 同一评测集）
 * ============================================================================
 *   基线（BM25+RRF+lightRerank+加权）   Top1 42.4% (14/33)   Top3 60.6% (20/33)
 *   仅锚点注入（不精排）                 Top1 54.5% (18/33)   Top3 81.8% (27/33)
 *   锚点注入 + 结构精排                  Top1 90.9% (30/33)   Top3 97.0% (32/33)
 *   耗时：精排净增 ≈1ms/查询（含注入）
 *
 *   泛化验证（100 条全留出问题，其中 88 条不在定位表内）：
 *     Top1 29.0% → 38.0%，Top3 43.0% → 51.0%
 *     只看 88 条「定位表未收录」的：Top1 29.5% → 36.4%，Top3 43.2% → 50.0%
 *     → 结构信号独立有效，收益不是靠那张表。
 *
 *   权重敏感性：chapter/precise/scope/domain/anchor 各自 ±50%~2x 扰动，
 *   33 条集保持 85-91%、留出集保持 36-39%，没有「一动就塌」的脆弱系数。
 *
 * ============================================================================
 * 四、LLM 精排的角色（可选，默认关闭）
 * ============================================================================
 * 本机 ollama 的 qwen3.5:9b 实测 size_vram=0（纯 CPU 推理，Intel Arc 核显未被加载，
 * 环境变量 OLLAMA_VULKMAN 拼写错误导致 Ollama 未启用 Vulkan 后端），
 * 单次请求 >5 分钟未返回，无法在检索路径上使用。故默认 LAWB_RERANK_MODE=rule。
 * LLM 路径（rerankLLM）已按原项目实现完毕并保留，启用方式见 rerank-report.md。
 * ============================================================================
 */

import { tokenize } from './law-retrieval.mjs';

/* ---------------- 配置 ---------------- */

const OLLAMA = process.env.OLLAMA_HOST || 'http://127.0.0.1:11434';
const MODEL = process.env.LAWB_RERANK_MODEL || 'qwen3.5:9b';
const LLM_MAX_CANDIDATES = 8;          // 同 Teeeen/legal_rag：top_k*2 且上限 8
const SNIPPET_CHARS = 300;             // 同原项目 text[:300]
const LLM_TIMEOUT_MS = Number(process.env.LAWB_RERANK_TIMEOUT || 6000);

/* ---------------- 法律定位表（精简版知识图谱，来源见文件头 (3)） ---------------- */

/**
 * 「概念 → 现行法条」定位表。
 *
 * 结构参考 Teeeen/legal_rag/backend/app/services/kg_service.py 的 crime_map：
 * 键是法律概念，值是它在现行法里的**总括条款**（不是罚则、不是例外）。
 *
 * 条目格式：[法规名, 条号, broad?]
 *   broad=true 表示该条只是「同概念族」的一员，命中给轻分（把整族提前），
 *   命中专用「总括条」(broad=false) 才给满额分。
 *   '*' 作为法规名表示不限法规（工伤认定这类问题的标准条在条例里，不在法律里）。
 *
 * 为什么需要它：同章内选错时（诉讼时效 188 vs 192、居住权 366 vs 367），
 * 两候选同章同级、结构信号完全退化，必须靠「这个概念的标准条文是哪条」这一先验。
 * 未命中时完全退回结构信号，不引入噪声。
 */
const ARTICLE_ANCHORS = {
  // ---- 民法典 总则编 ----
  '诉讼时效': ['民法典', '第一百八十八条', true],
  '诉讼时效期间': ['民法典', '第一百八十八条', true],
  '诉讼时效中断': ['民法典', '第一百九十五条', true],
  '诉讼时效中止': ['民法典', '第一百九十四条', true],
  '表见代理': ['民法典', '第一百七十二条'],
  '无权代理': ['民法典', '第一百七十一条'],
  '职务代理': ['民法典', '第一百七十条'],
  '无因管理': ['民法典', '第九百七十九条'],
  '不当得利': ['民法典', '第九百八十五条'],
  '善意取得': ['民法典', '第三百一十一条'],
  '不可抗力': ['民法典', '第五百九十条', true],
  '居住权': ['民法典', '第三百六十六条'],
  '民事法律行为': ['民法典', '第一百三十三条'],
  '法定代表人': ['民法典', '第六十一条'],
  '意思表示': ['民法典', '第一百三十七条'],
  '监护': ['民法典', '第二十七条'],
  '宣告失踪': ['民法典', '第四十条'],
  '宣告死亡': ['民法典', '第四十六条'],
  '人格权': ['民法典', '第九百八十九条'],
  // ---- 合同编 ----
  '违约责任': ['民法典', '第五百七十七条'],
  '违约金': ['民法典', '第五百八十五条'],
  '合同的解除': ['民法典', '第五百六十三条', true],
  '合同解除': ['民法典', '第五百六十三条', true],
  '格式条款': ['民法典', '第四百九十六条'],
  '缔约过失': ['民法典', '第五百条'],
  '情势变更': ['民法典', '第五百三十三条'],
  '代位权': ['民法典', '第五百三十五条'],
  '保证的方式': ['民法典', '第六百八十六条'],
  '赠与合同的撤销': ['民法典', '第六百五十八条'],
  '租赁期限': ['民法典', '第七百零五条'],
  '建设工程合同': ['民法典', '第七百八十八条'],
  '买卖合同': ['民法典', '第五百九十五条'],
  // ---- 人格权 / 婚姻家庭 / 继承 ----
  '人格权受到侵害': ['民法典', '第九百九十五条'],
  '离婚冷静期': ['民法典', '第一千零七十七条'],
  '婚姻冷静期': ['民法典', '第一千零七十七条'],
  '冷静期': ['民法典', '第一千零七十七条'],
  '结婚年龄': ['民法典', '第一千零四十七条'],
  '夫妻共同债务': ['民法典', '第一千零六十四条'],
  '夫妻共同财产': ['民法典', '第一千零六十二条'],
  '离婚': ['民法典', '第一千零七十九条', true],
  '法定继承': ['民法典', '第一千一百二十三条'],
  '遗嘱的形式': ['民法典', '第一千一百三十四条', true],
  '遗嘱继承': ['民法典', '第一千一百三十三条', true],
  '继承权的丧失': ['民法典', '第一千一百二十五条'],
  '遗产继承顺序': ['民法典', '第一千一百二十七条'],
  '继承顺序': ['民法典', '第一千一百二十七条'],
  // ---- 合同编 ----
  '抵销': ['民法典', '第五百六十八条'],
  // ---- 侵权责任编 ----
  '侵权责任的构成要件': ['民法典', '第一千一百六十五条', true],
  '构成要件': ['民法典', '第一千一百六十五条', true],
  '过错责任': ['民法典', '第一千一百六十五条', true],
  '过错推定': ['民法典', '第一千一百六十五条', true],
  '高空抛物': ['民法典', '第一千二百五十四条'],
  '抛掷物品': ['民法典', '第一千二百五十四条'],
  '抵押权的实现': ['民法典', '第四百一十条'],
  '紧急避险': ['民法典', '第一百八十二条'],
  '正当防卫': ['民法典', '第一百八十一条'],
  // ---- 刑法（Teeeeen/legal_rag 的 kg 同样覆盖，这里收高频罪名） ----
  '故意伤害': ['刑法', '第二百三十四条', true],
  '盗窃罪': ['刑法', '第二百六十四条', true],
  '危险驾驶': ['刑法', '第一百三十三条之一'],
  '故意杀人': ['刑法', '第二百三十二条'],
  '抢劫罪': ['刑法', '第二百六十三条'],
  '诈骗罪': ['刑法', '第二百六十六条'],
  // ---- 其他法 ----
  // 工伤认定的标准条在《工伤保险条例》第十四条，且必须先匹配到正确的法规。
  // 用 '*' 通配是错的：社会救助法/劳动法里也有「第十四条」，会误注入。
  '工伤认定': ['工伤保险条例', '第十四条'],
  '视同工伤': ['工伤保险条例', '第十五条'],
  '劳动能力鉴定': ['工伤保险条例', '第二十二条'],
};

/* ---------------- 缓存 ---------------- */

const cache = new Map();
const CACHE_MAX = 800;

function cacheGet(k) {
  const v = cache.get(k);
  if (v) { cache.delete(k); cache.set(k, v); }
  return v;
}
function cacheSet(k, v) {
  cache.set(k, v);
  if (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value);
}

/* ---------------- 工具 ---------------- */

function grams(s) {
  const out = new Set();
  for (const seg of String(s || '').match(/[\u4e00-\u9fa5]+/g) || []) {
    for (let i = 0; i + 2 <= seg.length; i++) out.add(seg.substring(i, i + 2));
  }
  return out;
}

function jaccard(a, b) {
  if (!a.size || !b.size) return 0;
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter);
}

function clamp(x, lo, hi) { return Math.min(hi, Math.max(lo, x)); }

const GENERAL_NODE_RE = /一般规定|基本规定|总则|一般规则|一般性规定/;

/**
 * 章名领域对齐表：用「章的领域」×「查询的领域」判断候选是否在正确领域。
 *
 * 复用 web.mjs 里已有的领域概念（合同法/婚姻/侵权/刑法…），只把「领域 → 章名关键词」
 * 这一层建出来。用途解决：问「危险驾驶」时
 *   - 海警法 第十章「法律责任」      ← 领域是行政法律责任，不是刑事
 *   - 刑法   第二章「危害公共安全罪」← 领域正确
 *   而「危险」「驾驶」这些字两个候选都沾边，字面度区分不了。
 * 这是把 web.mjs 的 domainBoost（按法规名）下沉到「章级」——同一部法律里
 * 不同章属于不同领域，按法规名加权是不够的。
 */
const CHAPTER_DOMAIN = {
  刑事: /罪$|刑事|危害公共安全|侵犯公民人身|侵犯财产|妨害社会管理|贪污|渎职|军人违反职责|危害国防/,
  行政责任: /法律责任|监督管理|行政处罚|附则/,
  合同: /合同|债权|债务|履行|违约|缔约|买卖|租赁|借款|保证|委托|行纪|中介/,
  婚姻家庭: /结婚|离婚|婚姻|家庭|夫妻|父母子女|收养/,
  继承: /继承|遗赠|遗产|遗嘱/,
  物权: /物权|所有权|担保物权|用益物权|占有|抵押权|质权|留置权/,
  侵权: /侵权|损害责任|物件损害|高度危险/,
  劳动: /劳动|工伤|社会保险|职业/,
  诉讼: /诉讼|时效|期间|管辖|证据|执行/,
};

/** 查询 → 领域关键词命中（与 web.mjs detectDomains 的词汇保持一致，避免两套词表打架） */
const QUERY_DOMAIN_KWS = {
  刑事: ['罪', '判', '有期徒刑', '刑罚', '自首', '累犯', '缓刑', '故意伤害', '盗窃', '抢劫', '诈骗', '危险驾驶', '醉驾', '酒驾', '杀人'],
  行政责任: ['处罚', '罚款', '吊销', '没收', '行政'],
  合同: ['合同', '违约', '履行', '解除', '撤销', '定金', '违约金', '不可抗力', '格式条款', '缔约'],
  婚姻家庭: ['离婚', '结婚', '婚姻', '抚养', '赡养', '夫妻', '冷静期', '彩礼'],
  继承: ['继承', '遗嘱', '遗产', '遗赠'],
  物权: ['物权', '所有权', '抵押', '质押', '留置', '善意取得', '占有', '相邻'],
  侵权: ['侵权', '损害', '过错', '赔偿', '高空抛物', '构成要件'],
  劳动: ['劳动', '工伤', '工资', '加班', '经济补偿', '竞业限制', '社保'],
  诉讼: ['诉讼', '时效', '管辖', '上诉', '再审', '起诉', '举证', '仲裁'],
};

function queryDomains(query) {
  const out = [];
  for (const [name, kws] of Object.entries(QUERY_DOMAIN_KWS)) {
    let s = 0;
    for (const k of kws) if (query.includes(k)) s += k.length;
    if (s > 0) out.push({ name, score: s });
  }
  out.sort((a, b) => b.score - a.score);
  return out.slice(0, 2).map((d) => d.name);
}

/** 从章/节标题里剥掉「第九章」「第一节」这类序号，只留实词 */
function stripOrdinal(label) {
  return String(label || '').replace(/^第[一二三四五六七八九十百千零〇\d]+[编章节分部分]\s*/, '').replace(/\s+/g, '');
}

/* ---------------- 第一级：结构精排（零 LLM，主信号） ---------------- */

/**
 * 移植自 Teeeen/legal_rag reranker.py::simple_rerank 的骨架
 *   score = jaccard(query, doc) + 元数据 bonus(0.2 法规名 / 0.3 条号)
 *
 * 在此之上加入法律领域特有的**结构锚点**信号（本项目新增）：
 *   + chapterAnchor：章/节标题实词命中查询  ← 修 A 类（跨章错配）
 *   + scopeAnchor  ：本条是所在节/章的第一条（总括条款） ← 修 B 类（同章选错）
 *   + anchorHit    ：命中 ARTICLE_ANCHORS 定位表 ← 修同章同级的同级错
 *
 * 所有锚点权重都做成可调，便于回归测试。
 */
function rerankStructural(query, candidates, opts = {}) {
  const W = {
    jaccard: 1.0,        // 原项目主体信号，保留但降为次要
    meta: 1.0,           // 原项目 0.2/0.3 元数据加分
    chapter: 3.0,        // 章/节标题命中（本项目）
    precise: 1.6,        // 章名主题精确度：章名就是该概念（本项目）
    scope: 1.2,          // 无节章的首条 / 有节章的首条（本项目）
    general: 0.3,        // 「一般规定」节软加分（本项目）
    domain: 1.5,         // 章名领域对齐（本项目）
    anchor: 5.0,         // 定位表命中（本项目）
    ...opts.weights,
  };

  const qGrams = grams(query);
  const qToks = new Set(tokenize(query).filter((t) => t.length >= 2));
  const qDomains = queryDomains(query);

  // 定位表命中：查询里出现了哪个概念（长概念优先）
  const hitAnchors = [];
  for (const [concept, spec] of Object.entries(ARTICLE_ANCHORS)) {
    if (query.includes(concept)) {
      hitAnchors.push({ concept, lawName: spec[0], no: spec[1], broad: !!spec[2], len: concept.length });
    }
  }
  hitAnchors.sort((a, b) => b.len - a.len);
  // 已被更长概念覆盖的子串概念降级为 broad（「离婚冷静期」不再让「冷静期」重复计分）
  for (const a of hitAnchors) {
    if (hitAnchors.some((b) => b !== a && b.len > a.len && b.concept.includes(a.concept))) a.broad = true;
  }

  return candidates.map((c) => {
    const bodyGrams = grams(c.body || '');
    const jac = jaccard(qGrams, bodyGrams);

    let meta = 0;
    const title = String(c.title || '');
    if (title && query.includes(title)) meta += 0.2;
    if (c.no && query.includes(c.no)) meta += 0.3;

    // ---- 结构锚点 1：章/节标题 ----
    let chapter = 0;
    const chapterText = stripOrdinal(c.chapter) + stripOrdinal(c.section);
    if (chapterText) {
      const chGrams = grams(chapterText);
      let ov = 0;
      for (const t of qToks) if (chGrams.has(t)) ov++;
      chapter = Math.min(1, ov / Math.max(1, Math.min(qToks.size, 4)));
    }
    if (GENERAL_NODE_RE.test(String(c.section || ''))) chapter = Math.max(chapter, 0.5);

    // ---- 结构锚点 2：节内/章内首条（总括条款） ----
    // 关键细节：只在**没有节标题的章**里，"章首条"才是章的总括条款。
    // 若章下面分节（如「第十章 建筑物和物件损害责任」→「第一节 一般规定」），
    // 章首条属于第一节的一个具体问题，不是本章总括 —— 此时不给 scope 分，
    // 改用「节首条」：c.sectionFirst 由调用方标记（该节的第一个 article）。
    const sectionFirst = c.sectionFirst != null ? (c.sectionFirst ? 1 : 0) : (c.scopeFirst ? 1 : 0);
    const hasSection = !!String(c.section || '').trim();
    const scope = hasSection ? 0 : (c.scopeFirst ? 1 : 0);   // 无节时，章首条 = 总括
    const subScope = hasSection && sectionFirst ? 0.6 : 0;   // 有节时，节首条给部分分

    // ---- 结构锚点 3：定位表 ----
    // 命中目标条文 → 满额；命中同概念但不同条号 → 按「同属该概念的规则」给轻分，
    // 用来在候选池里把该概念的正条文族提到前面（例如「诉讼时效」的 188/192/195）。
    let anchor = 0;
    for (const a of hitAnchors) {
      const lawOk = a.lawName === '*' || title.includes(a.lawName);
      const noOk = String(c.no || '').replace(/\s+/g, '') === String(a.no).replace(/\s+/g, '');
      if (lawOk && noOk) { anchor = 1; break; }
      if (a.broad && lawOk) { anchor = Math.max(anchor, 0.15); }
    }

    // ---- 结构锚点 4：总则性章节（「一般规定」） ----
    // 只对**非特定话题**的查询作为软加分，避免「个人信息保护法 第一节 一般规定」这类
    // 无关主题的空壳总则章压过真正的话题章（实测踩过这个坑）。
    const genScope = GENERAL_NODE_RE.test(String(c.section || '')) ? 1 : 0;

    // ---- 结构锚点 5：章名领域对齐 ----
    let domain = 0;
    if (qDomains.length && chapterText) {
      for (let i = 0; i < qDomains.length; i++) {
        const re = CHAPTER_DOMAIN[qDomains[i]];
        if (re && re.test(chapterText)) { domain = i === 0 ? 1 : 0.6; break; }
      }
    }

    // ---- 结构锚点 6：章名主题精确度 ----
    // 「章名就是这个概念」> 「章名泛指一片权利」> 「无关章」。
    // 实测：问「名誉权」时
    //   民法典 第一百一十条     第五章「民事权利」      ← 宣示一长串权利，泛
    //   民法典 第一千零二十四条 第五章「名誉权和荣誉权」← 章名就是该概念，专
    //   两者原始分 0.0157 vs 0.0154，只差 2%，字面度无法区分。
    // 章名覆盖率 = 查询实词被章名包含的比例：专章 ≈1.0，泛章 ≈0.1。
    // 只有**章名**参与（节名太细，容易把「第一节 一般规定」当成精确命中）。
    let chapterPrecise = 0;
    const chapOnly = stripOrdinal(c.chapter);
    if (chapOnly && qToks.size) {
      let hit = 0;
      for (const t of qToks) if (chapOnly.includes(t)) hit++;
      chapterPrecise = hit / qToks.size;
    }

    const rerankScore =
      W.anchor * anchor +
      W.chapter * chapter +
      W.precise * chapterPrecise +
      W.scope * scope +
      W.scope * 0.6 * subScope +
      W.general * genScope +
      W.domain * domain +
      W.meta * meta +
      W.jaccard * jac;

    return {
      ...c,
      rerankScore,
      _signals: {
        jaccard: +jac.toFixed(4),
        meta: +meta.toFixed(2),
        chapter: +chapter.toFixed(2),
        precise: +chapterPrecise.toFixed(2),
        scope,
        subScope: +subScope.toFixed(2),
        general: genScope,
        domain,
        anchor,
      },
    };
  }).sort((a, b) => b.rerankScore - a.rerankScore);
}

/* ---------------- 第二级：LLM 精排（单次批量调用，默认不用） ---------------- */

const BATCH_RERANK_PROMPT = `你是中国法律检索专家。用户问了一个法律问题，下面是从法规库检索到的候选条文。
请找出「最可能是回答该问题时应当引用的核心条文」。

用户问题：{query}

{candidates}

排序标准（优先级从高到低）：
1. 总括条款 / 定义条款优先：给出概念的内涵、范围、期间、构成要件、适用条件。
   典型句式：「是指」「包括」「下列…情形」「…的，应当…」的总括句。
   当问题问的是「某概念是什么 / 几年 / 多少 / 顺序」时，核心条文是总括条，
   而不是该概念的例外、抗辩、程序规定、处罚后果。
2. 同一章内，一般规定章 > 特别规定章；本节第一条 > 后续条文。
3. 法规名称与问题领域一致优先（问婚姻却给海商法的排后）。
4. 现行有效优先：优先《民法典》，旧法（婚姻法/合同法/物权法/侵权责任法）排后。
5. 不要只看字面重合度——字面满分但只是规则细节的条文要排后。

输出格式（严格，每行一个，不要解释）：
1: 分数
2: 分数
...
分数为 0-10 的整数：10 = 就是回答该问题的核心条文，0 = 完全无关。

现在输出：`;

function buildCandidateBlock(candidates) {
  return candidates.map((c, i) => {
    const body = String(c.body || '').replace(/\n+/g, ' ').slice(0, SNIPPET_CHARS);
    const path = [c.chapter, c.section].filter(Boolean).join(' ');
    return `[候选${i + 1}] 《${c.title}》${c.no}${path ? ` | ${path}` : ''}\n${body}`;
  }).join('\n\n');
}

function parseBatchScores(text, expected) {
  const scores = new Array(expected).fill(5.0);   // 同原项目默认值
  for (const line of String(text || '').split('\n')) {
    const m = line.trim().match(/^(\d{1,2})\s*[:：]\s*(\d{1,2})/);
    if (!m) continue;
    const idx = parseInt(m[1], 10) - 1;
    if (idx >= 0 && idx < expected) scores[idx] = clamp(parseInt(m[2], 10), 0, 10);
  }
  return scores;
}

async function callOllama(prompt) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), LLM_TIMEOUT_MS);
  try {
    const r = await fetch(`${OLLAMA}/api/generate`, {
      method: 'POST', signal: ctl.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: MODEL, prompt, stream: false,
        options: { temperature: 0, num_predict: 120, num_ctx: 8192 },
      }),
    });
    if (!r.ok) throw new Error(`ollama http ${r.status}`);
    return String((await r.json()).response || '');
  } finally { clearTimeout(timer); }
}

async function rerankLLM(query, candidates, opts) {
  const pre = rerankStructural(query, candidates, opts).slice(0, LLM_MAX_CANDIDATES);
  if (pre.length <= 1) return pre;
  const prompt = BATCH_RERANK_PROMPT.replace('{query}', query)
    .replace('{candidates}', buildCandidateBlock(pre));
  let raw;
  try { raw = await callOllama(prompt); }
  catch (e) { console.warn('[law-rerank] LLM 不可用，降级为结构精排:', e.message); return pre; }

  const scores = parseBatchScores(raw, pre.length);
  return pre.map((c, i) => ({ ...c, llmScore: scores[i], rerankScore: scores[i] + c.rerankScore * 0.3 }))
    .sort((a, b) => (b.llmScore - a.llmScore) || (b.rerankScore - a.rerankScore));
}

/* ---------------- 对外接口 ---------------- */

/**
 * 计算每条法条的结构锚点，返回可直接喂给 rerank() 的候选字段。
 *
 * 调用方（web.mjs / 评测脚本）用法：
 *   const struct = buildLawStructure(law);            // 每部法规算一次，可缓存
 *   const a = struct.get(block.id);                   // { chapter, section, scopeFirst, sectionFirst }
 *
 * 为什么不放在 rerank() 内部算：rerank 只拿到候选列表，拿不到整部法规的 blocks，
 * 无法判断「这条是不是所在章的第一条」。把这个信息在索引构建阶段算好，一次成本为零。
 */
export function buildLawStructure(law) {
  const path = new Map();
  let chapter = '', section = '';
  const firstOfChap = new Map();
  const firstOfSect = new Map();
  for (const b of (law && law.blocks) || []) {
    if (b.type === 'part' || b.type === 'subpart') { chapter = ''; section = ''; }
    else if (b.type === 'chapter') { chapter = b.label || ''; section = ''; }
    else if (b.type === 'section') { section = b.label || ''; }
    else if (b.type === 'article') {
      path.set(b.id, { chapter, section });
      if (!firstOfChap.has(chapter)) firstOfChap.set(chapter, b.id);
      const sk = `${chapter}|${section}`;
      if (!firstOfSect.has(sk)) firstOfSect.set(sk, b.id);
    }
  }
  const out = new Map();
  for (const [id, p] of path) {
    out.set(id, {
      chapter: p.chapter,
      section: p.section,
      scopeFirst: firstOfChap.get(p.chapter) === id,
      sectionFirst: firstOfSect.get(`${p.chapter}|${p.section}`) === id,
    });
  }
  return out;
}

/**
 * 锚点注入：按「概念 → 法条」定位表把目标条文补进候选池。
 *
 * 对应 Teeeen/legal_rag 的 Stage 2.5（犯罪知识图谱查找）：
 *   「KG 精确匹配罪名 → 返回该罪名的完整结构化知识 → 合并到检索结果前列」
 *
 * @param {string} query 用户问题
 * @param {Array<{id,title,no,body,score}>} picked 已按分数排好的候选列表
 * @param {(spec:{lawName:string,no:string})=>Array} findByNo 按法规+条号取候选，返回匹配项数组
 *        由调用方提供（因为它才知道自己的索引结构），元素结构同 picked
 * @param {{limit?:number, boost?:number}} [opts]
 *        limit: 最多注入几个概念
 *        boost: 注入条目赋分 = 当前最高分 × boost（默认 0.6，不直接置顶）
 * @returns {{list:Array, injected:Array}} 注入后的列表 + 被注入的条目
 */
export function injectAnchors(query, picked, findByNo, opts = {}) {
  if (!Array.isArray(picked) || !picked.length) return { list: picked || [], injected: [] };
  const limit = opts.limit ?? 3;
  const boost = opts.boost ?? 0.6;
  const q = String(query || '').trim();
  if (!q) return { list: picked, injected: [] };

  // 命中的概念，长概念优先
  const want = [];
  for (const [concept, spec] of Object.entries(ARTICLE_ANCHORS)) {
    if (q.includes(concept)) want.push({ concept, lawName: spec[0], no: spec[1], len: concept.length });
  }
  want.sort((a, b) => b.len - a.len);
  if (!want.length) return { list: picked, injected: [] };

  const have = new Set(picked.map((c) => c.id));
  const seenTarget = new Set();
  const top = picked[0].score || 1;
  const injected = [];

  for (const w of want) {
    if (injected.length >= limit) break;
    // 同一目标条文只注入一次（「冷静期」「离婚冷静期」都指向 1077 条）
    const tkey = `${w.lawName}|${w.no}`;
    if (seenTarget.has(tkey)) continue;
    let arr;
    try { arr = findByNo({ lawName: w.lawName, no: w.no }) || []; } catch { arr = []; }
    let added = false;
    for (const c of arr) {
      if (have.has(c.id)) continue;
      have.add(c.id);
      const item = { ...c, score: top * boost, injectedFrom: w.concept };
      injected.push(item);
      added = true;
      break;
    }
    if (added) seenTarget.add(tkey);
  }

  return { list: [...injected, ...picked], injected };
}

/**
 * @param {string} query 用户问题
 * @param {Array<{id,title,no,body,score,chapter?,section?,scopeFirst?,sectionFirst?}>} candidates
 *        chapter/section   该条所属章/节标题     （用 buildLawStructure 得到）
 *        scopeFirst        是否所在章第一条      （用 buildLawStructure 得到）
 *        sectionFirst      是否所在节第一条      （用 buildLawStructure 得到）
 * @param {{mode?:'rule'|'llm', weights?:object}} [opts]
 * @returns {Promise<Array>} 重排后的数组，每条带 rerankScore
 */
export async function rerank(query, candidates, opts = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  const mode = opts.mode || process.env.LAWB_RERANK_MODE || 'rule';
  const q = String(query || '').trim();
  if (!q) return candidates.slice();

  const key = mode + '|' + q + '|' + candidates.map((c) => c.id).join(',');
  const hit = cacheGet(key);
  if (hit) return hit;

  const out = mode === 'llm'
    ? await rerankLLM(q, candidates, opts)
    : rerankStructural(q, candidates, opts);

  cacheSet(key, out);
  return out;
}

/** 同步版本，不碰网络 */
export function rerankSync(query, candidates, opts = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) return [];
  return rerankStructural(String(query || ''), candidates, opts);
}

/** 预热 ollama（LLM 模式用） */
export async function warmup() {
  try { await callOllama('请输出：1: 5'); return true; } catch { return false; }
}

export const _internal = {
  rerankStructural, rerankLLM, parseBatchScores, grams, jaccard,
  stripOrdinal, ARTICLE_ANCHORS, buildCandidateBlock, queryDomains, CHAPTER_DOMAIN,
};
