import { type ConsolidatedLogcatSummary } from '../../archive';
import {
    type BugId,
    type DingTalkQrCodeEvent,
    type ZenTaoBugAction,
    type ZenTaoBugDetailData,
    type ZenTaoBugFile,
} from '../../zentao';
import { type SessionZenTaoClient } from '../types/SessionTypes';

/**
 * Context passed to `onDingTalkQrCode` when a DingTalk Drive download during BugLog preparation requires QR scan authentication.
 */
export interface BugLogDingTalkQrContext {
    bugId: BugId;
    url: string;
    event: DingTalkQrCodeEvent;
}

/**
 * Terminal outcome reported to a DingTalk QR card resolver once authentication and download finish, fail, or are aborted.
 */
export interface DingTalkQrResolutionOutcome {
    status: 'verified' | 'failed' | 'aborted';
    filename?: string;
    errorMessage?: string;
}

/**
 * Optional callback returned by `onDingTalkQrCode` to refresh or patch the QR prompt card when verification resolves.
 */
export type BugLogDingTalkQrResolver = (
    outcome: DingTalkQrResolutionOutcome,
) => void | Promise<void>;

/**
 * Handler invoked when a DingTalk Drive download requires QR scan authentication, optionally returning a resolver to update the prompt card on completion.
 */
export type BugLogDingTalkQrHandler = (
    context: BugLogDingTalkQrContext,
) => void | BugLogDingTalkQrResolver | Promise<void | BugLogDingTalkQrResolver>;

/**
 * Options required to materialize a timestamped BugLog directory for a ZenTao bug.
 */
export interface PrepareBugLogOptions {
    worktreePath: string;
    bugId: BugId;
    detail: ZenTaoBugDetailData;
    zentao: SessionZenTaoClient;
    now?: Date | undefined;
    signal?: AbortSignal | undefined;
    downloadTimeoutMs?: number | undefined;
    extractTimeoutMs?: number | undefined;
    dingtalkStorageStatePath?: string | undefined;
    dingtalkDownloadQueue?: (<T>(task: () => Promise<T>) => Promise<T>) | undefined;
    onDingTalkQrCode?: BugLogDingTalkQrHandler | undefined;
}

/**
 * Metadata for an inline image downloaded from bug HTML content into the BugLog `media/` directory.
 */
export interface BugLogInlineImage {
    downloadUrl: string;
    localPath: string;
    fileName: string;
    alt: string;
}

/**
 * Metadata for a log archive attachment extracted under the BugLog `log/extracted/` directory, including any consolidated logcat summaries.
 */
export interface BugLogExtractedArchive {
    fileId: number;
    archivePath: string;
    extractedDir: string;
    logcatDirs: ConsolidatedLogcatSummary[];
}

/**
 * Incremental context discovered from prior BugLog runs for the same bug, including the previous directory, prior report path, and new ZenTao actions.
 */
export interface BugLogPriorContext {
    previousDir: string;
    priorMaxActionId?: number | undefined;
    priorReportPath?: string | undefined;
    newActions: readonly ZenTaoBugAction[];
}

/**
 * Result returned by `prepareBugLogDirectory` summarizing all created paths, downloaded assets, extracted archives, warnings, and optional prior context.
 */
export interface BugLogMaterializationResult {
    bugLogDir: string;
    detailJsonPath: string;
    summaryMarkdownPath: string;
    mediaDir: string;
    logDir: string;
    extractedDir: string;
    downloadedFiles: string[];
    downloadedImages: BugLogInlineImage[];
    extractedArchives: BugLogExtractedArchive[];
    warnings: string[];
    priorContext?: BugLogPriorContext | undefined;
}

/**
 * Per-attachment download, classification, and optional archive extraction outcome tracked during BugLog preparation.
 */
export interface AttachmentOutcome {
    file: ZenTaoBugFile;
    category: 'media' | 'log';
    downloadUrl: string;
    localPath?: string;
    downloadError?: string;
    extracted?: BugLogExtractedArchive;
    extractError?: string;
}

/**
 * Result of linking the canonical main workspace `BugLog` directory into a session worktree.
 */
export interface LinkBugLogResult {
    mainBugLogDir: string;
    worktreeBugLogPath: string;
    created: boolean;
}

export type ReportFileChange = 'created' | 'updated' | 'unchanged';

/**
 * Point-in-time existence and content snapshot of a BugLog `report.md` file.
 */
export interface ReportFileSnapshot {
    existed: boolean;
    content: string | undefined;
}

/**
 * Diff classification and optional trimmed content produced by comparing two `ReportFileSnapshot` values.
 */
export interface ReportFileDiff {
    change: ReportFileChange;
    content?: string;
}
