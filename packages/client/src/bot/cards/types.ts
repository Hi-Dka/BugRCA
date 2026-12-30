import {
    type CardButtonType,
    type CardColorTheme,
    type CardHeaderTagColor,
} from '@bugrca/shared';
import { type BugId } from '../../zentao';
import { type BugSessionStatus, type SessionTriggerSource } from '../../session';
import { type FeishuBugListFilter, type GroupRole } from '../types';

export const DEFAULT_MAX_CARD_MARKDOWN_LENGTH = 12_000;
export const REPORT_COLLAPSE_MIN_CHARS = 380;
export const REPORT_COLLAPSE_MIN_LINES = 8;
export const BRIEF_REPORT_MAX_CHARS = 240;
export const BRIEF_REPORT_MAX_LINES = 4;
export const MAX_BUG_HEADER_TITLE_CHARS = 38;

/**
 * Represents a labeled key-value field rendered in the metadata section of a Feishu bug card.
 */
export interface BugCardField {
    label: string;
    value: string;
    isShort?: boolean | undefined;
}

/**
 * Represents a colored tag badge displayed in the header of a Feishu bug card.
 */
export interface BugCardHeaderTag {
    text: string;
    color?: CardHeaderTagColor | undefined;
}

/**
 * Represents an expandable Markdown detail panel attached to a Feishu Card JSON 2.0 bug card.
 */
export interface BugCardCollapsiblePanel {
    title: string;
    markdown: string;
    expanded?: boolean | undefined;
}

/**
 * Represents an interactive or link button rendered at the bottom of a Feishu bug card.
 */
export interface BugCardButton {
    text: string;
    type?: CardButtonType | undefined;
    url?: string | undefined;
    value?: Record<string, unknown> | undefined;
}

/**
 * Configuration options for building a Feishu bug card, including header metadata, body Markdown, optional collapsible details, buttons, and footer note.
 */
export interface BugCardOptions {
    bugId: BugId | number;
    color?: CardColorTheme | undefined;
    markdown: string;
    bugTitle?: string | undefined;
    icon?: string | undefined;
    iconColor?: CardColorTheme | undefined;
    widthMode?: 'default' | 'compact' | 'fill' | undefined;
    bugUrl?: string | undefined;
    headerTags?: readonly BugCardHeaderTag[] | undefined;
    fields?: readonly BugCardField[] | undefined;
    collapsiblePanel?: BugCardCollapsiblePanel | undefined;
    bugLogDir?: string | undefined;
    maxMarkdownLength?: number | undefined;
    footerNote?: string | undefined;
    buttons?: readonly BugCardButton[] | undefined;
}

/**
 * Result of truncating card Markdown content to fit within a character limit.
 */
export interface TruncatedTextResult {
    text: string;
    truncated: boolean;
}

/**
 * Presentation layout for an agent report on a Feishu card, splitting content into a visible lead section and an optional collapsible detail panel.
 */
export interface CardReportPresentation {
    leadMarkdown: string;
    collapsible: boolean;
    panelTitle?: string | undefined;
    detailMarkdown?: string | undefined;
}

/**
 * Configuration options for building a role-scoped Feishu help card.
 */
export interface HelpCardOptions {
    color?: CardColorTheme | undefined;
    notice?: string | undefined;
    role?: GroupRole | undefined;
}

/**
 * Aggregated counts of bugs across ZenTao pending and local session lifecycle states.
 */
export interface BugStatusCounts {
    pendingTracker: number;
    analyzing: number;
    active: number;
    force: number;
    failed: number;
    closed: number;
    forceClosed: number;
}

/**
 * Combined view model of a single bug's ZenTao tracker metadata and local session state for rendering in list cards.
 */
export interface BugListEntryView {
    bugId: BugId;
    title: string;
    url?: string | undefined;
    inZenTaoAssigned: boolean;
    zentaoStatus?: string | undefined;
    assignedTo?: string | undefined;
    localStatus?: BugSessionStatus | undefined;
    triggerSource?: SessionTriggerSource | undefined;
    initialStopReason?: string | undefined;
    updatedAt?: string | undefined;
}

/**
 * Represents a titled section grouping bug list entries on a Feishu bug list card.
 */
export interface BugListSection {
    heading: string;
    entries: readonly BugListEntryView[];
}

/**
 * Configuration options for building a merged ZenTao and local session bug list card.
 */
export interface BugListCardOptions {
    filter?: FeishuBugListFilter | undefined;
    counts: BugStatusCounts;
    zenTaoTotalCount?: number | undefined;
    zenTaoWarning?: string | undefined;
    sections: readonly BugListSection[];
    maxMarkdownLength?: number | undefined;
}

/**
 * Configuration options for building a single-bug status card displaying live ZenTao and local session metadata.
 */
export interface SingleBugStatusCardOptions {
    bugId: BugId | number;
    color: CardColorTheme;
    bugTitle?: string | undefined;
    bugUrl?: string | undefined;
    zentaoWarning?: string | undefined;
    fields?: readonly BugCardField[] | undefined;
    detailLines: readonly string[];
    footerNote?: string | undefined;
}
