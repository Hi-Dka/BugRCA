import { type BugId } from '../../zentao';

export const DEFAULT_DETAIL_SEPARATOR = '<!-- detail -->';

export type ResumePromptMode = 'resume_analysis' | 'resume_followup';

/**
 * Loaded Markdown prompt templates and report configuration supplied by the user
 * under `agent.prompts` in `bugrca.config.ts`.
 */
export interface PromptTemplateSet {
    initial: string;
    reportTemplate: string;
    followup?: string;
    resumeAnalysis?: string;
    resumeFollowup?: string;
    detailSeparator?: string;
}

/**
 * Runtime metadata injected when rendering an interrupted-turn resume prompt.
 */
export interface ResumePromptContext {
    bugId: BugId;
    title: string;
    bugLogDir?: string | undefined;
}
