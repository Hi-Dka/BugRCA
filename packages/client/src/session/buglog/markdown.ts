import path from 'node:path';
import { type ConsolidatedLogcatSummary } from '../../archive';
import { type ZenTaoBugAction, type ZenTaoBugDetailData } from '../../zentao';
import { type InlineImageOutcome, htmlToMarkdown } from '../htmlToMarkdown';
import { type AttachmentOutcome } from './types';

/**
 * Pads a non-negative integer to at least two digits with a leading zero.
 *
 * @param value - Numeric value to pad.
 * @returns Zero-padded string representation.
 */
function pad2(value: number): string {
    return String(value).padStart(2, '0');
}

/**
 * Formats a `Date` into a local `YYYYMMDD-HHmmss` timestamp suitable for BugLog subdirectory names.
 *
 * @param date - Date instance to format using local time components.
 * @returns Timestamp string in `YYYYMMDD-HHmmss` format.
 */
export function formatBugLogTimestamp(date: Date): string {
    return (
        `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
        `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`
    );
}

/**
 * Converts a compact `YYYYMMDD-HHmmss` timestamp token into a human-readable `YYYY-MM-DD HH:mm:ss` string.
 *
 * @param token - Compact timestamp token to format.
 * @returns Human-readable date-time string.
 */
function formatReadableTimestampToken(token: string): string {
    return (
        `${token.slice(0, 4)}-${token.slice(4, 6)}-${token.slice(6, 8)} ` +
        `${token.slice(9, 11)}:${token.slice(11, 13)}:${token.slice(13, 15)}`
    );
}

/**
 * Formats a Markdown bullet summarizing a consolidated logcat `tmp/` directory, including file count, wall-clock time span, unsynced files, and collision renames.
 *
 * @param bugLogDir - Root BugLog directory used to compute relative paths.
 * @param summary - Consolidated logcat summary metadata.
 * @returns Formatted Markdown list item string.
 */
function formatLogcatSummaryLine(bugLogDir: string, summary: ConsolidatedLogcatSummary): string {
    const relTmp = `./${path.relative(bugLogDir, summary.tmpDir).replace(/\\/g, '/')}/`;
    const parts: string[] = [`${summary.fileCount} files`];

    if (summary.timestamps.wallClockStart && summary.timestamps.wallClockEnd) {
        parts.push(
            `time span ${formatReadableTimestampToken(summary.timestamps.wallClockStart)} ~ ${formatReadableTimestampToken(summary.timestamps.wallClockEnd)}`,
        );
    }
    if (summary.timestamps.unsyncedFileCount > 0) {
        parts.push(`${summary.timestamps.unsyncedFileCount} pre-sync (<2000) files`);
    }
    if (summary.renamedCollisions > 0) {
        parts.push(`${summary.renamedCollisions} collision-renamed (-2/-3)`);
    }

    return `  - Logcat \`tmp/\`: \`${relTmp}\` (${parts.join(', ')})`;
}

/**
 * Normalizes a ZenTao action history field value by converting embedded HTML to single-line Markdown and truncating to 240 characters.
 *
 * @param raw - Raw history field value string.
 * @param imageOutcomes - Map of inline image download outcomes used when converting HTML.
 * @returns Cleaned and optionally truncated display string.
 */
function formatHistoryValue(
    raw: string,
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>,
): string {
    if (!raw) {
        return '';
    }
    const cleaned = /<[^>]+>/.test(raw)
        ? htmlToMarkdown(raw, imageOutcomes).replace(/\n+/g, ' ')
        : raw.trim();
    return cleaned.length > 240 ? `${cleaned.slice(0, 237)}...` : cleaned;
}

/**
 * Renders a single ZenTao bug action (header, comment, field history diffs, and attached files) into Markdown lines.
 *
 * @param action - ZenTao bug action entry to render.
 * @param bugLogDir - Root BugLog directory used to compute relative attachment paths.
 * @param imageOutcomes - Map of inline image download outcomes for comment and history HTML conversion.
 * @param attachmentById - Lookup map from ZenTao file ID to its download and extraction outcome.
 * @returns Array of Markdown lines representing the action section.
 */
function renderActionMarkdownLines(
    action: ZenTaoBugAction,
    bugLogDir: string,
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>,
    attachmentById: ReadonlyMap<number, AttachmentOutcome>,
): string[] {
    const lines: string[] = [];
    const extraSuffix =
        action.extra && action.extra.trim().length > 0 ? ` (${action.extra.trim()})` : '';
    lines.push(
        `### #${action.id} [${action.date}] ${action.actor} - ${action.action}${extraSuffix}`,
    );

    const renderedComment = htmlToMarkdown(action.comment, imageOutcomes);
    if (renderedComment.length > 0) {
        lines.push('', renderedComment);
    }

    if (action.history.length > 0) {
        lines.push('');
        for (const item of action.history) {
            const oldDisplay = formatHistoryValue(item.oldValue || item.old, imageOutcomes);
            const newDisplay = formatHistoryValue(item.newValue || item.new, imageOutcomes);
            const diffDisplay = item.diff ? formatHistoryValue(item.diff, imageOutcomes) : '';
            if (oldDisplay || newDisplay) {
                lines.push(`- ${item.field}: \`${oldDisplay}\` -> \`${newDisplay}\``);
            } else if (diffDisplay) {
                lines.push(`- ${item.field}: \`${diffDisplay}\``);
            }
        }
    }

    const actionFileList = Object.values(action.files);
    if (actionFileList.length > 0) {
        lines.push('');
        for (const f of actionFileList) {
            const outcome = attachmentById.get(f.id);
            if (outcome?.localPath) {
                const relFile = `./${path.relative(bugLogDir, outcome.localPath).replace(/\\/g, '/')}`;
                const extractedNote = outcome.extracted
                    ? ` (extracted: \`./${path.relative(bugLogDir, outcome.extracted.extractedDir).replace(/\\/g, '/')}/\`)`
                    : outcome.extractError
                      ? ` (extraction failed: ${outcome.extractError})`
                      : '';
                lines.push(`- File [${f.id}]: \`${relFile}\`${extractedNote}`);
            } else if (outcome?.downloadError) {
                lines.push(
                    `- File [${f.id}]: ${f.title || f.name} (download failed: ${outcome.downloadError})`,
                );
            } else {
                lines.push(`- File [${f.id}]: ${f.title || f.name}`);
            }
        }
    }
    lines.push('');
    return lines;
}

/**
 * Renders the complete `bug.md` Markdown summary for a materialized BugLog directory, including metadata, warnings, steps, diagnostic notes, media, logs, and action history.
 *
 * @param params - Formatting inputs containing `bugLogDir`, ZenTao `detail`, `imageOutcomes`, `attachmentOutcomes`, and `warnings`.
 * @returns Full Markdown document string terminated with a trailing newline.
 */
export function formatBugMarkdown(params: {
    bugLogDir: string;
    detail: ZenTaoBugDetailData;
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>;
    attachmentOutcomes: readonly AttachmentOutcome[];
    warnings: readonly string[];
}): string {
    const { bugLogDir, detail, imageOutcomes, attachmentOutcomes, warnings } = params;
    const { bug, actions } = detail;
    const lines: string[] = [`# Bug #${bug.id}: ${bug.title}`, ''];

    lines.push(
        `- Status: ${bug.status}${bug.subStatus ? ` (${bug.subStatus})` : ''}`,
        ...(bug.product !== undefined ? [`- Product ID: ${bug.product}`] : []),
        ...(bug.projectName ? [`- Project: ${bug.projectName}`] : []),
        ...(bug.type ? [`- Type: ${bug.type}`] : []),
        ...(bug.severity !== undefined ? [`- Severity: ${bug.severity}`] : []),
        ...(bug.pri !== undefined ? [`- Priority: ${bug.pri}`] : []),
        `- Assigned To: ${bug.assignedTo ?? 'N/A'}`,
        `- Opened By: ${bug.openedBy ?? 'N/A'}`,
        `- Opened Date: ${bug.openedDate ?? 'N/A'}`,
        ...(bug.openedBuild ? [`- Opened Build: ${bug.openedBuild}`] : []),
        ...(bug.activatedCount !== undefined && bug.activatedCount > 0
            ? [
                  `- Activated Count: ${bug.activatedCount}${bug.activatedDate ? ` (last: ${bug.activatedDate})` : ''}`,
              ]
            : []),
        ...(bug.resolution
            ? [
                  `- Resolution: ${bug.resolution}${bug.resolvedBy ? ` by ${bug.resolvedBy}` : ''}${bug.resolvedDate ? ` at ${bug.resolvedDate}` : ''}${bug.resolvedBuild ? ` (build: ${bug.resolvedBuild})` : ''}`,
              ]
            : []),
        ...(bug.closedBy || bug.closedDate
            ? [`- Closed: ${bug.closedBy ?? 'N/A'}${bug.closedDate ? ` at ${bug.closedDate}` : ''}`]
            : []),
        '',
    );

    if (warnings.length > 0) {
        lines.push('## Warnings', '');
        for (const warning of warnings) {
            lines.push(`- ${warning}`);
        }
        lines.push('');
    }

    const attachmentById = new Map<number, AttachmentOutcome>();
    for (const item of attachmentOutcomes) {
        attachmentById.set(item.file.id, item);
    }

    const renderedSteps = htmlToMarkdown(bug.steps, imageOutcomes);
    lines.push('## Steps', '', renderedSteps || '(empty)', '');

    const reasonMd = bug.Bugreason ? htmlToMarkdown(bug.Bugreason, imageOutcomes) : '';
    const counterplanMd = bug.Bugcounterplan
        ? htmlToMarkdown(bug.Bugcounterplan, imageOutcomes)
        : '';
    const selfTestMd = bug.Selftestresults
        ? htmlToMarkdown(bug.Selftestresults, imageOutcomes)
        : '';

    if (reasonMd || counterplanMd || selfTestMd) {
        lines.push('## Diagnostic & Resolution Notes', '');
        if (reasonMd) lines.push('### Bug Reason', '', reasonMd, '');
        if (counterplanMd) lines.push('### Counterplan', '', counterplanMd, '');
        if (selfTestMd) lines.push('### Self-Test Results', '', selfTestMd, '');
    }

    const mediaAttachments = attachmentOutcomes.filter((a) => a.category === 'media');
    const logAttachments = attachmentOutcomes.filter((a) => a.category === 'log');
    const inlineImages = [...imageOutcomes.values()];

    lines.push('## Media', '');
    if (inlineImages.length === 0 && mediaAttachments.length === 0) {
        lines.push('(none)');
    } else {
        for (const img of inlineImages) {
            if (img.localPath) {
                lines.push(
                    `- [inline] \`./media/${img.target.fileName}\` <- ${img.target.downloadUrl}`,
                );
            } else {
                lines.push(
                    `- [inline] ${img.target.fileName} <- ${img.target.downloadUrl} [ERROR: ${img.error ?? 'download failed'}]`,
                );
            }
        }
        for (const item of mediaAttachments) {
            if (item.localPath) {
                lines.push(
                    `- [${item.file.id}] \`./media/${path.basename(item.localPath)}\` (${item.file.size} bytes) <- ${item.downloadUrl}`,
                );
            } else {
                lines.push(
                    `- [${item.file.id}] ${item.file.title || item.file.name} <- ${item.downloadUrl} [ERROR: ${item.downloadError ?? 'download failed'}]`,
                );
            }
        }
    }
    lines.push('');

    const hasLogcatTmp = logAttachments.some(
        (item) => (item.extracted?.logcatDirs.length ?? 0) > 0,
    );

    lines.push('## Logs & Attachments', '');
    if (hasLogcatTmp) {
        lines.push(
            '> **Agent Log Inspection Guide**: Timestamped log files inside `tmp/` can be very large in aggregate. Pick specific timestamped `.log` files matching the failure window or filter with `grep`/`rg` inside the listed `tmp/` directory instead of reading entire log directories.',
            '',
        );
    }

    if (logAttachments.length === 0) {
        lines.push('(none)');
    } else {
        for (const item of logAttachments) {
            if (!item.localPath) {
                lines.push(
                    `- [${item.file.id}] ${item.file.title || item.file.name} <- ${item.downloadUrl} [ERROR: ${item.downloadError ?? 'download failed'}]`,
                );
                continue;
            }
            lines.push(
                `- [${item.file.id}] \`./log/${path.basename(item.localPath)}\` (${item.file.size} bytes) <- ${item.downloadUrl}`,
            );
            if (item.extracted) {
                const relExtracted = `./${path.relative(bugLogDir, item.extracted.extractedDir).replace(/\\/g, '/')}/`;
                lines.push(`  - Extracted: \`${relExtracted}\``);
                for (const logcat of item.extracted.logcatDirs) {
                    lines.push(formatLogcatSummaryLine(bugLogDir, logcat));
                }
            } else if (item.extractError) {
                lines.push(`  - Extraction warning: ${item.extractError}`);
            }
        }
    }
    lines.push('');

    lines.push('## Actions', '');
    if (actions.length === 0) {
        lines.push('(none)');
    } else {
        for (const action of actions) {
            lines.push(
                ...renderActionMarkdownLines(action, bugLogDir, imageOutcomes, attachmentById),
            );
        }
    }

    return `${lines.join('\n')}\n`;
}
