"""
PDF/文本后处理：修复常见排版问题，并按条文编号重组。

针对的类型：
  - 行尾混入的页码/行号（"Article 49 173"）
  - 单词粘连（"thecontract" 其实是 "the contract"）
  - 条文编号与正文被拆到不同块

用法（被 web.mjs 调用）：
  python normalize.py <文件路径>   -> 输出清洗后的纯文本到 stdout
"""

import sys, os, re, json

# ---------------- 通用清洗 ----------------

def strip_line_numbers(text):
    """
    去掉 PDF 行号。特征：正文里混着孤立的小整数（1~3 位，行号通常 < 1000）。
    规则：
      - "Article 49 178"      -> "Article 49"（条号后面的行号）
      - "...additional181"    -> "...additional"（粘在词后的）
      - "...avoided: 179"     -> "...avoided:"
    注意保留真正的条号（Article N）和段落号（(1)）。
    """
    out = []
    for line in text.split('\n'):
        s = line.rstrip()
        # A. 粘在字母后的数字（additional181）
        s = re.sub(r'(?<=[A-Za-z])\d{1,3}\b', '', s)
        # B. 行尾空格分隔的数字（...avoided: 179）
        s = re.sub(r'(?<=[A-Za-z.,;:])\s+\d{1,3}\s*$', '', s)
        # C. "Article 49 178"：条号后紧跟一个数字
        s = re.sub(r'(Article\s+\d+[A-Za-z]?)\s+\d{1,3}\b', r'\1', s)
        out.append(s)
    return '\n'.join(out)


def drop_headers_footers(text):
    """
    去掉 PDF 每页重复的页眉/页脚。
    特征：短行（< 120 字符）、在文档中重复出现 >= 3 次。
    """
    lines = text.split('\n')
    norm = [re.sub(r'\s+', ' ', l).strip() for l in lines]

    # 统计短行出现次数
    from collections import Counter
    cnt = Counter(n for n in norm if 0 < len(n) < 120)
    repeated = {k for k, v in cnt.items() if v >= 3}

    out = []
    for orig, n in zip(lines, norm):
        if n in repeated:
            continue
        out.append(orig)
    return '\n'.join(out)


def drop_toc(text):
    """
    剔除目录行。
    目录特征：同一行里有 3 个以上的点线（". . ." 或 "...."）或行尾是页码点线。
    """
    out = []
    for line in text.split('\n'):
        dots = line.count('. .') + len(re.findall(r'\.{4,}', line))
        # 目录行通常点线很多
        if dots >= 2:
            continue
        # 整行几乎只有点和数字
        stripped = line.replace('.', '').replace(' ', '').strip()
        if line.count('.') >= 3 and (not stripped or stripped.isdigit()):
            continue
        out.append(line)
    return '\n'.join(out)
    """
    剔除目录行。
    目录特征：同一行里有 3 个以上的点线（". . ." 或 "...."）或行尾是页码点线。
    """
    out = []
    for line in text.split('\n'):
        dots = line.count('. .') + len(re.findall(r'\.{4,}', line))
        # 目录行通常点线很多
        if dots >= 2:
            continue
        # 整行几乎只有点和数字
        stripped = line.replace('.', '').replace(' ', '').strip()
        if line.count('.') >= 3 and (not stripped or stripped.isdigit()):
            continue
        out.append(line)
    return '\n'.join(out)


def fix_word_glue(text, dictionary):
    """
    修复英文单词粘连。
    策略：把一段连续字母里，用词表做最长匹配切分。
    只处理长度 >= 8 且不含空格/标点的连续字母串。
    """
    def split_word(w):
        if len(w) < 7:
            return w
        n = len(w)
        # 贪心最长匹配：从左往右，每次取最长的已知词
        pieces = []
        i = 0
        while i < n:
            matched = None
            for j in range(min(n, i + 18), i, -1):
                if w[i:j].lower() in dictionary:
                    matched = j
                    break
            if matched:
                pieces.append(w[i:matched])
                i = matched
            else:
                # 词表外：吞一个字符，保证不死循环
                pieces.append(w[i])
                i += 1

        # 合并连续的单字符碎片
        merged = []
        buf = ''
        for p in pieces:
            if len(p) == 1:
                buf += p
            else:
                if buf:
                    merged.append(buf); buf = ''
                merged.append(p)
        if buf:
            merged.append(buf)

        # 切片质量检查
        if len(merged) < 2:
            return w
        if any(len(m) > 16 for m in merged):
            return w

        # 关键：切分有效性的判断
        # 若整词本身就在词表里，说明它是个正常词，不该切（certainty/applications…）
        if w.lower() in dictionary:
            return w

        # 检查碎片质量：至少 70% 的碎片在词表里，且无超长乱码碎片
        ok = True
        singles = 0
        known = 0
        unknown = 0
        for m in merged:
            if len(m) == 1:
                singles += 1
                continue
            if m.lower() in dictionary:
                known += 1
            else:
                unknown += 1
        multi = known + unknown
        if singles > 1:
            ok = False
        elif multi and known / multi < 0.7:
            ok = False
        if not ok:
            return w

        return ' '.join(merged)

    # 先按标点/数字切，再对每段长字母串做切分
    tokens = re.split(r'(\s+)', text)
    out = []
    for t in tokens:
        if not t or t.isspace():
            out.append(t); continue

        # 把一段里的「字母串」和「其它字符」分开处理
        def repl(m):
            w = m.group(0)
            if len(w) >= 7:          # 7 字符起就尝试切（breachof=8, rightto=7）
                return split_word(w)
            return w

        out.append(re.sub(r'[A-Za-z]{7,}', repl, t))
    return ''.join(out)


def load_dictionary():
    """
    英文切分词表。来源优先级：
      1) 系统词典文件（若存在）
      2) 内置常用词（覆盖法律/合同/程序文本）
    """
    words = set()

    # 尝试系统词典
    for p in (r'C:\Windows\System32\drivers\etc\services',):
        pass

    # 内置词表：按主题分组，方便维护
    groups = [
        # 虚词 / 代词 / 连词
        'the of in to and or a an is are be been being was were shall may must can could would should '
        'not nor no if then than that this these those which who whom whose when where why how '
        'his her its their our your my any all such other only also both either neither each every '
        'under over upon into from with without before after until during through per one two three '
        'first second third same same both more less most least very such thereby thereby '
        'however therefore moreover furthermore hereby herein thereof therein whereas otherwise '
        'whether while also just even still yet already again once twice',

        # 合同核心
        'contract contracts contractual party parties obligor obligee obligation obligations '
        'buyer buyers seller sellers purchaser vendor supplier '
        'goods product products merchandise delivery deliver delivers delivered delivering '
        'payment pay paid paying price prices purchase purchased purchasing '
        'sale sell sells selling sold resell resold resale '
        'performance perform performs performed performing '
        'breach breaches fundamental '
        'avoid avoids avoided avoiding avoidance declare declares declared declaring declaration '
        'terminate terminated termination cancel cancelled cancellation '
        'damages damage compensation compensate remedy remedies '
        'loss losses lose loses losing lost suffered '
        'notice notices notify notified notification communicate communicated communication '
        'receive receives received receiving receipt '
        'deliverable deliverable substitute substitutes substitution '
        'conform conformity conforming conformed nonconform nonconformity '
        'installment instalments instalment nondelivery delivery '
        'inspect inspection examined examination rejected rejection acceptance accept accepted '
        'warranty warranties guarantee guaranteed '
        'liable liability responsible responsibility '
        'force majeure impediment impediments '
        'reasonable unreasonable reasonably time times period periods '
        'additional periods fixed fix fixes fixing '
        'written writing verbal oral '
        'entitled entitlement expect expects expected expectation '
        'detriment substantially substantial deprive deprived deprives '
        'foresee foresees foreseen foreseeable unforeseeable '
        'circumstances circumstance conditions condition '
        'person persons persons kind kinds '
        'within without '

        # 公约 / 条款
        'convention conventions provision provisions article articles paragraph paragraphs '
        'section sections chapter chapters part parts annex annexes '
        'accordance according accordingly apply applies applied application applicable '
        'purpose purposes scope procedural procedure procedures '
        'require requires required requirement requirements '
        'prohibit prohibits prohibited permission permit permitted '
        'limit limits limited limitation limitations '
        'exception exceptions except excluded exclusion exclude '
        'right rights entitled entitled remedy remedies action actions '

        # 常见动词变形
        'make makes making made take takes taking taken give gives giving given '
        'keep keeps keeping kept hold holds holding held put puts putting '
        'say says said see sees seen know knows known knew think thinks thought '
        'come comes came go goes went get gets got become becomes became '
        'be is are was were been being do does did done doing have has had having '
        'will would can could shall should may might must ought need needs needed '
        'carry carries carried carrying send sends sent sending '
        'state states stated stating declare declared declaring '
        'agree agrees agreed agreement agreements undertaking '
        'provide provides provided providing provision provisions '
        'establish establishes established establish '
        'determine determines determined determining '
        'consider considers considered considering '
        'include includes included including '
        'exclude excludes excluded excluding '
        'prevent prevents prevented preventing '
        'cause causes caused causing '
        'occur occurs occurred occurring '
        'result results resulted resulting '
        'remain remains remained remaining '
        'become becomes became becoming '
        'appear appears appeared appearing '
        'consider considers considered '
        'effect effects effective effectively effect '
        'necessary necessarily necessity '
        'appropriate appropriately appropriate '
        'specified specify specifies specifying '
        'indicated indicate indicates indicating '
        'expressed express expresses expressing '
        'implied implies imply implying '
        'claimed claim claims claiming '
        'asserted assertion '
        'transmit transmits transmitted transmission '
        'dispatch dispatched '
        'ascertain '

        # 高频四字母以上词（贪心切分容易踩到）
        'seller sellers selling sold sells sell '
        'buyer buyers buying bought buys buy '
        'breach breaches breached breaching '
        'right rights rightly '
        'these there their theirs them they this that those '
        'shall should could would might must may will can '
        'under unto upon upper '
        'about above across after against along among around '
        'before behind below beneath beside between beyond '
        'during except inside outside since through throughout till toward towards '
        'within without '
        'clause clauses '
        'effect effects effective effectively '
        'period periods periodic '
        'notice notices notify notified notifying '
        'additional additionally '
        'fundamental fundamentally '
        'convention conventions '
        'obligation obligations '
        'performance perform performing performed performs '
        'delivery deliver delivered delivering delivers '
        'avoidance avoided avoiding avoids declare declared declares declaring '
        'immaterial material materially '
        'immediately immediate '
        'reasonable reasonably unreasonably '
        'sufficient sufficiently '
        'necessary necessarily unnecessary '
        'provided provide provides provided providing provision provisions '
        'according accordance accordingly '
        'pursuant pursuant '
        'whether whatever whenever wherever '
        'necessary necessitate '
        'therefore thereby thereof therein thereafter '

        # 高频小词与介词连写常出现的组合
        'by from with without within into onto upon over under about against among between '
        'through during before after since until unless because although though '
        'any some every each both all none neither either other another same such '
        'seller buyer parties party person persons party goods contract '
        'amount amounts amountsto amounts to '
        'committed commit commits committing '
        'result results resulted resulting '
        'entitled entitle entitles '
        'expected expects expecting '
        'deprive deprives deprived depriving '
        'foresee foresees foreseen foreseeing '
        'substantially substantial '
        'failure failures fail fails failed failing '
        'obligation obligations obligatory '
        'perform performs performed performing performance '
        'deliver delivers delivered delivering delivery '
        'buy buys bought buying buyer buyers purchase purchases purchased purchasing '
        'sell sells sold selling seller sellers sale sales '
        'pay pays paid paying payment payments '
        'goods product products merchandise service services '
        'convention conventions treaty treaties '
        'united nations international trade commercial '
        'or and but nor yet so for '
        'this that these those there their theirs them they '
        'what whatever whenever wherever whichever whoever '
        'who whom whose which '
        'is are was were be been being am '
        'do does did done doing '
        'have has had having '
        'could would should might must may shall will can '
        'also just only even still yet already again '
        'very much many more most less least little few '
        'not no none never nothing nowhere '
        'yes well however therefore thus hence '
        'there here where when why how '
        'both either neither each every all some any other another same '
        'ascertain ascertains ascertained '
        'important important importance '
        'essential essentials fundamental fundamentality '
        'specific specifically specify specified specifies '
        'general generally generation '
        'current currently '
        'former formerly '
        'latter latterly '
        'prior priority '
        'subsequent subsequently '
        'final finally '
        'original originally '
        'initial initially '
        'total totally '
        'whole wholly '
    ]

    for g in groups:
        for w in g.replace('"', '').split():
            w = w.strip().lower()
            if len(w) >= 2:
                words.add(w)

    # 常见法律缩写与专名
    for w in ['cisg', 'unidroit', 'incoterms']:
        words.add(w)

    return words


# ---------------- 条文重组 ----------------

ARTICLE_RE = re.compile(
    r'^(Article\s+(\d+[A-Za-z]?))?\s*(\(\d+\)|\d+\.|[A-Z]\.)?',
    re.I
)

def rebuild_articles(text, style='en'):
    """
    把散落的条文重新组织成 「Article N ...」 开头、完整段落的块。
    返回 [{'article': '49', 'text': '...'}, ...]
    """
    lines = [l for l in text.split('\n')]
    articles = []
    cur_no = None
    cur_buf = []

    art_head = re.compile(r'^\s*(Article\s+(\d+[A-Za-z]?))\s*$', re.I)
    art_inline = re.compile(r'^\s*(Article\s+(\d+[A-Za-z]?))\s+(.+)$', re.I)

    def flush():
        nonlocal cur_buf
        if cur_buf:
            body = ' '.join(x.strip() for x in cur_buf if x.strip())
            body = re.sub(r'\s+', ' ', body).strip()
            if body:
                # 关键：把条号写回正文开头，检索时才能带出编号
                if cur_no:
                    label = f'第{cur_no}条' if not cur_no.isdigit() else f'Article {cur_no}'
                    body = f'{label} {body}'
                articles.append({'article': cur_no, 'text': body})
        cur_buf = []

    for ln in lines:
        m1 = art_head.match(ln)
        m2 = art_inline.match(ln)
        if m1:
            flush()
            cur_no = m1.group(2)
            continue
        if m2:
            flush()
            cur_no = m2.group(2)
            cur_buf.append(m2.group(3))
            continue
        # 「第一条」「第X条」中文
        m3 = re.match(r'^\s*第([一二三四五六七八九十百千零〇\d]+)条\s*(.*)$', ln)
        if m3:
            flush()
            cur_no = m3.group(1)
            if m3.group(2):
                cur_buf.append(m3.group(2))
            continue
        cur_buf.append(ln)

    flush()
    return articles


# ---------------- 主流程 ----------------

def normalize(path):
    ext = os.path.splitext(path)[1].lower()
    if ext != '.txt':
        return None   # 只对纯文本做深度清洗

    with open(path, 'rb') as f:
        raw = f.read()
    for enc in ('utf-8-sig', 'utf-8', 'gb18030'):
        try:
            text = raw.decode(enc)
            break
        except Exception:
            continue
    else:
        text = raw.decode('utf-8', 'ignore')

    text = drop_toc(text)
    text = strip_line_numbers(text)
    dic = load_dictionary()
    text = fix_word_glue(text, dic)
    articles = rebuild_articles(text)
    return text, articles


if __name__ == '__main__':
    if len(sys.argv) < 2:
        print(json.dumps({'ok': False, 'error': '缺少路径'}, ensure_ascii=False))
        sys.exit(1)
    r = normalize(sys.argv[1])
    if r is None:
        print(json.dumps({'ok': False, 'error': '仅支持 .txt'}, ensure_ascii=False))
        sys.exit(1)
    text, arts = r
    print(json.dumps({'ok': True, 'chars': len(text), 'articles': len(arts),
                      'sample': arts[:3]}, ensure_ascii=False))
