"""
把 LawRefBook/Laws 的 Markdown 法规转成我们 App 的 LawJson 格式。

LawRefBook Markdown 结构（见其「法律法规模版.md」）：
```
---
bookHidden: true
---

# 某条法律的标题

# 副标题（可选）

1990年01月23日 发生了什么事情
2021年11月1日 施行

<!-- INFO END -->

## 第一章 总则

第一条 xxxxx

第二条 xxxxx
```

我们的 LawJson 结构见 app/src/main/java/com/lawsearch/app/data/LawJson.kt。
"""
import json
import re
import os
import hashlib

# ---- 我们的 block 类型（与 DocxParser 一致）----
TYPE_PART = "part"        # 编
TYPE_CHAPTER = "chapter"  # 章
TYPE_SECTION = "section"  # 节
TYPE_SUBPART = "subpart"  # 分编
TYPE_ARTICLE = "article"  # 条文
TYPE_TEXT = "text"        # 普通段落

RANK = {TYPE_PART: 1, TYPE_SUBPART: 2, TYPE_CHAPTER: 3, TYPE_SECTION: 4}
CN_DIGITS = {'零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '三': 3, '四': 4,
             '五': 5, '六': 6, '七': 7, '八': 8, '九': 9}
CN_UNITS = {'十': 10, '百': 100, '千': 1000, '万': 10000}


def cn_to_int(raw):
    """中文数字 → 整数。'一千二百六十' → 1260, '二十二' → 22, '十' → 10"""
    if not raw:
        return None
    s = raw.strip()
    if not s:
        return None
    if s.isdigit():
        return int(s)
    total = section = number = 0
    for ch in s:
        if ch in CN_DIGITS:
            number = CN_DIGITS[ch]
        elif ch in CN_UNITS:
            unit = CN_UNITS[ch]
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


# 标题行：## 第一章 总则 / ### 第一节 一般规定 / # 第一编 总则
HEADING_RE = re.compile(r'^(#{2,6})\s*(第[零〇一二两三四五六七八九十百千]+[编章节]\s*.*)$')
# 条文行：第一条 内容
ARTICLE_RE = re.compile(r'^第([零〇一二两三四五六七八九十百千]+)条\s*(.*)$')
# 日期行：2013年9月23日 xxx
DATE_RE = re.compile(r'^(\d{4})年(\d{1,2})月(\d{1,2})日\s*(.*)$')
HTML_COMMENT_RE = re.compile(r'<!--[\s\S]*?-->')


def heading_kind(text):
    """根据「第X编/章/节」判断类型"""
    if re.match(r'^第[零〇一二两三四五六七八九十百千]+编', text):
        return TYPE_PART
    if re.match(r'^第[零〇一二两三四五六七八九十百千]+分编', text):
        return TYPE_SUBPART
    if re.match(r'^第[零〇一二两三四五六七八九十百千]+章', text):
        return TYPE_CHAPTER
    if re.match(r'^第[零〇一二两三四五六七八九十百千]+节', text):
        return TYPE_SECTION
    return None


def parse_markdown(text):
    """Markdown → (title, gbrq, sxrq, zdjgName, blocks, article_count, article_range)"""
    lines = text.split('\n')

    # ---- 1. 去掉 frontmatter ----
    body_start = 0
    if lines and lines[0].strip() == '---':
        for i in range(1, len(lines)):
            if lines[i].strip() == '---':
                body_start = i + 1
                break

    lines = lines[body_start:]

    # ---- 2. 提取标题、日期、INFO 区 ----
    title = ''
    gbrq = ''
    sxrq = ''
    zdjg_name = ''
    info_done = False
    content_start = 0

    for i, raw in enumerate(lines):
        line = raw.strip()
        if line == '<!-- INFO END -->':
            info_done = True
            content_start = i + 1
            break
        if not line or line.startswith('<!--'):
            continue
        if line.startswith('# ') and not title:
            title = HTML_COMMENT_RE.sub('', line[2:]).strip()
            continue
        if line.startswith('# ') and title:
            # 副标题
            continue
        m = DATE_RE.match(line)
        if m:
            y, mo, d, rest = m.groups()
            date_str = f"{y}-{int(mo):02d}-{int(d):02d}"
            if '施行' in rest:
                sxrq = date_str
            elif not gbrq:
                gbrq = date_str
            # 制定机关常见于日期行末尾
            if '通过' in rest and not zdjg_name:
                # 例如「2013年9月23日 最高人民检察院第十二届检察委员会第十次会议通过」
                mm = re.match(r'^(.*?)(第.*会议)?通过', rest)
                if mm:
                    zdjg_name = mm.group(1).strip()

    if not info_done:
        content_start = 0  # 没有 INFO END，从头解析

    # ---- 3. 解析标题与条文 ----
    blocks = []
    article_nums = []
    para_buf = []

    def flush_para():
        if para_buf:
            joined = '\n'.join(para_buf).strip()
            if joined:
                blocks.append({
                    "id": f"t{len(blocks)}",
                    "type": TYPE_TEXT,
                    "text": joined,
                })
            para_buf.clear()

    for raw in lines[content_start:]:
        cleaned = HTML_COMMENT_RE.sub('', raw).strip()
        if not cleaned:
            flush_para()
            continue
        if cleaned.startswith('# '):
            # 副标题，忽略
            continue

        hm = HEADING_RE.match(cleaned)
        if hm:
            flush_para()
            text_ = hm.group(2).strip()
            kind = heading_kind(text_)
            if kind:
                blocks.append({
                    "id": f"h{len(blocks)}",
                    "type": kind,
                    "text": text_,
                    "rank": RANK[kind],
                })
                continue

        am = ARTICLE_RE.match(cleaned)
        if am:
            flush_para()
            cn = am.group(1)
            content = am.group(2).strip()
            num = cn_to_int(cn)
            if num is not None:
                article_nums.append(num)
            blocks.append({
                "id": f"a{len(blocks)}",
                "type": TYPE_ARTICLE,
                "text": f"第{cn}条",
                "no": cn,
                "noNum": num,
                "content": content,
            })
            continue

        # 普通段落：可能是上一条的续行
        if blocks and blocks[-1].get("type") == TYPE_ARTICLE and not para_buf:
            blocks[-1]["content"] = (blocks[-1].get("content", "") + "\n" + cleaned).strip()
        else:
            para_buf.append(cleaned)

    flush_para()

    article_count = len(article_nums)
    article_range = [min(article_nums), max(article_nums)] if article_nums else []
    return title, gbrq, sxrq, zdjg_name, blocks, article_count, article_range


def infer_group(folder):
    """目录名 → 我们的 group"""
    mapping = {
        '宪法': '宪法',
        '法律': '法律',
        '行政法规': '行政法规',
        '司法解释': '司法解释',
    }
    for k, v in mapping.items():
        if k == folder:
            return v
    # 其他分类（刑法/民法商法/行政法…）都算「法律」
    return '法律'


def convert(md_path, folder, bbbs=None):
    with open(md_path, 'r', encoding='utf-8') as f:
        text = f.read()

    title, gbrq, sxrq, zdjg, blocks, count, rng = parse_markdown(text)
    if not title:
        base = os.path.splitext(os.path.basename(md_path))[0]
        title = re.sub(r'\(\d{4}-\d{2}-\d{2}\)$', '', base).strip()
    if not title:
        return None
    # 我们的标题带「中华人民共和国」前缀（数据源里被去掉了），补回来
    if not title.startswith('中华人民共和国') and folder in ('法律', '宪法', '法律解释'):
        if folder == '法律':
            title = '中华人民共和国' + title
    if bbbs is None:
        bbbs = hashlib.md5(title.encode('utf-8')).hexdigest()[:32]

    return {
        "bbbs": bbbs,
        "title": title,
        "gbrq": gbrq,
        "sxrq": sxrq,
        # ⚠️ sxx 是 Int（时效性代码），不是字符串。
        # 之前写成 "现行有效" 会让 kotlinx.serialization 反序列化直接抛异常，
        # 造成「导入中途崩溃 / 部分法规缺失」。
        "sxx": 0,
        "validity": "有效",
        "zdjgName": zdjg,
        "flxz": "",
        "group": infer_group(folder),
        "subgroup": folder,
        "toc": [],
        "blocks": blocks,
        "articleCount": count,
        "articleRange": rng,
        "fetchedAt": "",
    }


if __name__ == '__main__':
    import sys
    if len(sys.argv) > 1:
        p = sys.argv[1]
        r = convert(p, '司法解释')
        print(json.dumps(r, ensure_ascii=False, indent=2)[:3000])
