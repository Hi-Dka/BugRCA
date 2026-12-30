import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_DETAIL_SEPARATOR, type PromptTemplateSet } from '../session';
import { isRecord, parseNonEmptyString } from '@bugrca/shared';
import { ConfigError, parseOptionalField, runConfigParser } from './parsers';
import { type ResolvedAgentPrompts } from './types';

/**
 * Resolves a prompt template path against `configDir` when relative, or normalizes it when already absolute.
 *
 * @param rawPath - Raw template path string from `agent.prompts`.
 * @param configDir - Base directory of the configuration file.
 * @returns The resolved absolute file path.
 */
function resolvePathFromConfigDir(rawPath: string, configDir: string): string {
    return path.isAbsolute(rawPath) ? path.resolve(rawPath) : path.resolve(configDir, rawPath);
}

/**
 * Validates and resolves paths for the optional `agent.prompts` configuration section.
 */
export function parseAgentPromptsConfig(
    rawPrompts: unknown,
    configDir: string,
    configPath: string,
): ResolvedAgentPrompts | undefined {
    if (rawPrompts === undefined) {
        return undefined;
    }
    if (!isRecord(rawPrompts)) {
        throw new ConfigError('agent.prompts must be an object when provided', configPath);
    }

    const initialRaw = runConfigParser(
        parseNonEmptyString,
        rawPrompts['initial'],
        'agent.prompts.initial',
        configPath,
    );
    const reportTemplateRaw = runConfigParser(
        parseNonEmptyString,
        rawPrompts['reportTemplate'],
        'agent.prompts.reportTemplate',
        configPath,
    );
    const followupRaw = parseOptionalField(
        parseNonEmptyString,
        rawPrompts['followup'],
        'agent.prompts.followup',
        configPath,
    );
    const resumeAnalysisRaw = parseOptionalField(
        parseNonEmptyString,
        rawPrompts['resumeAnalysis'],
        'agent.prompts.resumeAnalysis',
        configPath,
    );
    const resumeFollowupRaw = parseOptionalField(
        parseNonEmptyString,
        rawPrompts['resumeFollowup'],
        'agent.prompts.resumeFollowup',
        configPath,
    );
    const detailSeparator =
        parseOptionalField(
            parseNonEmptyString,
            rawPrompts['detailSeparator'],
            'agent.prompts.detailSeparator',
            configPath,
        ) ?? DEFAULT_DETAIL_SEPARATOR;

    const paths: ResolvedAgentPrompts['paths'] = {
        initial: resolvePathFromConfigDir(initialRaw, configDir),
        reportTemplate: resolvePathFromConfigDir(reportTemplateRaw, configDir),
    };
    if (followupRaw !== undefined) {
        paths.followup = resolvePathFromConfigDir(followupRaw, configDir);
    }
    if (resumeAnalysisRaw !== undefined) {
        paths.resumeAnalysis = resolvePathFromConfigDir(resumeAnalysisRaw, configDir);
    }
    if (resumeFollowupRaw !== undefined) {
        paths.resumeFollowup = resolvePathFromConfigDir(resumeFollowupRaw, configDir);
    }

    return {
        paths,
        detailSeparator,
    };
}

/**
 * Asynchronously reads a UTF-8 prompt template file and verifies that it contains non-whitespace content.
 * Throws a `ConfigError` if the file cannot be read or is empty.
 *
 * @param filePath - Absolute path to the template file.
 * @param fieldName - Config field name (e.g. `agent.prompts.initial`) used in error messages.
 * @param configPath - Config file path attached to thrown `ConfigError` instances.
 * @returns The raw UTF-8 contents of the template file.
 */
async function readNonEmptyTemplateFile(
    filePath: string,
    fieldName: string,
    configPath: string,
): Promise<string> {
    let content: string;
    try {
        content = await readFile(filePath, 'utf8');
    } catch (err) {
        throw new ConfigError(
            `${fieldName} template file could not be read at '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
            configPath,
            err,
        );
    }
    if (content.trim().length === 0) {
        throw new ConfigError(
            `${fieldName} template file at '${filePath}' must not be empty`,
            configPath,
        );
    }
    return content;
}

/**
 * Synchronously reads a UTF-8 prompt template file and verifies that it contains non-whitespace content.
 * Throws a `ConfigError` if the file cannot be read or is empty.
 *
 * @param filePath - Absolute path to the template file.
 * @param fieldName - Config field name (e.g. `agent.prompts.initial`) used in error messages.
 * @param configPath - Config file path attached to thrown `ConfigError` instances.
 * @returns The raw UTF-8 contents of the template file.
 */
function readNonEmptyTemplateFileSync(
    filePath: string,
    fieldName: string,
    configPath: string,
): string {
    let content: string;
    try {
        content = readFileSync(filePath, 'utf8');
    } catch (err) {
        throw new ConfigError(
            `${fieldName} template file could not be read at '${filePath}': ${err instanceof Error ? err.message : String(err)}`,
            configPath,
            err,
        );
    }
    if (content.trim().length === 0) {
        throw new ConfigError(
            `${fieldName} template file at '${filePath}' must not be empty`,
            configPath,
        );
    }
    return content;
}

/**
 * Asynchronously reads and validates all configured `agent.prompts` Markdown template files.
 */
export async function loadAgentPromptTemplates(
    prompts: ResolvedAgentPrompts,
    configPath: string,
): Promise<PromptTemplateSet> {
    const [initial, reportTemplate, followup, resumeAnalysis, resumeFollowup] = await Promise.all([
        readNonEmptyTemplateFile(prompts.paths.initial, 'agent.prompts.initial', configPath),
        readNonEmptyTemplateFile(
            prompts.paths.reportTemplate,
            'agent.prompts.reportTemplate',
            configPath,
        ),
        prompts.paths.followup !== undefined
            ? readNonEmptyTemplateFile(
                  prompts.paths.followup,
                  'agent.prompts.followup',
                  configPath,
              )
            : Promise.resolve(undefined),
        prompts.paths.resumeAnalysis !== undefined
            ? readNonEmptyTemplateFile(
                  prompts.paths.resumeAnalysis,
                  'agent.prompts.resumeAnalysis',
                  configPath,
              )
            : Promise.resolve(undefined),
        prompts.paths.resumeFollowup !== undefined
            ? readNonEmptyTemplateFile(
                  prompts.paths.resumeFollowup,
                  'agent.prompts.resumeFollowup',
                  configPath,
              )
            : Promise.resolve(undefined),
    ]);

    const loaded: PromptTemplateSet = {
        initial,
        reportTemplate,
        detailSeparator: prompts.detailSeparator,
    };
    if (followup !== undefined) loaded.followup = followup;
    if (resumeAnalysis !== undefined) loaded.resumeAnalysis = resumeAnalysis;
    if (resumeFollowup !== undefined) loaded.resumeFollowup = resumeFollowup;
    return loaded;
}

/**
 * Synchronously reads configured `agent.prompts` files when `createBugRcaApp` receives
 * a config created directly via `validateBugRcaConfig`.
 */
export function loadAgentPromptTemplatesSync(
    prompts: ResolvedAgentPrompts,
    configPath: string,
): PromptTemplateSet {
    if (prompts.templates !== undefined) {
        return prompts.templates;
    }

    const loaded: PromptTemplateSet = {
        initial: readNonEmptyTemplateFileSync(
            prompts.paths.initial,
            'agent.prompts.initial',
            configPath,
        ),
        reportTemplate: readNonEmptyTemplateFileSync(
            prompts.paths.reportTemplate,
            'agent.prompts.reportTemplate',
            configPath,
        ),
        detailSeparator: prompts.detailSeparator,
    };
    if (prompts.paths.followup !== undefined) {
        loaded.followup = readNonEmptyTemplateFileSync(
            prompts.paths.followup,
            'agent.prompts.followup',
            configPath,
        );
    }
    if (prompts.paths.resumeAnalysis !== undefined) {
        loaded.resumeAnalysis = readNonEmptyTemplateFileSync(
            prompts.paths.resumeAnalysis,
            'agent.prompts.resumeAnalysis',
            configPath,
        );
    }
    if (prompts.paths.resumeFollowup !== undefined) {
        loaded.resumeFollowup = readNonEmptyTemplateFileSync(
            prompts.paths.resumeFollowup,
            'agent.prompts.resumeFollowup',
            configPath,
        );
    }
    return loaded;
}
