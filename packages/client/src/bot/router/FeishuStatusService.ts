import { access } from 'node:fs/promises';
import path from 'node:path';
import { type CardBuilder, type CardColorTheme } from '@bugrca/shared';
import { type BugId, type ZenTaoBugDetailData, type ZenTaoBugListItem } from '../../zentao';
import { type BugSessionRecord } from '../../session';
import {
    type BugCardField,
    type BugListEntryView,
    type BugListSection,
    type BugStatusCounts,
    buildBugListCard,
    buildSingleBugStatusCard,
    buildZenTaoBugUrl,
    formatLocalTimestamp,
} from '../cards';
import {
    type FeishuBugListFilter,
    type FeishuSessionStore,
    type FeishuZenTaoReader,
} from '../types';

/**
 * Configuration options for {@link FeishuStatusService}, wiring the card factory, session store, optional ZenTao reader, and URL/length settings.
 */
export interface FeishuStatusServiceConfig {
    createCard: () => CardBuilder;
    store: FeishuSessionStore;
    zentao?: FeishuZenTaoReader | undefined;
    zentaoBaseUrl?: string | undefined;
    formatBugUrl?: ((bugId: BugId | number) => string) | undefined;
    maxCardMarkdownLength: number;
}

/**
 * Queries and merges live ZenTao state with local `BugSessionStore` records to build
 * `/status`, `/list`, and `/<bugId> status` Feishu Card 2.0 payloads without invoking AI turns.
 */
export class FeishuStatusService {
    /**
     * Creates a `FeishuStatusService` with the given store, ZenTao reader, and card configuration.
     *
     * @param config - Service configuration including card factory, session store, optional ZenTao reader, and Markdown length limit.
     */
    constructor(private readonly config: FeishuStatusServiceConfig) {}

    /**
     * Resolves the ZenTao web URL for a bug using `formatBugUrl` if configured, falling back to `zentaoBaseUrl`.
     *
     * @param bugId - Numeric bug identifier.
     * @returns The resolved ZenTao URL, or `undefined` when neither `formatBugUrl` nor `zentaoBaseUrl` is configured.
     */
    resolveBugUrl(bugId: BugId | number): string | undefined {
        if (this.config.formatBugUrl) {
            return this.config.formatBugUrl(bugId);
        }
        return buildZenTaoBugUrl(this.config.zentaoBaseUrl, bugId);
    }

    /**
     * Fetches live ZenTao bugs and merges them with local session records to build a filtered bug status list card.
     * Falls back to local session data with a warning banner when ZenTao is unconfigured or unreachable.
     *
     * @param filter - Optional list filter (`'active'`, `'failed'`, `'closed'`, or `'all'`).
     * @returns A promise resolving to the populated list {@link CardBuilder}.
     */
    async buildListStatusCard(filter?: FeishuBugListFilter): Promise<CardBuilder> {
        const sessions = this.config.store.listSessions?.() ?? [];
        const sessionById = new Map<BugId, BugSessionRecord>();
        for (const s of sessions) {
            sessionById.set(s.bugId, s);
        }

        let zentaoBugs: ZenTaoBugListItem[] = [];
        let zenTaoTotalCount: number | undefined;
        let zenTaoWarning: string | undefined;

        if (!this.config.zentao) {
            zenTaoWarning = '未配置禅道查询接口';
        } else {
            try {
                zentaoBugs = await this.config.zentao.getAllBugs();
                zenTaoTotalCount = zentaoBugs.length;
            } catch (err) {
                zenTaoWarning = err instanceof Error ? err.message : String(err);
            }
        }

        const assignedById = new Map<BugId, ZenTaoBugListItem>();
        for (const item of zentaoBugs) {
            if (!assignedById.has(item.id)) {
                assignedById.set(item.id, item);
            }
        }

        const counts: BugStatusCounts = {
            pendingTracker: 0,
            analyzing: 0,
            active: 0,
            force: 0,
            failed: 0,
            closed: 0,
            forceClosed: 0,
        };

        for (const s of sessions) {
            switch (s.status) {
                case 'analyzing':
                    counts.analyzing += 1;
                    break;
                case 'active':
                    counts.active += 1;
                    break;
                case 'force':
                    counts.force += 1;
                    break;
                case 'failed':
                    counts.failed += 1;
                    break;
                case 'closed':
                    counts.closed += 1;
                    break;
                case 'force_closed':
                    counts.forceClosed += 1;
                    break;
            }
        }

        const assignedEntries: BugListEntryView[] = [];
        for (const item of assignedById.values()) {
            const session = sessionById.get(item.id);
            if (!session) {
                counts.pendingTracker += 1;
            }
            assignedEntries.push({
                bugId: item.id,
                title: session?.title ?? item.title,
                url: this.resolveBugUrl(item.id),
                inZenTaoAssigned: true,
                zentaoStatus: item.status ?? session?.zentaoStatus,
                assignedTo: item.assignedTo ?? session?.assignedTo,
                localStatus: session?.status,
                triggerSource: session?.triggerSource,
                initialStopReason: session?.initialStopReason,
                updatedAt: session?.updatedAt,
            });
        }

        const localOnlyActiveEntries: BugListEntryView[] = [];
        const localOnlyClosedEntries: BugListEntryView[] = [];
        for (const session of sessions) {
            if (assignedById.has(session.bugId)) {
                continue;
            }
            const entry: BugListEntryView = {
                bugId: session.bugId,
                title: session.title,
                url: this.resolveBugUrl(session.bugId),
                inZenTaoAssigned: false,
                zentaoStatus: session.zentaoStatus,
                assignedTo: session.assignedTo,
                localStatus: session.status,
                triggerSource: session.triggerSource,
                initialStopReason: session.initialStopReason,
                updatedAt: session.updatedAt,
            };
            if (session.status === 'closed' || session.status === 'force_closed') {
                localOnlyClosedEntries.push(entry);
            } else {
                localOnlyActiveEntries.push(entry);
            }
        }

        const matchesFilter = (entry: BugListEntryView): boolean => {
            if (filter === 'active') {
                return (
                    entry.localStatus === 'analyzing' ||
                    entry.localStatus === 'active' ||
                    entry.localStatus === 'force'
                );
            }
            if (filter === 'failed') {
                return entry.localStatus === 'failed';
            }
            if (filter === 'closed') {
                return entry.localStatus === 'closed' || entry.localStatus === 'force_closed';
            }
            return true;
        };

        let sections: BugListSection[];
        if (filter === 'active' || filter === 'failed' || filter === 'closed') {
            const heading =
                filter === 'active'
                    ? '活跃与分析中会话'
                    : filter === 'failed'
                      ? '分析失败会话'
                      : '已关闭历史记录';
            const allMerged = [
                ...assignedEntries,
                ...localOnlyActiveEntries,
                ...localOnlyClosedEntries,
            ].filter(matchesFilter);
            sections = [{ heading, entries: allMerged }];
        } else if (filter === 'all') {
            sections = [
                { heading: '禅道指派中', entries: assignedEntries },
                { heading: '本地未指派活跃与失败会话', entries: localOnlyActiveEntries },
                { heading: '本地已关闭历史记录', entries: localOnlyClosedEntries },
            ];
        } else {
            sections = [
                { heading: '禅道指派中', entries: assignedEntries },
                { heading: '本地未指派活跃与失败会话', entries: localOnlyActiveEntries },
            ];
        }

        return buildBugListCard(this.config.createCard, {
            ...(filter !== undefined && { filter }),
            counts,
            ...(zenTaoTotalCount !== undefined && { zenTaoTotalCount }),
            ...(zenTaoWarning !== undefined && { zenTaoWarning }),
            sections,
            maxMarkdownLength: this.config.maxCardMarkdownLength,
        });
    }

    /**
     * Fetches live ZenTao bug details and merges them with local session and report state to build a single-bug status card.
     * Falls back to local session metadata with a warning banner if ZenTao lookup fails or is unconfigured.
     *
     * @param bugId - Numeric bug identifier to query.
     * @returns A promise resolving to the built status {@link CardBuilder} and whether a local session exists (`hasSession`).
     */
    async buildSingleBugStatusCard(
        bugId: BugId,
    ): Promise<{ card: CardBuilder; hasSession: boolean }> {
        const session = this.config.store.getSession(bugId);
        let detail: ZenTaoBugDetailData | undefined;
        let zentaoWarning: string | undefined;

        if (!this.config.zentao) {
            zentaoWarning = '未配置禅道查询接口';
        } else {
            try {
                detail = await this.config.zentao.getBugDetail(bugId);
            } catch (err) {
                zentaoWarning = err instanceof Error ? err.message : String(err);
            }
        }

        const reportStatusLabel = await this.resolveLocalReportStatusLabel(session);
        const bugUrl = this.resolveBugUrl(bugId);
        const bugTitle = detail?.bug.title ?? session?.title;

        if (!session && !detail) {
            const card = buildSingleBugStatusCard(this.config.createCard, {
                bugId,
                color: 'orange',
                ...(bugUrl !== undefined && { bugUrl }),
                ...(zentaoWarning !== undefined && { zentaoWarning }),
                fields: [{ label: '本地会话', value: '未创建' }],
                detailLines: [
                    `未找到 Bug #${bugId} 的本地会话记录。`,
                    `可发送 @机器人 ${bugId} analysis 拉取禅道并开启分析，或 @机器人 ${bugId} force 强制分析。`,
                ],
            });
            return { card, hasSession: false };
        }

        const zentaoStatusText = detail?.bug.status ?? session?.zentaoStatus ?? '未知';
        const assigneeText = detail?.bug.assignedTo ?? session?.assignedTo;
        const localStatusText = session?.status ?? '未创建';

        const fields: BugCardField[] = [
            { label: '禅道状态', value: zentaoStatusText },
            { label: '本地会话', value: localStatusText },
            ...(assigneeText ? [{ label: '指派人', value: assigneeText }] : []),
            ...(session ? [{ label: '触发来源', value: session.triggerSource }] : []),
            { label: '报告状态', value: reportStatusLabel },
        ];

        const detailLines: string[] = [];
        if (!session) {
            detailLines.push(
                `当前仅在禅道中查到 Bug #${bugId}，本地尚未创建分析会话。`,
                `可发送 @机器人 ${bugId} analysis 开始分析（或 @机器人 ${bugId} force 强制分析）。`,
            );
        } else {
            if (session.branchName) {
                detailLines.push(`- 分析分支：${session.branchName}`);
            }
            if (session.worktreePath) {
                detailLines.push(`- 工作区：${session.worktreePath}`);
            }
            if (session.bugLogDir) {
                detailLines.push(`- BugLog 目录：${session.bugLogDir}`);
            }
            if (session.errorMessage) {
                detailLines.push(`- 最近错误：${session.errorMessage}`);
            }
            detailLines.push(`- 更新时间：${formatLocalTimestamp(session.updatedAt, true)}`);
            if (session.closedAt) {
                detailLines.push(`- 关闭时间：${formatLocalTimestamp(session.closedAt, true)}`);
            }
        }

        const color: CardColorTheme = zentaoWarning
            ? 'orange'
            : session?.status === 'failed'
              ? 'red'
              : session?.status === 'active' || session?.status === 'force'
                ? 'green'
                : session?.status === 'analyzing'
                  ? 'blue'
                  : 'grey';

        const footerNote =
            session?.status === 'active' || session?.status === 'force'
                ? `可发送 @机器人 ${bugId} 你的问题 追问，或 @机器人 ${bugId} close 关闭会话`
                : session
                  ? `可发送 @机器人 ${bugId} analysis 重试，或 @机器人 ${bugId} force 强制开启`
                  : `可发送 @机器人 ${bugId} analysis 开启分析，或 @机器人 status 查看全部状态`;

        const card = buildSingleBugStatusCard(this.config.createCard, {
            bugId,
            color,
            ...(bugTitle !== undefined && { bugTitle }),
            ...(bugUrl !== undefined && { bugUrl }),
            ...(zentaoWarning !== undefined && { zentaoWarning }),
            fields,
            detailLines,
            footerNote,
        });
        return { card, hasSession: Boolean(session) };
    }

    /**
     * Determines a human-readable status label for a session's local `report.md` file by checking file existence and `initialStopReason`.
     *
     * @param session - Optional local bug session record to inspect.
     * @returns A promise resolving to the report status label (`'未生成'`, `'文件缺失'`, `'已完成'`, or an interrupted label).
     */
    private async resolveLocalReportStatusLabel(
        session: BugSessionRecord | undefined,
    ): Promise<string> {
        if (!session?.bugLogDir) {
            return '未生成';
        }
        try {
            await access(path.join(session.bugLogDir, 'report.md'));
        } catch {
            return '文件缺失';
        }
        if (session.initialStopReason && session.initialStopReason !== 'end_turn') {
            return `中断（${session.initialStopReason}）`;
        }
        return '已完成';
    }
}
