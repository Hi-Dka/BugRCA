---
name: bug-rca
description: Systematic root-cause analysis workflow for ZenTao bugs using BugLog artifacts, timestamped logcat logs, repository source code, and git history. Load when analyzing a bug or investigating module failures.
compatibility: opencode
---

# Bug Root-Cause Analysis (RCA) Skill

## When to Use
- Investigating a ZenTao bug opened in an isolated BugRCA worktree.
- Correlating `BugLog/<bugId>/<timestamp>/` screenshots, extracted archives, and `logcat/tmp/*.log` with repository source code.

## Step-by-Step Playbook
1. **Inspect Bug Summary**: Read `bug.md` first for title, reproduction steps, circulation history, media paths, and extracted log directories.
2. **Narrow the Fault Window**: Search `logcat/tmp/` with targeted `grep` / `rg` patterns (module tags, error keywords, `Abort message`, `FATAL`, `Exception`, `timeout`) before inspecting line ranges with `sed -n '<start>,<end>p'`.
3. **Trace Source & Recent Commits**: Locate the failing function/call chain in the repository and inspect recent changes via `git log --oneline -n 15 -- <path>` or `git show <sha>`.
4. **Verify Evidence & Stay Read-Only**: Cross-check every claimed symbol, file path, timestamp, and line number against observed tool output. Do not modify repository files or write `report.md` directly—BugRCA automatically persists your final reply to `<bugLogDir>/report.md`.
5. **Deliver Structured RCA Report**:
   - Start immediately with `## 结论摘要` (no preamble like `"I'll start by..."` and no trailing filler).
   - Avoid Markdown tables (`| a | b |`) and large fenced code blocks (` ``` `) so both `report.md` and Feishu collapse/expand cards render cleanly; use bullet points (`- **字段：** ...`) and inline code instead.
   - Follow the exact sections: `## 结论摘要` (2–4 concise bullets for Feishu collapsed preview: `问题归因` / `触发机制` / `置信度`), `## 关键证据` (`### 日志证据` + `### 源码定位`), `## 排查链路还原`, `## 修复建议`, and optional `## 待确认项`.

## Extending Skills
- You can add domain-specific playbooks under `prompts/skills/<skill-name>/SKILL.md` (with `name` matching the directory name) and OpenCode will automatically discover them.
