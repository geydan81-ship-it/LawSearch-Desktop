"""
RapidDoc 桥接脚本：用 RapidDoc（OCR + 版面分析）解析 PDF/图片，输出干净 Markdown。

供 web.mjs 调用：
  python rapiddoc_bridge.py <输入文件> [--json]

输出到 stdout 的 JSON：
  {"ok": true, "text": "...", "meta": {...}}
  {"ok": false, "error": "..."}

为什么需要它：
  普通 PDF 文本层常有「单词粘连 / 行号混入 / 阅读顺序错乱」的问题
  （如 CISG EN.pdf 里的 ifthefailurebytheseller...）。
  RapidDoc 基于 PP-StructureV3，做的是版面分析 + 阅读顺序恢复，
  能从版面本身还原正确的段落结构，比字符串正则补救可靠得多。
"""

import sys, os, json, subprocess, tempfile, shutil, re
from pathlib import Path

try:
    sys.stdout.reconfigure(encoding='utf-8')
except Exception:
    pass

# 插件目录由调用方传入（便携包：plugins/RapidDoc），否则用开发机默认位置
if len(sys.argv) > 2 and sys.argv[2]:
    RAPIDDOC_DIR = Path(sys.argv[2])
else:
    RAPIDDOC_DIR = Path(os.environ.get('LAWB_RAPIDDOC',
                                       os.environ.get('RAPIDDOC_ROOT', r'path/to/RapidDoc-OpenVINO'))

RAPIDDOC_PY = RAPIDDOC_DIR / '.venv' / 'Scripts' / 'python.exe'
RAPIDDOC_RUN = RAPIDDOC_DIR / 'run_parse.py'


def available():
    return RAPIDDOC_PY.exists() and RAPIDDOC_RUN.exists()


def _clean_md(md):
    """去掉目录、页眉页脚、图片占位符，保留正文结构。"""
    lines = md.split('\n')

    # 1) 定位正文起点：RapidDoc 的目录通常在开头，正文从第一个「# Article N」开始。
    #    若找不到，则用「连续 20 行内出现 >=3 个条目」的启发式判断。
    body_start = 0
    for i, line in enumerate(lines):
        if re.match(r'^#{0,6}\s*Article\s+1\b', line.strip()):
            body_start = i
            break
    # 中文法条
    if body_start == 0:
        for i, line in enumerate(lines):
            if re.match(r'^#{0,6}\s*第一条', line.strip()):
                body_start = i
                break

    lines = lines[body_start:]

    out = []
    for line in lines:
        s = line.rstrip()
        # 目录点线行
        if s.count('. .') >= 2 or len(re.findall(r'\.{4,}', s)) >= 1:
            continue
        # 纯图片占位
        if re.fullmatch(r'!\[.*?\]\(.*?\)', s.strip()):
            continue
        # 分隔线
        if re.fullmatch(r'\s*([-*_])\1{2,}\s*', s):
            continue
        out.append(s)

    # 2) 去掉重复出现的短行（页眉页脚）
    from collections import Counter
    norm = [re.sub(r'\s+', ' ', l).strip() for l in out]
    cnt = Counter(n for n in norm if 0 < len(n) < 120)
    repeated = {k for k, v in cnt.items() if v >= 3}

    result = []
    for orig, n in zip(out, norm):
        if n in repeated:
            continue
        result.append(orig)

    text = '\n'.join(result)
    text = re.sub(r'\n{3,}', '\n\n', text).strip()
    return text


def parse(path, timeout=1800):
    """调用 RapidDoc 解析，返回 (markdown_text, meta)"""
    if not available():
        raise RuntimeError(
            'RapidDoc 不可用。请确认存在：\n'
            f'  {RAPIDDOC_PY}\n  {RAPIDDOC_RUN}'
        )

    tmp = tempfile.mkdtemp(prefix='rapiddoc_')
    try:
        cmd = [str(RAPIDDOC_PY), str(RAPIDDOC_RUN), str(path), '--output', tmp]
        proc = subprocess.run(
            cmd,
            cwd=str(RAPIDDOC_DIR),
            capture_output=True,
            timeout=timeout,
        )
        if proc.returncode != 0:
            err = proc.stderr.decode('utf-8', 'ignore')[-800:]
            raise RuntimeError(f'RapidDoc 退出码 {proc.returncode}\n{err}')

        mds = list(Path(tmp).rglob('*.md'))
        if not mds:
            raise RuntimeError('RapidDoc 未产出 .md 文件')
        # 取最大的那个（正文）
        mds.sort(key=lambda p: p.stat().st_size, reverse=True)
        md = mds[0].read_text(encoding='utf-8', errors='ignore')
        text = _clean_md(md)

        meta = {'format': 'rapiddoc', 'engine': 'RapidDoc', 'mdChars': len(md)}
        return text, meta
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def main():
    if len(sys.argv) < 2:
        print(json.dumps({'ok': False, 'error': '缺少文件路径'}, ensure_ascii=False))
        return 1

    path = sys.argv[1]
    if not os.path.exists(path):
        print(json.dumps({'ok': False, 'error': f'文件不存在: {path}'}, ensure_ascii=False))
        return 1

    try:
        text, meta = parse(path)
        if not text.strip():
            print(json.dumps({'ok': False, 'error': 'RapidDoc 未提取到文字',
                              'meta': meta}, ensure_ascii=False))
            return 1
        meta['chars'] = len(text)
        print(json.dumps({'ok': True, 'text': text, 'meta': meta}, ensure_ascii=False))
        return 0
    except subprocess.TimeoutExpired:
        print(json.dumps({'ok': False, 'error': 'RapidDoc 解析超时'}, ensure_ascii=False))
        return 1
    except Exception as e:
        print(json.dumps({'ok': False, 'error': str(e)}, ensure_ascii=False))
        return 1


if __name__ == '__main__':
    sys.exit(main())
