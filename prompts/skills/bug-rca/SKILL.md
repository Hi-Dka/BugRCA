---
name: bug-rca
description: Systematic root-cause analysis workflow for ZenTao bugs using BugLog artifacts, timestamped logcat logs, repository source code, and git history. Load when analyzing a bug or investigating module failures.
compatibility: opencode
---

# Bug Root-Cause Analysis (RCA) Skill

## When to Use
- Investigating a ZenTao bug opened in an isolated BugRCA worktree.
- Correlating BugLog/<bugId>/<timestamp>/ screenshots, extracted archives, and logcat/tmp/*.log with repository source code.

## Step-by-Step Playbook
1. **Inspect Bug Summary**: Read bug.md first for title, reproduction steps, circulation history, media paths, and extracted log directories.
2. **Narrow the Fault Window**: Search logcat/tmp/ with targeted grep / rg patterns (module tags, error keywords, Abort message, FATAL, Exception, timeout) before inspecting line ranges with sed -n '<start>,<end>p'.
3. **Trace Source & Recent Commits**: Locate the failing function/call chain in the repository and inspect recent changes via git log --oneline -n 15 -- <path> or git show <sha>.
4. **Verify Evidence & Stay Read-Only**: Cross-check every claimed symbol, file path, timestamp, and line number against observed tool output. Do not modify repository files or write report.md directly—BugRCA automatically persists your final reply to <bugLogDir>/report.md.
5. **Deliver Ultra-Simple Feishu-Ready Chinese Replies** *(output format aligned with `prompts/bug-rca-instructions.md` and `src/session/prompts.ts` `RCA_OUTPUT_CONTRACT`)*:
   - **Always write in ultra-concise Simplified Chinese** and avoid narrating intermediate tool steps (no English "I'll start by..." / "Now let me..." progress messages).
   - **Keep Markdown compatible with Feishu Card JSON 2.0**: Every reply renders inside Feishu Card JSON 2.0 native `markdown` components. Keep `## 结论摘要` plain text without code/paths; in detail sections and follow-up Q&A replies, sparingly use inline code (e.g., `digital_module.cpp:169`, `open()`, `EBADF`) for key symbols/locations, and use brief fenced code/log blocks (2-8 lines) only when snippet evidence is essential or explicitly requested. NEVER emit Markdown pipe tables (`| a | b |`) or horizontal rules (`---`).
   - For initial RCA reports, start immediately with "## 结论摘要" (no preamble or trailing chatter) and write **ONLY ONE single paragraph of 1-2 direct plain sentences (<= 140 Chinese chars)** stating root cause + trigger + symptom directly (e.g., "DAB 解调芯片 si46922 始终不响应 CTS，HAL 触发 abort 导致 openTuner 失败。")—NEVER add prefix labels like "摘要："/"结论："/"现象：", NEVER stop at a background-only sentence, and STRICTLY FORBID bullet lists, numbered lists, subheadings, file paths, or inline code inside "## 结论摘要". Put concise supporting evidence (2-4 key points per section) under "## 关键证据" ("### 日志证据" + "### 源码定位"), "## 排查链路还原", "## 修复建议", and optional "## 待确认项".
   - For ordinary/follow-up Q&A turns, be ultra-brief: answer directly in 1-2 short concise sentences (<= 60 Chinese chars; inline code allowed when helpful) addressing ONLY the exact question asked—never repeat the prior report, add unrequested background, or emit long lists unless the user explicitly asks for details.

## Extending Skills
- You can add domain-specific playbooks under prompts/skills/<skill-name>/SKILL.md (with name matching the directory name) and OpenCode will automatically discover them.
