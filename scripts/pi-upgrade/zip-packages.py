# -*- coding: utf-8 -*-
"""列运行时包（pi-runtime.zip）里的依赖包清单，和一份旧清单比，看多了 / 少了哪些包。
只读。用法：python zip-packages.py <zip> [写出的清单文件] [--diff <旧清单文件>]"""
import io
import json
import os
import re
import sys
import zipfile

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
args = [a for a in sys.argv[1:] if not a.startswith("--")]
diff_against = None
if "--diff" in sys.argv:
    diff_against = sys.argv[sys.argv.index("--diff") + 1]
    args = [a for a in args if a != diff_against]
path = args[0]
out = args[1] if len(args) > 1 else None

names = set()
versions = {}
prefix = None
with zipfile.ZipFile(path) as zf:
    for info in zf.infolist():
        name = info.filename
        if prefix is None:
            # zip 里运行时根的前缀（可能直接以 packages/ 开头，也可能带一层目录）
            hit = re.search(r"(?:^|/)packages/coding-agent/package\.json$", name)
            if hit:
                prefix = name[: hit.start()]
        parts = name.split("/")
        for i, part in enumerate(parts):
            if part != "node_modules" or i + 1 >= len(parts) - 1:
                continue
            scope = parts[i + 1]
            pkg = f"{scope}/{parts[i + 2]}" if scope.startswith("@") and i + 2 < len(parts) else scope
            if pkg not in names:
                names.add(pkg)
                manifest = "/".join(parts[: i + 1 + (2 if scope.startswith("@") else 1)]) + "/package.json"
                try:
                    data = json.loads(zf.read(prefix + manifest if prefix and (prefix + manifest) in zf.namelist() else manifest))
                    versions[pkg] = (data.get("version"), data.get("name"))
                except Exception:
                    versions[pkg] = (None, None)
print("zip：", os.path.basename(path), "｜运行时根前缀：", repr(prefix), "｜依赖包", len(names), "个")
own = sorted(n for n in names if n.startswith("@earendil-works/"))
print("@earendil-works/* 包：")
for n in own:
    print(f"   {n:42s} {versions.get(n, ('?',))[0]}")
bad = [n for n in own if versions.get(n, ("?",))[0] not in (None, "1.8.0-15") and not n.split("/")[1] in ("design-tokens", "elanor-fonts", "elanor-icons-react", "elanor-react", "gondolin", "pi-images")]
print("里面版本不是 1.8.0-15 的（workspace 包混进了真上游副本）：", bad or "无")
if out:
    open(out, "w", encoding="utf-8", newline="\n").write("\n".join(sorted(names)) + "\n")
    print("清单写到：", out)
if diff_against and os.path.exists(diff_against):
    old = set(open(diff_against, encoding="utf-8").read().split("\n")) - {""}
    print("比旧清单多：", sorted(names - old))
    print("比旧清单少：", sorted(old - names))
