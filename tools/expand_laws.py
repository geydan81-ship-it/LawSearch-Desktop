"""
数据扩充：把 LawRefBook/Laws 里尚未导入的「部门规章」批量转成 LawJson，
合并进本副本的 laws/ 目录，并重建 _meta.json。

来源（GitHub 开源，SIL/CC 数据，已在原会话核实）：
  github.com/LawRefBook/Laws  —— 本地镜像 lawrefbook-src/Laws-master

策略：
  1. 保留现有 1874 部（flk.npc.gov.cn + 已合并的 LawRefBook）
  2. 按标题去重，只补充标题不存在的新法规
  3. 部门规章 → group="部门规章"，subgroup=发布机关
  4. 重建 _meta.json（含 sources / updatedAt / laws 明细）

用法：
  python tools/expand_laws.py
"""
import os, sys, glob, json, hashlib, datetime, re

HERE = os.path.dirname(os.path.abspath(__file__))
APP = os.path.dirname(HERE)
sys.path.insert(0, HERE)
from lawrefbook_import import convert

SRC = r"path/to/Laws-master"
LAWS = os.path.join(APP, "laws")
META = os.path.join(LAWS, "_meta.json")

# 部门规章子目录 → group 统一为「部门规章」
DEPT = os.path.join(SRC, "部门规章")


def norm_title(t):
    return re.sub(r"\s+", "", t or "")


def main():
    # 1. 现有标题 + 现有 bbbs
    exist_titles = set()
    exist_ids = set()
    for f in glob.glob(os.path.join(LAWS, "*.json")):
        if os.path.basename(f) == "_meta.json":
            continue
        try:
            with open(f, encoding="utf-8") as fp:
                j = json.load(fp)
            exist_titles.add(norm_title(j.get("title", "")))
            exist_ids.add(j.get("bbbs", ""))
        except Exception:
            pass
    print("现有法规:", len(exist_titles))

    # 2. 收集部门规章 md（递归，跳过 _index）
    files = [f for f in glob.glob(os.path.join(DEPT, "**", "*.md"), recursive=True)
             if not os.path.basename(f).startswith("_")]
    print("部门规章 md:", len(files))

    added = 0
    dup = 0
    failed = 0
    for f in files:
        try:
            folder = os.path.basename(os.path.dirname(f))
            rec = convert(f, folder)
            if rec is None or not rec.get("blocks"):
                failed += 1
                continue
            title = norm_title(rec.get("title", ""))
            if not title or title in exist_titles:
                dup += 1
                continue
            rec["group"] = "部门规章"
            rec["subgroup"] = folder
            bbbs = hashlib.md5(rec["title"].encode("utf-8")).hexdigest()[:32]
            if bbbs in exist_ids:
                dup += 1
                continue
            rec["bbbs"] = bbbs
            out = os.path.join(LAWS, bbbs + ".json")
            with open(out, "w", encoding="utf-8") as fo:
                json.dump(rec, fo, ensure_ascii=False, separators=(",", ":"))
            exist_titles.add(title)
            exist_ids.add(bbbs)
            added += 1
        except Exception as e:
            failed += 1
    print(f"新增: {added}  重复跳过: {dup}  失败: {failed}")

    # 3. 重建 _meta.json
    meta_laws = {}
    groups = {}
    total = 0
    for f in glob.glob(os.path.join(LAWS, "*.json")):
        if os.path.basename(f) == "_meta.json":
            continue
        try:
            with open(f, encoding="utf-8") as fp:
                j = json.load(fp)
        except Exception:
            continue
        bbbs = j.get("bbbs") or os.path.splitext(os.path.basename(f))[0]
        g = j.get("group", "其他")
        meta_laws[bbbs] = {
            "title": j.get("title", ""),
            "gbrq": j.get("gbrq", ""),
            "group": g,
            "subgroup": j.get("subgroup", g),
            "articleCount": j.get("articleCount", 0),
            "savedAt": "",
        }
        groups[g] = groups.get(g, 0) + 1
        total += 1

    old = {}
    if os.path.exists(META):
        try:
            with open(META, encoding="utf-8") as fp:
                old = json.load(fp)
        except Exception:
            pass
    new_meta = {
        "laws": meta_laws,
        "groups": groups,
        "total": total,
        "updatedAt": datetime.datetime.now().isoformat(timespec="seconds"),
        "sources": ["flk.npc.gov.cn", "github.com/LawRefBook/Laws"],
    }
    with open(META, "w", encoding="utf-8") as fp:
        json.dump(new_meta, fp, ensure_ascii=False, separators=(",", ":"))
    print("总计法规:", total)
    print("分组:", groups)


if __name__ == "__main__":
    main()
