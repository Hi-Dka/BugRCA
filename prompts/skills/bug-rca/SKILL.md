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
4. **Verify Evidence**: Cross-check every claimed symbol, file path, timestamp, and line number against observed tool output. Do not fabricate unverified details.
5. **Deliver Actionable RCA**: Summarize root cause, reproduction/failure timeline, exact code/log evidence, and concrete fix suggestions.

## Extending Skills
- You can add domain-specific playbooks under `prompts/skills/<skill-name>/SKILL.md` (with `name` matching the directory name) and OpenCode will automatically discover them.
