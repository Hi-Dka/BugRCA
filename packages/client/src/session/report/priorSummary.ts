import { DEFAULT_DETAIL_SEPARATOR } from '../prompts';
import { FENCE_LINE_REGEX } from './types';

/**
 * Removes standalone `detailSeparator` marker lines outside fenced code blocks so persisted
 * `report.md` and plain summaries stay free of card-splitting control comments.
 */
export function stripDetailSeparator(
    markdown: string,
    detailSeparator: string = DEFAULT_DETAIL_SEPARATOR,
): string {
    const normalized = markdown.replace(/\r\n/g, '\n').trim();
    const marker = detailSeparator.trim();
    if (normalized.length === 0 || marker.length === 0) {
        return normalized;
    }

    const lines = normalized.split('\n');
    const kept: string[] = [];
    let inFence = false;
    for (const line of lines) {
        if (FENCE_LINE_REGEX.test(line)) {
            inFence = !inFence;
            kept.push(line);
            continue;
        }
        if (!inFence && line.trim() === marker) {
            continue;
        }
        kept.push(line);
    }

    return kept.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * Strips legacy auto-generated `# Bug #<id> RCA 分析报告` metadata headers when reading
 * older on-disk `report.md` files.
 */
export function stripReportFileHeader(markdown: string): string {
    const normalized = markdown.replace(/\r\n/g, '\n').trim();
    const lines = normalized.split('\n');
    if (lines.length === 0 || !/^#\s+Bug\s+#\d+\s+RCA\s+分析报告\s*$/.test(lines[0]!.trim())) {
        return normalized;
    }

    let idx = 1;
    while (idx < lines.length) {
        const trimmed = lines[idx]!.trim();
        if (
            trimmed.length === 0 ||
            trimmed === '---' ||
            /^-\s+\*\*(?:标题|生成时间|分析状态|更新时间)：\*\*/.test(trimmed)
        ) {
            idx += 1;
            continue;
        }
        break;
    }

    return lines.slice(idx).join('\n').trim();
}
