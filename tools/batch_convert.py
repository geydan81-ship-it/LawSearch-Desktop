"""把 LawRefBook/Laws 的 md 批量转成我们的 LawJson，输出到 output_laws/ 目录。"""
import json
import os
import sys
import glob

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from lawrefbook_import import convert, infer_group

SRC = r"path/to/Laws-master"
OUT = r"path/to/lawsearch-import"

# 要导入的顶层目录 → 我们的 group
DIRS = {
    '司法解释': '司法解释',
    '行政法规': '行政法规',
    '宪法': '宪法',
    '宪法相关法': '法律',
    '民法典': '法律',
    '刑法': '法律',
    '民法商法': '法律',
    '行政法': '法律',
    '经济法': '法律',
    '社会法': '法律',
    '生态环境法': '法律',
    '诉讼与非诉讼程序法': '法律',
    '法律解释': '法律',
    '有关法律问题和重大问题的决定': '法律',
    '其他': '法律',
    # 部门规章 2919 个暂不导入（体积大、用户需求未明确）
    # 案例 / DLC 地方性法规 不导入
}


def main():
    os.makedirs(OUT, exist_ok=True)
    stats = {}
    failed = []

    for dirname, group in DIRS.items():
        d = os.path.join(SRC, dirname)
        if not os.path.isdir(d):
            print(f"跳过（不存在）: {dirname}")
            continue
        files = sorted(glob.glob(os.path.join(d, '*.md')))
        ok = 0
        for f in files:
            base = os.path.basename(f)
            if base.startswith('_'):
                continue
            try:
                rec = convert(f, group)
                if rec is None or not rec['blocks']:
                    failed.append((base, 'empty'))
                    continue
                rec['subgroup'] = dirname
                out = os.path.join(OUT, rec['bbbs'] + '.json')
                with open(out, 'w', encoding='utf-8') as fo:
                    json.dump(rec, fo, ensure_ascii=False, separators=(',', ':'))
                ok += 1
            except Exception as e:
                failed.append((base, str(e)[:60]))
        stats[dirname] = (ok, len(files))
        print(f"  {dirname:24} {ok:5}/{len(files):5}")

    total = sum(v[0] for v in stats.values())
    print(f"\n合计导入: {total} 部")
    if failed:
        print(f"失败: {len(failed)} 个")
        for n, r in failed[:10]:
            print(f"  {n}: {r}")


if __name__ == '__main__':
    main()
