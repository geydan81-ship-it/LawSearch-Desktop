/**
 * 法律术语规范化
 *
 * 移植自 Teeeen/legal_rag（github.com/Teeeeen/legal_rag）
 * backend/app/services/query_rewriter.py
 *
 * 原项目 README 对这项优化的说明：
 *   用户说「打人怎么判」，但法律条文写的是「故意伤害罪」；
 *   用户说「酒驾」，法律写「危险驾驶」。
 *   法律领域口语和正式术语之间的鸿沟极大，
 *   「偷东西」vs「盗窃罪」、「老赖」vs「失信被执行人」。
 *
 * 原实现的关键细节（我最初手写同义词表时没做对的地方）：
 *   按 key 长度降序匹配，避免短 key 误替换长词的子串。
 */

/** 口语 → 法律术语（原项目 21 组，完整保留） */
export const LEGAL_TERM_MAP = {
  '打人': '故意伤害',
  '杀人': '故意杀人',
  '偷东西': '盗窃',
  '抢东西': '抢劫',
  '骗钱': '诈骗',
  '借钱不还': '民间借贷纠纷',
  '欠钱不还': '民间借贷纠纷',
  '离婚分财产': '离婚财产分割',
  '拖欠工资': '劳动报酬争议',
  '不发工资': '劳动报酬争议',
  '开除': '解除劳动合同',
  '辞退': '解除劳动合同',
  '碰瓷': '敲诈勒索',
  '闯红灯': '违反交通信号灯',
  '酒驾': '危险驾驶',
  '醉驾': '危险驾驶',
  '撞人': '交通肇事',
  '卖假货': '销售伪劣产品',
  '老赖': '失信被执行人',
  '网贷': '网络借贷',
  '高利贷': '民间借贷利率',
};

/**
 * 将口语化表述替换为标准法律术语
 *
 * 与原项目实现逐行对应：
 *   1. 按 key 长度降序排列，优先匹配更长的口语词
 *   2. 目标术语已存在于 query 中时不替换（避免重复）
 */
export function normalizeLegalTerms(query) {
  let result = String(query || '');

  const sorted = Object.entries(LEGAL_TERM_MAP)
    .sort((a, b) => b[0].length - a[0].length);

  for (const [colloquial, formal] of sorted) {
    if (result.includes(colloquial) && !result.includes(formal)) {
      result = result.split(colloquial).join(formal);
    }
  }

  return result;
}
