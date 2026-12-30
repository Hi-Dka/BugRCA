export const FENCE_LINE_REGEX = /^\s*```/;

/**
 * Result of splitting a Markdown report or reply for a Feishu Card JSON 2.0 collapsible panel.
 */
export interface ReportPanelSplitResult {
    leadMarkdown: string;
    detailMarkdown?: string | undefined;
    collapsible: boolean;
    totalChars: number;
    panelTitle?: string | undefined;
}

/**
 * Thresholds and optional explicit separator controlling how reports are split into a collapsible panel.
 */
export interface CollapsiblePanelLimits {
    minCollapseChars: number;
    minCollapseLines: number;
    maxBriefChars: number;
    maxBriefLines: number;
    detailSeparator?: string | undefined;
}
