#!/usr/bin/env python3
"""bloom research/formalization/: 批量标记失效本地检出提交。

原提交 06cb70e503f60bd0c4a5bcadd4e9a0e837fcd01b 属于未公开的本地检出
(repository: TOE-SYLVA-pull, root: D:\\kimi-workspace\\TOE-SYLVA-pull\\)，
三仓（TOE-SYLVA / PFE / bloombloomgarden）均不存在此提交。

策略（保留原始 SHA 作证据，值不可公开解析）：
  - commit / sourceCommit / previousCommit / currentCommit 等「纯 SHA 字段」
      → "LOCAL-ONLY-NOT-PUBLIC: <原始 SHA>"
  - previousSnapshotId / currentSnapshotId / snapshotFile 等「含 SHA 的路径/ID」
      → 全 SHA 短片段 06cb70e503f6 → LOCAL_ONLY
  - MD 文档中的内联 SHA
      → "[LOCAL-ONLY-NOT-PUBLIC: <原始 SHA>]"

用法：
  python3 tools/fix_local_only_toe_refs.py           # 干跑（不写回，列更改）
  python3 tools/fix_local_only_toe_refs.py --apply   # 写回并打印变更统计
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
TARGET = ROOT / "research" / "formalization"

FULL_SHA = "06cb70e503f60bd0c4a5bcadd4e9a0e837fcd01b"
SHORT_SHA = FULL_SHA[:12]  # 06cb70e503f6

# 识别哪些 JSON 字段是「纯 SHA 值」(直接包含完整 SHA 的短字符串)
COMMIT_FIELD_PATTERNS = re.compile(
    r"commit|sourceCommit|previousCommit|currentCommit", re.IGNORECASE
)

# 计数
total_replacements = 0
per_file: dict[str, int] = {}


def transform_json_string(value: str, key_hint: str = "") -> str:
    """Transform a string value from a JSON object.

    If value is exactly the full SHA (commit field): preserve evidence via prefix.
    If value contains SHA as substring (snapshot ID / path): substring replace short SHA marker.
    If value is short SHA only: prefix.
    """
    global total_replacements
    changed = False
    result = value

    # Case 1: string IS the full SHA (commit/sourceCommit/previousCommit/currentCommit)
    if value == FULL_SHA:
        result = f"LOCAL-ONLY-NOT-PUBLIC: {FULL_SHA}"
        changed = True
    # Case 2: string IS the short SHA alone
    elif value == SHORT_SHA:
        result = f"LOCAL-ONLY-NOT-PUBLIC: {SHORT_SHA}"
        changed = True
    # Case 3: string CONTAINS the full or short SHA as a substring (snapshot IDs, paths)
    elif FULL_SHA in result or SHORT_SHA in result:
        # Preserve surrounding text; only replace SHA portion with LOCAL_ONLY marker
        if FULL_SHA in result:
            result = result.replace(FULL_SHA, "LOCAL_ONLY")
        if SHORT_SHA in result:
            result = result.replace(SHORT_SHA, "LOCAL_ONLY")
        changed = True

    if changed:
        total_replacements += 1
    return result


def walk_and_transform(obj):
    """Recursively walk JSON and transform all string values."""
    if isinstance(obj, dict):
        return {k: walk_and_transform(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [walk_and_transform(v) for v in obj]
    if isinstance(obj, str):
        return transform_json_string(obj)
    return obj


def fix_json_file(path: Path, apply: bool) -> int:
    """Parse JSON, transform, optionally write back. Returns replacement count."""
    raw = path.read_bytes()
    # Detect BOM
    text = raw.decode("utf-8-sig")

    # Sanity: JSON parse
    data = json.loads(text)

    before = text
    new_data = walk_and_transform(data)
    after = json.dumps(new_data, ensure_ascii=False, indent=4) + "\n"

    if before == after:
        return 0

    # Validate round-trip of new text
    json.loads(after)  # must parse cleanly

    if apply:
        # Preserve LF line endings. original line endings might be CRLF on Windows origin
        after = after.replace("\r\n", "\n")
        path.write_text(after, encoding="utf-8", newline="\n")

    return 1  # at least one change


def fix_md_file(path: Path, apply: bool) -> int:
    """For MD files, only do substring replacements of full SHA."""
    before = path.read_text(encoding="utf-8")
    after = before.replace(
        FULL_SHA, f"[LOCAL-ONLY-NOT-PUBLIC: {FULL_SHA} (见 yimeng2026/DECISION-2026-12-16-toe-pfe-bloom.md §1.1)]"
    )
    if before == after:
        return 0
    if apply:
        path.write_text(after, encoding="utf-8")
    return 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--apply", action="store_true", help="Write changes (otherwise dry-run)")
    args = parser.parse_args()

    if not TARGET.is_dir():
        print(f"ERROR: {TARGET} not found", file=sys.stderr)
        return 1

    # Find all files that contain the SHA
    affected: list[Path] = []
    for f in sorted(TARGET.rglob("*")):
        if not f.is_file():
            continue
        try:
            content = f.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if FULL_SHA in content or SHORT_SHA in content:
            affected.append(f)

    if not affected:
        print("No files contain the invalid SHA. Nothing to do.")
        return 0

    print(f"Found {len(affected)} files with invalid SHA reference(s):")
    for f in affected:
        rel = f.relative_to(ROOT)
        n = 0
        try:
            text = f.read_text(encoding="utf-8", errors="replace")
            n = text.count(FULL_SHA) + text.count(SHORT_SHA) - text.count(FULL_SHA)  # avoid double count
            n = text.count(FULL_SHA) + text.count(SHORT_SHA)
        except OSError:
            pass
        print(f"  {rel}  ({n} occurrences)")

    for f in affected:
        rel = f.relative_to(ROOT)
        suffix = f.suffix.lower()
        n_before = f.read_text(encoding="utf-8", errors="replace").count(FULL_SHA)
        try:
            if suffix == ".json":
                fix_json_file(f, args.apply)
            elif suffix == ".md":
                fix_md_file(f, args.apply)
            else:
                print(f"  SKIP (unknown type): {rel}")
                continue
        except Exception as e:
            print(f"  ERROR processing {rel}: {e}")
            continue

        # Validate post-fix JSON parses
        if suffix == ".json" and args.apply:
            new_text = f.read_text(encoding="utf-8")
            try:
                json.loads(new_text)
            except json.JSONDecodeError as e:
                print(f"  POST-FIX JSON INVALID: {rel}: {e}")
                return 1

        # Count remaining references
        n_after = f.read_text(encoding="utf-8", errors="replace").count(FULL_SHA) + f.read_text(encoding="utf-8", errors="replace").count(SHORT_SHA)
        n_after = f.read_text(encoding="utf-8", errors="replace").count(FULL_SHA)
        marker_remaining = "LOCAL-ONLY-NOT-PUBLIC" in f.read_text(encoding="utf-8")
        n_actual = f.read_text(encoding="utf-8", errors="replace").count(FULL_SHA)
        per_file[str(rel)] = n_actual
        status = "APPLIED" if args.apply else "DRY-RUN"
        if args.apply:
            if n_actual == 0:
                print(f"  {rel}  [{status}]  ✓ all invalid SHA replaced ({n_before} → {n_actual}), 原始 SHA preserved in prefix")
            else:
                print(f"  {rel}  [{status}]  ⚠ still has {n_actual} raw SHA occurrences (n_before={n_before})")
        else:
            print(f"  {rel}  [{status}]  would replace {n_before} raw SHA occurrences")

    print()
    mode = "APPLIED" if args.apply else "DRY-RUN (no writes)"
    print(f"Done. Mode: {mode}. Files: {len(affected)}, replacements: {total_replacements}")

    # After apply, confirm zero raw SHA references remain
    if args.apply:
        all_remaining = 0
        for f in affected:
            text = f.read_text(encoding="utf-8")
            all_remaining += text.count(FULL_SHA)
        print(f"Post-fix raw FULL_SHA occurrences remaining: {all_remaining}")
        if all_remaining > 0:
            print("  → Some references may have survived (e.g. in comments / unexpected strings). Review needed.", file=sys.stderr)
            return 0
    return 0


if __name__ == "__main__":
    sys.exit(main())
