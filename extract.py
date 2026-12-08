#!/usr/bin/env python3
"""
文档文本提取器 —— 供 web.mjs 调用

用法:
  python extract.py <文件路径>

输出: JSON 到 stdout
  {"ok": true, "text": "...", "meta": {"pages": N, "chars": M, "format": "pdf"}}
  {"ok": false, "error": "..."}

支持: .pdf .epub .docx .txt .md
"""

import sys, os, json, zipfile, re, html
from html.parser import HTMLParser

# Windows 控制台默认 GBK，直接 print 中文 JSON 会变成 "?"。
# 强制 stdout 用 UTF-8，Node 那边也按 UTF-8 读。
try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass


class TextHTMLParser(HTMLParser):
    """把 HTML 转纯文本，保留段落结构。"""
    BLOCK = {'p','div','br','li','tr','h1','h2','h3','h4','h5','h6',
             'section','article','blockquote','pre','table'}
    SKIP  = {'script','style','nav','head'}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.out = []
        self.skip_depth = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip_depth += 1
        if tag in self.BLOCK:
            self.out.append('\n')

    def handle_endtag(self, tag):
        if tag in self.SKIP and self.skip_depth > 0:
            self.skip_depth -= 1
        if tag in self.BLOCK:
            self.out.append('\n')

    def handle_data(self, data):
        if self.skip_depth == 0:
            self.out.append(data)

    def get_text(self):
        raw = ''.join(self.out)
        raw = raw.replace('\r\n', '\n')
        # 合并多余空白但保留段落
        lines = [re.sub(r'[ \t\u3000]+', ' ', ln).strip() for ln in raw.split('\n')]
        out, blank = [], False
        for ln in lines:
            if ln:
                out.append(ln); blank = False
            elif not blank:
                out.append(''); blank = True
        return '\n'.join(out).strip()


def html_to_text(s):
    p = TextHTMLParser()
    try:
        p.feed(s)
        return p.get_text()
    except Exception:
        return re.sub(r'<[^>]+>', ' ', s)


def decode_bytes(raw):
    """
    稳健地把字节解码成文本。
    EPUB/XHTML 常见编码：UTF-8（主流）、GBK、UTF-16。
    之前的实现失败时会静默 ignore，导致中文全变 U+FFFD —— 绝对不能这样做。
    """
    if not raw:
        return ''

    # 带 BOM 的直接判定
    if raw.startswith(b'\xef\xbb\xbf'):
        return raw[3:].decode('utf-8', 'replace')
    if raw.startswith(b'\xff\xfe') or raw.startswith(b'\xfe\xff'):
        return raw.decode('utf-16', 'replace')

    # 从 XML 声明里读 encoding
    head = raw[:400].decode('latin-1', 'ignore')
    m = re.search(r'encoding\s*=\s*["\']([\w-]+)["\']', head, re.I)
    if m:
        enc = m.group(1).lower()
        if enc in ('gb2312', 'gbk', 'gb18030'):
            enc = 'gb18030'          # 超集，兼容 GBK/GB2312
        try:
            return raw.decode(enc, 'replace')
        except LookupError:
            pass

    # 依次尝试，选「替换字符最少」的结果
    best, best_bad = None, None
    for enc in ('utf-8', 'gb18030', 'utf-16', 'latin-1'):
        try:
            s = raw.decode(enc, 'replace')
        except Exception:
            continue
        bad = s.count('\ufffd')
        if best_bad is None or bad < best_bad:
            best, best_bad = s, bad
        if bad == 0:
            break
    return best or ''


def clean(s):
    """统一空白，去掉控制字符。"""
    s = s.replace('\x00', '')
    s = re.sub(r'[ \t\u3000]+', ' ', s)
    s = re.sub(r'\n{3,}', '\n\n', s)
    return s.strip()
    """统一空白，去掉控制字符。"""
    s = s.replace('\x00', '')
    s = re.sub(r'[ \t\u3000]+', ' ', s)
    s = re.sub(r'\n{3,}', '\n\n', s)
    return s.strip()


# ---------------- PDF ----------------

def extract_pdf(path):
    from pypdf import PdfReader
    r = PdfReader(path)
    if getattr(r, 'is_encrypted', False):
        try:
            r.decrypt('')
        except Exception:
            raise RuntimeError('PDF 已加密，无法读取')

    pages, empty = [], 0
    for pg in r.pages:
        try:
            t = pg.extract_text() or ''
        except Exception:
            t = ''
        if not t.strip():
            empty += 1
        pages.append(t)

    text = '\n\n'.join(pages)
    meta = {'pages': len(r.pages), 'emptyPages': empty, 'format': 'pdf'}
    if len(clean(text)) < 50 and empty > 0:
        meta['scanned'] = True

    # PDF 深度清洗：去行号、修单词粘连、重组条文
    try:
        import importlib.util
        here = os.path.dirname(os.path.abspath(__file__))
        spec = importlib.util.spec_from_file_location(
            'norm', os.path.join(here, 'normalize.py'))
        nm = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(nm)

        before = len(text)
        text = nm.drop_toc(text)
        text = nm.drop_headers_footers(text)
        text = nm.strip_line_numbers(text)
        text = nm.fix_word_glue(text, nm.load_dictionary())
        arts = nm.rebuild_articles(text)
        if arts:
            # 用重组后的条文替换原文本，保证每条都带条号
            text = '\n\n'.join(a['text'] for a in arts if a['text'].strip())
            meta['articles'] = len(arts)
            meta['articleMode'] = True
        meta['normalized'] = True
        meta['rawChars'] = before
    except Exception as e:
        meta['normalizeError'] = str(e)

    return text, meta


# ---------------- EPUB ----------------

def extract_epub(path):
    with zipfile.ZipFile(path) as z:
        names = z.namelist()

        # 优先按 OPF 的 spine 顺序读，保证章节顺��正确
        opf = next((n for n in names if n.lower().endswith('.opf')), None)
        ordered = []
        if opf:
            try:
                from lxml import etree
                root = etree.fromstring(z.read(opf))
                ns = {
                    'opf': 'http://www.idpf.org/2007/opf',
                    'dc':  'http://purl.org/dc/elements/1.1/',
                }
                base = os.path.dirname(opf)

                idmap = {}
                for item in root.findall('.//opf:manifest/opf:item', ns):
                    idmap[item.get('id')] = item.get('href')

                for ref in root.findall('.//opf:spine/opf:itemref', ns):
                    href = idmap.get(ref.get('idref'))
                    if not href:
                        continue
                    p = os.path.normpath(os.path.join(base, href)).replace('\\', '/')
                    if p in names:
                        ordered.append(p)

                titles = root.findall('.//dc:title', ns)
                title = titles[0].text if titles else ''
            except Exception:
                title = ''

        if not ordered:
            ordered = [n for n in names
                       if n.lower().endswith(('.html', '.xhtml', '.htm'))]

        pieces = []
        for n in ordered:
            try:
                raw = z.read(n)
                s = decode_bytes(raw)          # 关键：不能 ignore
                txt = html_to_text(s)
                if txt and len(txt) > 10:
                    pieces.append(txt)
            except Exception:
                continue

        text = '\n\n'.join(pieces)
        return text, {'pages': len(pieces), 'format': 'epub', 'title': title}


# ---------------- DOCX / WPS ----------------

DOCX_NS = {'w': 'http://schemas.openxmlformats.org/wordprocessingml/2006/main'}


def extract_docx(path):
    """
    解析 docx 结构。
    WPS 另存的 .wps 通常也是 OOXML（ZIP + word/document.xml），走同一套逻辑。
    若不是 OOXML（老式二进制），会抛错提示转换。
    """
    try:
        with zipfile.ZipFile(path) as z:
            names = z.namelist()
            if 'word/document.xml' not in names:
                # 某些 WPS 文件把正文放在别处
                cand = [n for n in names if n.endswith('document.xml')]
                if not cand:
                    raise RuntimeError(
                        '这个文件不是 OOXML 格式（可能是老版 .doc / .wps 二进制）。\n'
                        '请用 WPS 或 Word 打开后「另存为 .docx」，再上传。'
                    )
                doc_name = cand[0]
            else:
                doc_name = 'word/document.xml'
            xml = z.read(doc_name)
    except zipfile.BadZipFile:
        raise RuntimeError(
            '这个文件不是 OOXML 格式（老版二进制 .doc / .wps）。\n'
            '请用 WPS 或 Word 打开后「另存为 .docx」，再上传。'
        )

    try:
        from lxml import etree
        root = etree.fromstring(xml)
        paras = []
        for p in root.findall('.//w:p', DOCX_NS):
            parts = []
            for node in p.iter():
                tag = etree.QName(node).localname
                if tag == 't' and node.text:
                    parts.append(node.text)
                elif tag == 'tab':
                    parts.append('\t')
                elif tag in ('br', 'cr'):
                    parts.append('\n')
            t = ''.join(parts)
            if t.strip():
                paras.append(t)
        text = '\n\n'.join(paras)
    except Exception:
        s = decode_bytes(xml)
        text = html_to_text(re.sub(r'</w:p>', '\n\n', s))

    return text, {'format': 'docx', 'pages': text.count('\n\n') + 1}


# ---------------- PPTX ----------------

PPTX_NS = {
    'a': 'http://schemas.openxmlformats.org/drawingml/2006/main',
    'p': 'http://schemas.openxmlformats.org/presentationml/2006/main',
    'r': 'http://schemas.openxmlformats.org/officeDocument/2006/relationships',
}


def _slide_order(z):
    """
    按 presentation.xml 里的 sldIdLst 顺序返回幻灯片路径。
    直接用 sorted(files) 会把 slide10 排在 slide2 前面，必须走 rels。
    """
    try:
        from lxml import etree
        pres = etree.fromstring(z.read('ppt/presentation.xml'))
        rels = etree.fromstring(z.read('ppt/_rels/presentation.xml.rels'))

        rid2target = {}
        for rel in rels:
            rid2target[rel.get('Id')] = rel.get('Target')

        order = []
        for sld in pres.findall('.//p:sldIdLst/p:sldId', PPTX_NS):
            rid = sld.get('{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id')
            tgt = rid2target.get(rid)
            if not tgt:
                continue
            tgt = tgt.lstrip('/')
            if not tgt.startswith('ppt/'):
                tgt = 'ppt/' + tgt
            tgt = os.path.normpath(tgt).replace('\\', '/')
            if tgt in z.namelist():
                order.append(tgt)
        if order:
            return order
    except Exception:
        pass
    # 兜底：自然排序
    names = [n for n in z.namelist()
             if re.match(r'ppt/slides/slide\d+\.xml$', n)]
    return sorted(names, key=lambda s: int(re.search(r'(\d+)', s).group(1)))


def _shape_texts(el):
    """从 sp / graphicFrame 里按段落抽文字。"""
    out = []
    for p in el.findall('.//a:p', PPTX_NS):
        parts = []
        for t in p.findall('.//a:t', PPTX_NS):
            if t.text:
                parts.append(t.text)
        line = ''.join(parts).strip()
        if line:
            out.append(line)
    return out


def extract_pptx(path):
    with zipfile.ZipFile(path) as z:
        slides = _slide_order(z)
        pieces = []

        for idx, sname in enumerate(slides, 1):
            try:
                root = _parse_xml(z.read(sname))
            except Exception:
                continue

            blocks = []

            # 1) 普通文本框 / 标题 / 内容占位符
            for sp in root.findall('.//p:sp', PPTX_NS):
                lines = _shape_texts(sp)
                if lines:
                    blocks.append('\n'.join(lines))

            # 2) 表格
            for gf in root.findall('.//p:graphicFrame', PPTX_NS):
                has_table = gf.find('.//a:tbl', PPTX_NS) is not None
                lines = _shape_texts(gf)
                if lines:
                    if has_table:
                        blocks.append('【表格】\n' + '\n'.join(lines))
                    else:
                        blocks.append('\n'.join(lines))

            # 3) SmartArt / 图表里的文字
            for mc in root.findall('.//p:graphicFrame//a:graphicData', PPTX_NS):
                uri = mc.get('uri') or ''
                if 'diagram' in uri or 'chart' in uri:
                    lines = _shape_texts(mc)
                    if lines:
                        blocks.append('\n'.join(lines))

            # 去重保序（占位符常被重复抓到）
            seen = set()
            uniq = []
            for b in blocks:
                b = b.strip()
                if b and b not in seen:
                    seen.add(b)
                    uniq.append(b)

            if uniq:
                # 用双换行分隔，使切块逻辑把每页当成独立段落
                pieces.append(f'【第 {idx} 页】\n' + '\n'.join(uniq))

        text = '\n\n'.join(pieces)
        return text, {'pages': len(slides), 'format': 'pptx',
                      'slidesWithText': len(pieces)}


def _parse_xml(raw):
    from lxml import etree
    return etree.fromstring(raw)


# ---------------- 纯文本 ----------------

def extract_text(path):
    with open(path, 'rb') as f:
        raw = f.read()
    return decode_bytes(raw), {'format': 'text'}


# ---------------- 主入口 ----------------

def main():
    if len(sys.argv) < 2:
        print(json.dumps({'ok': False, 'error': '缺少文件路径'}, ensure_ascii=False))
        return 1

    path = sys.argv[1]
    if not os.path.exists(path):
        print(json.dumps({'ok': False, 'error': f'文件不存在: {path}'}, ensure_ascii=False))
        return 1

    ext = os.path.splitext(path)[1].lower()
    try:
        if ext == '.pdf':
            text, meta = extract_pdf(path)
        elif ext == '.epub':
            text, meta = extract_epub(path)
        elif ext in ('.docx', '.wps', '.doc'):
            text, meta = extract_docx(path)
        elif ext == '.pptx':
            text, meta = extract_pptx(path)
        elif ext == '.ppt':
            raise RuntimeError(
                '老版 .ppt 是二进制格式，无法直接读取。\n'
                '请用 PowerPoint 或 WPS 打开后「另存为 .pptx」，再上传。'
            )
        elif ext in ('.txt', '.md', '.markdown'):
            text, meta = extract_text(path)
        else:
            print(json.dumps({'ok': False, 'error': f'不支持的格式: {ext}'}, ensure_ascii=False))
            return 1

        text = clean(text)
        if not text:
            print(json.dumps({'ok': False,
                              'error': '没有提取到文字（可能是扫描版 / 加密 / 纯图片）',
                              'meta': meta}, ensure_ascii=False))
            return 1

        meta['chars'] = len(text)
        print(json.dumps({'ok': True, 'text': text, 'meta': meta}, ensure_ascii=False))
        return 0

    except Exception as e:
        msg = str(e).strip()
        # 我们自己抛的 RuntimeError 直接展示原文，不加类名前缀
        if isinstance(e, RuntimeError) and msg:
            detail = msg
        else:
            detail = f'{type(e).__name__}: {e}'
        print(json.dumps({'ok': False, 'error': detail}, ensure_ascii=False))
        return 1


if __name__ == '__main__':
    sys.exit(main())
