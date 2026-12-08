"""
把国家法律法规数据库的 docx 解析成阅读器可用的结构化 JSON。

输出结构（供前端折叠式阅读器使用）：

{
  "meta": { "title":..., "promulgated":..., "effective":..., "subtitle":... },
  "toc": [                       # 折叠大纲
    { "type":"part",  "label":"第一编 总则",  "id":"p1" },
    { "type":"chapter", "label":"第一章 基本规定", "id":"c1" },
    { "type":"section", "label":"第一节 一般规定", "id":"s1" }
  ],
  "blocks": [                    # 按顺序的正文块
    { "type":"part|chapter|section", "label":..., "id":... },
    { "type":"article", "no":"第一条", "noNum":1, "text":"...", "id":"a1" },
    { "type":"text", "text":"..." }        # 非条文的说明文字
  ],
  "articleCount": 1260
}

用法：python law_parse.py <docx 路径>
"""

import sys
import re
import json

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass


# ---------- 中文数字转换 ----------

CN_NUM = {'零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
          '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}
CN_UNIT = {'十': 10, '百': 100, '千': 1000, '万': 10000}


def cn_to_int(s):
    """中文数字 → 整数，支持到万。失败返回 None。"""
    s = s.strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)

    total = 0
    section = 0
    number = 0
    for ch in s:
        if ch in CN_NUM:
            number = CN_NUM[ch]
        elif ch in CN_UNIT:
            unit = CN_UNIT[ch]
            if unit == 10000:
                section = (section + number) * unit
                total += section
                section = 0
            else:
                if number == 0:
                    number = 1
                section += number * unit
            number = 0
        else:
            return None
    return total + section + number


# ---------- 标题识别 ----------

# 第X编 / 第X分编
RE_PART = re.compile(r'^第([一二三四五六七八九十百千零〇\d]+)(编|分编)[\s　]*(.*)$')
# 第X章
RE_CHAPTER = re.compile(r'^第([一二三四五六七八九十百千零〇\d]+)章[\s　]*(.*)$')
# 第X节
RE_SECTION = re.compile(r'^第([一二三四五六七八九十百千零〇\d]+)节[\s　]*(.*)$')
# 第X条
RE_ARTICLE = re.compile(r'^第([一二三四五六七八九十百千零〇\d]+)条[\s　]*(.*)$', re.S)

# 目录行（带点线）
RE_TOC_LINE = re.compile(r'[\.·…]{3,}\s*\d*\s*$')
# 「目 录」标题
RE_TOC_HEAD = re.compile(r'^目\s*录$')


def clean(s):
    """清理空白和全角空格"""
    s = s.replace('\u3000', ' ').replace('\xa0', ' ')
    s = re.sub(r'[ \t]+', ' ', s)
    return s.strip()


def parse(docx_path):
    import docx
    from docx.oxml.ns import qn

    d = docx.Document(docx_path)

    def eastasia_font(p):
        """
        取段落的中文字体。
        按「字符数最多的 run」判断——公文体例里，
        「第二十二条」用小号黑体 run，正文用无字体的 run 继承 Normal。
        若取第一个 run 会把整段误判成黑体。
        """
        # 1) 找出显式设置的 run，按文字长度加权
        from collections import Counter
        c = Counter()
        for r in p.runs:
            try:
                rpr = r._element.rPr
                if rpr is not None and rpr.rFonts is not None:
                    f = rpr.rFonts.get(qn('w:eastAsia'))
                    if f and r.text.strip():
                        c[f] += len(r.text.strip())
            except Exception:
                pass

        # 2) 显式字体覆盖了大部分文字 → 用它
        total = sum(c.values())
        textLen = len(p.text.strip())
        if c:
            best, bestLen = c.most_common(1)[0]
            if textLen == 0 or bestLen / max(1, textLen) >= 0.5:
                return best

        # 3) 否则回退到 Normal 样式（正文默认）
        try:
            st = d.styles['Normal']
            if st.element.rPr is not None and st.element.rPr.rFonts is not None:
                return st.element.rPr.rFonts.get(qn('w:eastAsia'))
        except Exception:
            pass
        return c.most_common(1)[0][0] if c else None

    def explicit_font(p):
        """只看显式字体（不回退），用于区分「条号黑了」和「正文继承默认」"""
        for r in p.runs:
            try:
                rpr = r._element.rPr
                if rpr is not None and rpr.rFonts is not None:
                    f = rpr.rFonts.get(qn('w:eastAsia'))
                    if f:
                        return f
            except Exception:
                pass
        return None

    paras = [p.text.strip() for p in d.paragraphs]
    fonts = [eastasia_font(p) for p in d.paragraphs]
    explicitFonts = [explicit_font(p) for p in d.paragraphs]

    # ---- 1. 找标题和通过日期 ----
    title = ''
    subtitle = ''
    body_start = 0

    non_empty = [(i, p) for i, p in enumerate(paras) if p.strip()]
    if non_empty:
        title = clean(non_empty[0][1])
        # 第二段常是「（2020年5月28日...通过）」
        if len(non_empty) > 1 and re.match(r'^[（(]', non_empty[1][1]):
            subtitle = clean(non_empty[1][1])
            body_start = non_empty[1][0] + 1
        else:
            body_start = non_empty[0][0] + 1

    # ---- 2. 定位正文起点（跳过目录） ----
    # 目录的特征：从「目 录」之后开始，连续一大段都是章节标题，中间没有条文。
    # 正文的特征：章节标题后面会紧跟条文。
    #
    # 做法：如果发现「目 录」标题，就从它之后找第一个条文（第X条）的位置，
    # 那个位置之前属于目录区，跳过。
    def is_heading(t):
        t = clean(t)
        return bool(RE_PART.match(t) or RE_CHAPTER.match(t) or RE_SECTION.match(t))

    def is_article(t):
        return bool(RE_ARTICLE.match(clean(t)))

    skip_until = body_start

    has_toc_head = any(RE_TOC_HEAD.match(clean(p)) for p in paras[body_start:body_start + 60])
    if has_toc_head:
        # 找「目 录」之后第一个条文
        first_article = None
        for j in range(body_start, len(paras)):
            if is_article(paras[j]):
                first_article = j
                break
        if first_article is not None:
            # 在条文之前，找最后一个章节标题；正文从这里开始
            last_heading_before = None
            for j in range(first_article - 1, body_start, -1):
                if is_heading(paras[j]):
                    last_heading_before = j
                    break
            if last_heading_before is not None:
                skip_until = last_heading_before
            else:
                skip_until = first_article
    else:
        # 没有「目 录」标记：用「连续标题行 > 6 行且无条文」判断目录区
        run_start = None
        run_count = 0
        for j in range(body_start, len(paras)):
            t = clean(paras[j])
            if not t:
                continue
            if is_heading(t):
                if run_start is None:
                    run_start = j
                run_count += 1
            else:
                if run_count >= 6 and run_start is not None:
                    # 这一大段标题是目录
                    skip_until = j
                break
        if run_count >= 6 and run_start is not None:
            # 一直到条文前的最后标题
            for j in range(run_start, len(paras)):
                if is_article(paras[j]):
                    last_h = None
                    for k in range(j - 1, run_start - 1, -1):
                        if is_heading(paras[k]):
                            last_h = k
                            break
                    if last_h is not None:
                        skip_until = last_h
                    break

    # ---- 3. 逐段解析 ----
    blocks = []
    toc = []
    counters = {'part': 0, 'subpart': 0, 'chapter': 0, 'section': 0, 'article': 0}
    article_nums = []

    # 逐段解析：条文保留原始段落结构
    # 原文里「（一）（二）」都是一段一行，不能拼成一段
    merged = []
    i = skip_until
    buf = None
    while i < len(paras):
        t = paras[i].strip()
        if not t:
            i += 1
            continue

        c = clean(t)
        if not c:
            i += 1
            continue

        m_art = RE_ARTICLE.match(c)
        m_part = RE_PART.match(c)
        m_ch = RE_CHAPTER.match(c)
        m_sec = RE_SECTION.match(c)

        if m_art:
            if buf:
                merged.append(buf)
            first = m_art.group(2).strip()
            buf = {
                'type': 'article',
                'no': '第' + m_art.group(1) + '条',
                'noNum': cn_to_int(m_art.group(1)),
                'noFont': explicitFonts[i] or '黑体',   # 条号字体（通常是黑体）
                # paragraphs 保留原文的分行；text 是拼接版（用于搜索和向量化）
                'paragraphs': [first] if first else [],
                'paraFonts': [fonts[i]],
            }
        elif m_part or m_ch or m_sec:
            if buf:
                merged.append(buf)
                buf = None
            if m_part:
                subtype = 'subpart' if m_part.group(2) == '分编' else 'part'
                merged.append({'type': subtype, 'label': c, 'font': fonts[i] or None})
            elif m_ch:
                merged.append({'type': 'chapter', 'label': c, 'font': fonts[i] or None})
            else:
                merged.append({'type': 'section', 'label': c, 'font': fonts[i] or None})
        elif buf:
            # 条文下面的一个独立段落（如「（一）…」「根据…」）
            buf['paragraphs'].append(c)
            buf['paraFonts'].append(fonts[i])
        else:
            merged.append({'type': 'text', 'text': c, 'font': fonts[i] or None})
        i += 1

    if buf:
        merged.append(buf)

    # 补上 text 字段（段落用换行连接，供检索和摘要使用）
    for b in merged:
        if b.get('type') == 'article':
            ps = b.get('paragraphs') or []
            b['text'] = '\n'.join(ps)

    # ---- 4. 生成 id 和 toc ----
    for b in merged:
        if b['type'] == 'article':
            counters['article'] += 1
            b['id'] = 'a' + str(counters['article'])
            if b['noNum']:
                article_nums.append(b['noNum'])
        elif b['type'] in ('part', 'subpart', 'chapter', 'section'):
            counters[b['type']] += 1
            b['id'] = b['type'][0] + str(counters[b['type']])
            toc.append({'type': b['type'], 'label': b['label'], 'id': b['id']})
        blocks.append(b)

    # 去掉开头的孤立说明文字（如「目 录」残留）
    while blocks and blocks[0]['type'] == 'text' and len(blocks[0]['text']) < 10:
        blocks.pop(0)

    # 统计正文字体：排除章节标题和条号行，只看正文段落
    from collections import Counter
    fontCounter = Counter()
    for i, p in enumerate(d.paragraphs):
        t = p.text.strip()
        if not t:
            continue
        # 跳过章节标题
        ct = clean(t)
        if RE_PART.match(ct) or RE_CHAPTER.match(ct) or RE_SECTION.match(ct):
            continue
        # 跳过条号开头的段（条号本身是黑体，不代表正文）
        isArticleHead = bool(RE_ARTICLE.match(ct))
        f = fonts[i]
        if not f:
            continue
        # 条文首段只算「条号之后」的部分，其它段正常算
        weight = len(t)
        if isArticleHead:
            m = RE_ARTICLE.match(ct)
            weight = len(m.group(2)) if m and m.group(2) else 0
        if weight > 0:
            fontCounter[f] += weight

    bodyFont = fontCounter.most_common(1)[0][0] if fontCounter else None

    return {
        'meta': {
            'title': title,
            'subtitle': subtitle,
            'bodyFont': bodyFont,
            'fontStats': dict(fontCounter),
        },
        'toc': toc,
        'blocks': blocks,
        'articleCount': counters['article'],
        'articleRange': [min(article_nums), max(article_nums)] if article_nums else [0, 0],
    }


def main():
    if len(sys.argv) < 2:
        print(json.dumps({'error': '缺少 docx 路径'}, ensure_ascii=False))
        sys.exit(1)

    path = sys.argv[1]
    try:
        result = parse(path)
        print(json.dumps(result, ensure_ascii=False))
    except Exception as e:
        import traceback
        print(json.dumps({
            'error': str(e),
            'trace': traceback.format_exc()[:800],
        }, ensure_ascii=False))
        sys.exit(1)


if __name__ == '__main__':
    main()
