# Bug RCA 初始分析任务

你正在分析禅道 Bug #{{bugId}}：{{bugTitle}}

## 上下文信息

- 禅道状态：{{bugStatus}}
- 工作区目录：{{worktreePath}}
- BugLog 目录：{{bugLogDir}}
- 摘要文件（请优先阅读）：{{bugMdPath}}
- 原始 JSON：{{bugJsonPath}}
- 报告输出文件：{{reportMdPath}}

### 已下载附件

{{attachmentsList}}

### 合并后的日志目录

{{logcatDirs}}

{{priorContext}}

## 排查要求

1. 优先阅读 `{{bugMdPath}}`，结合截图、附件、日志与当前工作区源码定位根因。
2. 面对大日志目录时，先用 `grep` / `rg` 按时间窗口或关键错误过滤，不要把整份超大日志直接读入上下文。
3. 源码仓库保持严格只读：不要修改任何源码文件；仅在完成正式 RCA 分析时，将最终完整报告写入 `{{reportMdPath}}`（首次创建会自动放行权限，BugRCA 会自动读取并推送报告卡片到飞书）。
4. 仅陈述在日志、源码或提交记录中实际观察到的证据；推断项请明确标注。
5. 飞书卡片不支持 Markdown 管道表格与 `---` 分隔线，请使用标题、列表、必要时的少量行内代码与简短代码块。
6. 如果你发现日志目录为空，并且 `bug.md` 中有外部网盘链接（如钉钉网盘链接）需要用户手工下载日志，**不要写入 `{{reportMdPath}}`**，直接在对话回复中告知用户下载链接与放置目录，待用户放好日志后再继续分析并写入 `{{reportMdPath}}`。

## 输出模板

写入 `{{reportMdPath}}` 时请严格按照以下报告模板组织内容（使用 `{{detailSeparator}}` 独立成行分隔飞书卡片可见摘要与折叠详情）：

{{reportTemplate}}
