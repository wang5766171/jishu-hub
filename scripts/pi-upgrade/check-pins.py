# -*- coding: utf-8 -*-
"""fork 合并后的钉版核查（v0.10.1 需求7）：
  ① fork 里所有 package.json（不含 node_modules）对 @earendil-works/* 的依赖，版本不是目标版本的逐条列出；
  ② 根 lock 里 node_modules/@earendil-works/* 的条目：不是 workspace 链接（会被当成外部包装进来）的逐条列出；
  ③ packages/ 和 apps/ 下有清单、却不在主仓 upgrade-version.mjs 清单里的目录。
只读。用法：python check-pins.py <fork 目录> <目标版本> <主仓 scripts/upgrade-version.mjs>"""
import io
import json
import os
import re
import sys

sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding="utf-8")
fork, want, script = sys.argv[1], sys.argv[2], sys.argv[3]
bad = []
manifests = 0
for dirpath, dirnames, filenames in os.walk(fork):
    dirnames[:] = [d for d in dirnames if d not in ("node_modules", ".git", "dist", ".turbo", ".cache")]
    if "package.json" not in filenames or os.path.basename(dirpath) == "install-lock":
        continue
    manifests += 1
    rel = os.path.relpath(os.path.join(dirpath, "package.json"), fork).replace("\\", "/")
    data = json.load(open(os.path.join(dirpath, "package.json"), encoding="utf-8"))
    own = data.get("name", "")
    for section in ("dependencies", "devDependencies", "peerDependencies", "optionalDependencies", "overrides"):
        block = data.get(section) or {}
        if not isinstance(block, dict):
            continue
        for dep, spec in block.items():
            if dep.startswith("@earendil-works/") and dep != own:
                text = json.dumps(spec)
                if want not in text:
                    bad.append(f"{rel} {section} {dep} {text}")
print(f"① 清单 {manifests} 份；对内部包的依赖版本不含「{want}」的 {len(bad)} 条")
for line in bad:
    print("   ", line)

lock = json.load(open(os.path.join(fork, "package-lock.json"), encoding="utf-8"))
foreign = []
for key, entry in lock.get("packages", {}).items():
    m = re.match(r"(?:.*)node_modules/(@earendil-works/[^/]+)$", key)
    if not m:
        continue
    if entry.get("link"):
        continue
    version = entry.get("version", "")
    resolved = entry.get("resolved", "")
    if want not in version or "registry" in resolved:
        foreign.append(f"{key}  version={version}  resolved={resolved[:70]}")
print(f"② lock 里被当成外部包的 @earendil-works/* 条目 {len(foreign)} 个")
for line in foreign:
    print("   ", line)

text = open(script, encoding="utf-8").read()
listed = set(re.findall(r'"(packages/[^"/]+/package\.json)"', text))
names = set(re.findall(r'"(@earendil-works/[^"]+)"', text))
have = []
for group in ("packages", "apps"):
    root = os.path.join(fork, group)
    if not os.path.isdir(root):
        continue
    for name in sorted(os.listdir(root)):
        full = os.path.join(root, name, "package.json")
        if os.path.isfile(full):
            pkg = json.load(open(full, encoding="utf-8"))
            have.append((group, name, pkg.get("name", "")))
unlisted = [f"{g}/{n}（{pkg}）" for g, n, pkg in have if g == "packages" and f"{g}/{n}/package.json" not in listed]
unknown = [f"{g}/{n} 依赖 {d}" for g, n, pkg in have for d in {** (json.load(open(os.path.join(fork, g, n, 'package.json'), encoding='utf-8')).get('dependencies') or {}), ** (json.load(open(os.path.join(fork, g, n, 'package.json'), encoding='utf-8')).get('devDependencies') or {})} if d.startswith("@earendil-works/") and d not in names]
print(f"③ 有清单的 workspace 成员：packages {sum(1 for h in have if h[0]=='packages')} 个、apps {sum(1 for h in have if h[0]=='apps')} 个（{', '.join(n for g,n,_ in have if g=='apps')}）")
print(f"   upgrade-version.mjs 的清单里没有的 packages：{unlisted or '无'}")
print(f"   upgrade-version.mjs 的 internalDeps 里没有的内部包名：{sorted(set(unknown)) or '无'}")
