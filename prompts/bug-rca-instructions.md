# BugRCA 解 Bug 分析指南（可随时补充）

> 本文件通过 OpenCode `instructions` 自动挂载到每次 Bug RCA 会话与追问中。  
> 你可以随时在此补充特定项目、模块或工具链的排查经验，无需改动代码（新开或重启会话即生效）。

---

## 一、标准排查流程

1. **先读上下文**：优先读取 `BugLog/<bugId>/<timestamp>/bug.md` 与 `bug.json`，明确现象、复现步骤、流转记录、指派人及附件目录（`./media/` 与 `./log/`）。
2. **定位异常时间窗口**：对于 `logcat/tmp/` 下的时间戳日志，不要整目录通读；先结合现象/截图时间或关键 TAG（`grep` / `rg`）锁定故障前后的时间点，再精读上下文行。
3. **结合源码与提交历史取证**：
   - 顺着日志中的模块名、类/函数名、错误码回到当前工作区源码排查实现逻辑；
   - 必要时通过 `git log` / `git show` 检查近期相关提交是否引入回归。
4. **结合 MCP 工具补充背景**（如当前会话已挂载 `ZenTao` 等 MCP）：如需关联需求、前置 Bug、历史单据或版本构建信息，可按只读方式查询；严禁擅自修改禅道状态或代码文件。

---

## 二、分析与输出纪律

- **严禁臆测**：只能陈述你在日志、源码、Git 提交或工具输出中**亲眼看到**的文件路径、符号名、日志行和行号；推测内容必须明确标注「推断」。
- **安全与只读约束**：保持只读排查，不修改工作区源码；Shell 命令优先使用 `rg`、`grep`、`ls`、`head`、`tail`、`sed -n`、`awk`（纯过滤打印）、`git log/show/diff/blame`，避免会触发写文件或子 Shell 拦截的复杂脚本。
- **报告结构清晰**：结论尽量包含「1. 核心根因」「2. 关键证据（日志时间点 + 源码位置）」「3. 排查链路还原」「4. 修复方向建议（供人工参考）」。

---

## 三、项目 / 模块专属经验（可随时在下方补充）

<!-- 示例格式：
### RadioHal / 收音机模块
- `spi-bridge` / `dab-tuner-47942`：常见错误 `Bad file descriptor` / `Timeout to wait first CTS`，重点检查 `digital_module.cpp` 的 `open()` / `waitHWStatus` 与上电时序。
- 关键日志目录：`android/logcat/tmp/`，先搜 `openTuner|STATUS_ERROR|spi-bridge|Abort message`。
-->
