import path from 'node:path';
import { AgentError } from '../agent';
import { logger } from '@bugrca/shared';
import { type BugId } from '../zentao';
import {
    diffReportFileSnapshot,
    resolveAllowedReportPaths,
    snapshotReportFile,
} from './buglog';
import { SessionError } from './errors/SessionError';
import {
    type ResolvedSessionConfig,
    type SessionAbortRegistry,
    normalizeSessionRunError,
    throwIfSessionAborted,
} from './sessionAbortRegistry';
import {
    type PromptSessionMode,
    type PromptSessionOptions,
    type PromptSessionResult,
    type SessionAgentSession,
} from './types/SessionTypes';

const log = logger.tag('SessionManager');

/**
 * Dependencies injected into `runPromptSession`, including resolved session config and the abort/lock registry.
 */
export interface PromptRunnerDeps {
    config: ResolvedSessionConfig;
    registry: SessionAbortRegistry;
}

/**
 * Executes a follow-up or resume-analysis prompt against an `'active'` or `'force'` bug session under the per-bug lock.
 * Spawns a fresh `AgentClient`, resumes via `loadSession` when supported or falls back to `newSession` with a fallback prompt, diffs the report file, updates SQLite state, and closes the client.
 *
 * @param deps - Runner dependencies providing resolved config and `SessionAbortRegistry`.
 * @param bugId - Validated bug identifier of the target session.
 * @param prompt - Non-empty prompt text to send to the agent.
 * @param options - Prompt execution options including mode, timeout, reply target, and abort signal.
 * @returns A `PromptSessionResult` with the updated session, prompt result, resume strategy, and any report changes.
 */
export async function runPromptSession(
    deps: PromptRunnerDeps,
    bugId: BugId,
    prompt: string,
    options: PromptSessionOptions,
): Promise<PromptSessionResult> {
    const { config, registry } = deps;
    if (typeof prompt !== 'string' || prompt.trim().length === 0) {
        throw SessionError.validation('prompt must be a non-empty string', bugId);
    }

    const { signal, unregister } = registry.registerAbortController(bugId, options.signal);

    try {
        return await registry.withBugLock(bugId, async () => {
            throwIfSessionAborted(signal, bugId);

            const session = config.store.getSession(bugId);
            if (!session) {
                throw SessionError.notFound(`Bug session ${bugId} does not exist`, bugId);
            }
            if (session.status !== 'active' && session.status !== 'force') {
                throw SessionError.state(
                    `Bug session ${bugId} is '${session.status}', expected 'active' or 'force'`,
                    bugId,
                );
            }
            if (!session.worktreePath) {
                throw SessionError.state(
                    `Bug session ${bugId} has no active worktreePath`,
                    bugId,
                );
            }

            const mode: PromptSessionMode = options.mode ?? 'follow_up';
            const timeoutMs = options.timeoutMs ?? config.promptTimeoutMs;
            if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs <= 0) {
                throw SessionError.validation(
                    'timeoutMs must be a positive finite number',
                    bugId,
                );
            }

            const worktreePath = session.worktreePath;
            const isResumingInterruptedReport =
                mode === 'resume_analysis' &&
                session.initialStopReason !== undefined &&
                session.initialStopReason !== 'end_turn';
            const worktreeBugLogDir =
                session.bugLogDir !== undefined
                    ? path.join(worktreePath, 'BugLog', String(bugId), path.basename(session.bugLogDir))
                    : undefined;
            const allowedReportPaths = resolveAllowedReportPaths(
                worktreeBugLogDir,
                session.bugLogDir,
            );
            const beforeReport = await snapshotReportFile(session.bugLogDir);

            const turnController = new AbortController();
            const turnSignal = AbortSignal.any([signal, turnController.signal]);
            const client = config.createAgentClient(worktreePath, {
                bugId,
                bugTitle: session.title,
                ...(options.replyTarget !== undefined && { replyTarget: options.replyTarget }),
                signal: turnSignal,
                ...(allowedReportPaths.length > 0 && {
                    allowedReportPaths,
                    allowExistingReportUpdate: isResumingInterruptedReport,
                }),
            });

            try {
                await client.connect();
                throwIfSessionAborted(signal, bugId);

                let acpSession: SessionAgentSession | undefined;
                let resumedVia: 'loadSession' | 'newSessionFallback' = 'newSessionFallback';

                const canLoad =
                    client.getCapabilities()?.loadSession === true &&
                    session.agentSessionId !== undefined;

                if (canLoad && session.agentSessionId !== undefined) {
                    try {
                        acpSession = await client.loadSession({
                            sessionId: session.agentSessionId,
                            cwd: worktreePath,
                            ...(config.mcpServers !== undefined && {
                                mcpServers: config.mcpServers,
                            }),
                        });
                        resumedVia = 'loadSession';
                    } catch (loadErr) {
                        log.warn(
                            `loadSession failed for bug ${bugId} (${session.agentSessionId}), falling back to newSession: ${String(loadErr)}`,
                        );
                    }
                }

                throwIfSessionAborted(signal, bugId);
                if (!acpSession) {
                    acpSession = await client.newSession({
                        cwd: worktreePath,
                        ...(config.mcpServers !== undefined && {
                            mcpServers: config.mcpServers,
                        }),
                    });
                    resumedVia = 'newSessionFallback';
                }

                const finalPrompt =
                    resumedVia === 'loadSession'
                        ? prompt
                        : config.buildFallbackPrompt({ session, userPrompt: prompt });

                const promptResult = await acpSession.prompt(finalPrompt, {
                    timeoutMs,
                    signal: turnSignal,
                });
                if (promptResult.stopReason !== 'end_turn') {
                    log.warn(
                        `Prompt turn for bug ${bugId} finished with stopReason=${promptResult.stopReason}`,
                    );
                } else {
                    log.debug(
                        `Prompt turn for bug ${bugId} finished (stopReason=end_turn, chars=${promptResult.text.length})`,
                    );
                }

                throwIfSessionAborted(signal, bugId);
                const afterReport = await snapshotReportFile(session.bugLogDir);
                const reportDiff = diffReportFileSnapshot(beforeReport, afterReport);
                const shouldSyncSummary =
                    (reportDiff.change === 'created' || reportDiff.change === 'updated') &&
                    reportDiff.content !== undefined;
                const shouldUpdateStopReason =
                    reportDiff.change === 'created' || isResumingInterruptedReport;

                const updated = config.store.updateTurnResult(bugId, {
                    agentSessionId: acpSession.sessionId,
                    ...(shouldSyncSummary && { summary: reportDiff.content }),
                    ...(shouldUpdateStopReason && { initialStopReason: promptResult.stopReason }),
                    now: config.now().toISOString(),
                });

                return {
                    session: updated,
                    promptResult,
                    resumedVia,
                    mode,
                    reportChange: reportDiff.change,
                    ...(reportDiff.content !== undefined && { reportMarkdown: reportDiff.content }),
                };
            } catch (err) {
                if (
                    err instanceof AgentError &&
                    err.kind === 'timeout' &&
                    !turnController.signal.aborted
                ) {
                    turnController.abort(err);
                }
                throw normalizeSessionRunError(
                    err,
                    signal,
                    bugId,
                    `Failed to prompt session for bug ${bugId}`,
                );
            } finally {
                if (!turnController.signal.aborted) {
                    turnController.abort();
                }
                await client.close().catch((closeErr: unknown) => {
                    log.warn(
                        `Failed closing AgentClient for bug ${bugId}: ${String(closeErr)}`,
                    );
                });
            }
        });
    } finally {
        unregister();
    }
}
