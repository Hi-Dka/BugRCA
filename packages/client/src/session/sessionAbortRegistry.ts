import path from 'node:path';
import { AgentClient } from '../agent';
import { type BugId, type ProductId, toProductId } from '../zentao';
import {
    createDingTalkDownloadQueue,
    type BugLogDingTalkQrHandler,
    wrapPermissionHandlerWithReportWriteAllow,
} from './buglog';
import { SessionError } from './errors/SessionError';
import {
    DEFAULT_DETAIL_SEPARATOR,
    buildFallbackPromptFromTemplate,
    buildInitialPromptFromTemplate,
    defaultFallbackPrompt,
    defaultInitialPrompt,
} from './prompts';
import { type BugSessionStore } from './store/BugSessionStore';
import {
    type FallbackPromptContext,
    type InitialPromptContext,
    type PermissionApprovalContext,
    type SessionAgentClient,
    type SessionConfig,
} from './types/SessionTypes';

/**
 * Validated and normalized session configuration with all default builders, factories, and formatters resolved.
 */
export interface ResolvedSessionConfig {
    repoPath: string;
    worktreeRootDir: string;
    workspaceFilePath: string;
    startPoint: string | undefined;
    agent: SessionConfig['agent'];
    zentao: SessionConfig['zentao'];
    store: BugSessionStore;
    createAgentClient: (
        cwd: string,
        approvalContext: PermissionApprovalContext,
    ) => SessionAgentClient;
    buildInitialPrompt: (ctx: InitialPromptContext) => string;
    buildFallbackPrompt: (ctx: FallbackPromptContext) => string;
    formatBranchName: (bugId: BugId) => string;
    formatWorktreeDirName: (bugId: BugId) => string;
    now: () => Date;
    promptTimeoutMs: number;
    detailSeparator: string;
    allowedProductIds: ReadonlySet<number> | undefined;
    mcpServers: SessionConfig['mcpServers'];
    dingtalkStorageStatePath: string | undefined;
    dingtalkDownloadQueue: <T>(task: () => Promise<T>) => Promise<T>;
    onDingTalkQrCode: BugLogDingTalkQrHandler | undefined;
}

/**
 * Validates that a configuration field is a non-empty absolute path and returns its resolved form.
 * Throws a validation `SessionError` if `value` is not a non-empty string or is not an absolute path.
 *
 * @param value - Unknown path value to validate.
 * @param fieldName - Configuration field name included in validation errors.
 * @returns The normalized absolute path via `path.resolve`.
 */
function validateAbsolutePath(value: unknown, fieldName: string): string {
    if (typeof value !== 'string' || value.trim().length === 0) {
        throw SessionError.validation(`${fieldName} must be a non-empty string`);
    }
    if (!path.isAbsolute(value)) {
        throw SessionError.validation(`${fieldName} must be an absolute path: ${value}`);
    }
    return path.resolve(value);
}

/**
 * Validates that a timeout configuration value is a positive finite number in milliseconds.
 * Throws a validation `SessionError` otherwise.
 *
 * @param value - Unknown millisecond value to validate.
 * @param fieldName - Configuration field name included in validation errors.
 * @returns The validated positive finite number.
 */
function validatePositiveFiniteMs(value: unknown, fieldName: string): number {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
        throw SessionError.validation(
            `${fieldName} must be explicitly configured as a positive finite number`,
        );
    }
    return value;
}

/**
 * Validates and converts an optional list of allowed ZenTao product IDs into a deduplicated set.
 * Throws a validation `SessionError` if provided as an empty array or containing invalid product IDs.
 *
 * @param raw - Optional array of product IDs to allow.
 * @returns A `ReadonlySet` of validated numeric product IDs, or `undefined` when unfiltered.
 */
function resolveAllowedProductIds(
    raw: readonly (ProductId | number)[] | undefined,
): ReadonlySet<number> | undefined {
    if (raw === undefined) {
        return undefined;
    }
    if (!Array.isArray(raw) || raw.length === 0) {
        throw SessionError.validation(
            'allowedProductIds must be a non-empty array of positive integers when provided',
        );
    }
    const allowed = new Set<number>();
    for (let i = 0; i < raw.length; i += 1) {
        try {
            allowed.add(toProductId(raw[i]!, `allowedProductIds[${i}]`));
        } catch {
            throw SessionError.validation(
                `allowedProductIds[${i}] must be a positive integer`,
            );
        }
    }
    return allowed;
}

/**
 * Validates a `SessionConfig` and fills in default factories, prompt builders, branch/worktree formatters, clock, and separators.
 * Wraps the agent permission handler to auto-allow report writes when `approvalContext.allowedReportPaths` is provided.
 *
 * @param config - User-supplied `SessionConfig` to validate and normalize.
 * @returns A `ResolvedSessionConfig` ready for use by `SessionManager` runners.
 */
export function resolveSessionConfig(config: SessionConfig): ResolvedSessionConfig {
    const repoPath = validateAbsolutePath(config.repoPath, 'repoPath');
    const worktreeRootDir = validateAbsolutePath(config.worktreeRootDir, 'worktreeRootDir');
    const workspaceFilePath = validateAbsolutePath(config.workspaceFilePath, 'workspaceFilePath');
    const promptTimeoutMs = validatePositiveFiniteMs(config.promptTimeoutMs, 'promptTimeoutMs');
    const allowedProductIds = resolveAllowedProductIds(config.allowedProductIds);

    return {
        repoPath,
        worktreeRootDir,
        workspaceFilePath,
        startPoint: config.startPoint,
        agent: config.agent,
        zentao: config.zentao,
        store: config.store,
        createAgentClient: (
            cwd: string,
            approvalContext: PermissionApprovalContext,
        ): SessionAgentClient => {
            const customPermissionHandler = config.createPermissionRequestHandler?.(approvalContext);
            const basePermissionHandler = customPermissionHandler ?? config.agent.onPermissionRequest;
            const effectivePermissionHandler =
                approvalContext.allowedReportPaths && approvalContext.allowedReportPaths.length > 0
                    ? wrapPermissionHandlerWithReportWriteAllow(basePermissionHandler, {
                          reportPaths: approvalContext.allowedReportPaths,
                          cwd,
                          allowExistingUpdate: approvalContext.allowExistingReportUpdate,
                      })
                    : basePermissionHandler;
            const effectiveAgentConfig =
                effectivePermissionHandler !== undefined
                    ? { ...config.agent, onPermissionRequest: effectivePermissionHandler }
                    : config.agent;

            if (config.agentClientFactory) {
                return config.agentClientFactory(cwd, effectiveAgentConfig);
            }
            return new AgentClient({ ...effectiveAgentConfig, cwd });
        },
        buildInitialPrompt:
            config.buildInitialPrompt ??
            (config.promptTemplates !== undefined
                ? (ctx) => buildInitialPromptFromTemplate(config.promptTemplates!, ctx)
                : defaultInitialPrompt),
        buildFallbackPrompt:
            config.buildFallbackPrompt ??
            (config.promptTemplates?.followup !== undefined
                ? (ctx) => buildFallbackPromptFromTemplate(config.promptTemplates!, ctx)
                : defaultFallbackPrompt),
        formatBranchName: config.formatBranchName ?? ((bugId) => `rca/bug-${bugId}`),
        formatWorktreeDirName: config.formatWorktreeDirName ?? ((bugId) => `bug-${bugId}`),
        now: config.now ?? (() => new Date()),
        promptTimeoutMs,
        detailSeparator: config.promptTemplates?.detailSeparator ?? DEFAULT_DETAIL_SEPARATOR,
        allowedProductIds,
        mcpServers: config.mcpServers,
        dingtalkStorageStatePath: config.dingtalkStorageStatePath,
        dingtalkDownloadQueue: createDingTalkDownloadQueue(),
        onDingTalkQrCode: config.onDingTalkQrCode,
    };
}

/**
 * Throws an aborted `SessionError` if the given `AbortSignal` has already been triggered.
 *
 * @param signal - Abort signal to check.
 * @param bugId - Bug identifier associated with the operation.
 */
export function throwIfSessionAborted(signal: AbortSignal, bugId: BugId): void {
    if (signal.aborted) {
        throw SessionError.aborted(`Session operation aborted for bug ${bugId}`, bugId);
    }
}

/**
 * Normalizes an error thrown during a session run into a `SessionError`, preserving abort status when `signal` is aborted.
 *
 * @param err - Caught error value.
 * @param signal - Abort signal associated with the session operation.
 * @param bugId - Bug identifier associated with the operation.
 * @param prefix - Context prefix applied when wrapping non-aborted errors.
 * @returns A `SessionError` representing either an abort or the wrapped failure.
 */
export function normalizeSessionRunError(
    err: unknown,
    signal: AbortSignal,
    bugId: BugId,
    prefix: string,
): SessionError {
    if (err instanceof SessionError && err.kind === 'aborted') {
        return err;
    }
    if (signal.aborted) {
        return SessionError.aborted(`Session operation aborted for bug ${bugId}`, bugId, err);
    }
    return SessionError.fromError(err, { bugId, prefix });
}

/**
 * Coordinates per-bug and repo-level async locks alongside in-flight `AbortController`
 * tracking so `forceCloseSession` can interrupt active open/prompt turns safely.
 */
export class SessionAbortRegistry {
    private readonly locks = new Map<string, Promise<void>>();
    private readonly inFlightControllers = new Map<number, Set<AbortController>>();

    /**
     * Registers a new in-flight `AbortController` for `bugId`, optionally combined with an external `AbortSignal`.
     *
     * @param bugId - Bug identifier whose in-flight operation is being tracked.
     * @param externalSignal - Optional caller-provided `AbortSignal` merged with the internal controller's signal.
     * @returns An object containing the composite `signal` and an `unregister` cleanup callback.
     */
    registerAbortController(
        bugId: number,
        externalSignal?: AbortSignal | undefined,
    ): { signal: AbortSignal; unregister: () => void } {
        const controller = new AbortController();
        let set = this.inFlightControllers.get(bugId);
        if (!set) {
            set = new Set<AbortController>();
            this.inFlightControllers.set(bugId, set);
        }
        set.add(controller);

        const signal =
            externalSignal !== undefined
                ? AbortSignal.any([controller.signal, externalSignal])
                : controller.signal;

        return {
            signal,
            unregister: () => {
                const registered = this.inFlightControllers.get(bugId);
                if (!registered) {
                    return;
                }
                registered.delete(controller);
                if (registered.size === 0) {
                    this.inFlightControllers.delete(bugId);
                }
            },
        };
    }

    /**
     * Aborts all currently registered in-flight operations for `bugId` with an aborted `SessionError`.
     *
     * @param bugId - Bug identifier whose in-flight controllers should be aborted.
     * @returns The number of registered controllers targeted for abort.
     */
    abortInFlight(bugId: number): number {
        const controllers = this.inFlightControllers.get(bugId);
        if (!controllers || controllers.size === 0) {
            return 0;
        }
        const snapshot = [...controllers];
        for (const controller of snapshot) {
            if (!controller.signal.aborted) {
                controller.abort(
                    SessionError.aborted(`Session operation aborted for bug ${bugId}`, bugId),
                );
            }
        }
        return snapshot.length;
    }

    /**
     * Executes an async task while holding the per-bug serialization lock for `bugId`.
     *
     * @param bugId - Bug identifier used to key the lock.
     * @param task - Async callback to run exclusively for `bugId`.
     * @returns The value resolved by `task`.
     */
    withBugLock<T>(bugId: number, task: () => Promise<T>): Promise<T> {
        return this.withLock(`bug:${bugId}`, task);
    }

    /**
     * Executes an async task while holding the repository-wide serialization lock for Git worktree and branch mutations.
     *
     * @param task - Async callback to run exclusively against the shared repository.
     * @returns The value resolved by `task`.
     */
    withRepoLock<T>(task: () => Promise<T>): Promise<T> {
        return this.withLock('repo', task);
    }

    /**
     * Serializes execution of `task` behind any pending work queued under `key` and cleans up the lock entry when drained.
     *
     * @param key - Lock bucket identifier.
     * @param task - Async callback to execute once prior tasks under `key` settle.
     * @returns The value resolved by `task`.
     */
    private async withLock<T>(key: string, task: () => Promise<T>): Promise<T> {
        const previous = this.locks.get(key) ?? Promise.resolve();
        let release!: () => void;
        const current = new Promise<void>((resolve) => {
            release = resolve;
        });
        const tail = previous.then(
            () => current,
            () => current,
        );
        this.locks.set(key, tail);

        await previous.catch(() => undefined);
        try {
            return await task();
        } finally {
            release();
            if (this.locks.get(key) === tail) {
                this.locks.delete(key);
            }
        }
    }
}
