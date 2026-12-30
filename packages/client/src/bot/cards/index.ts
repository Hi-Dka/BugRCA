export { formatMarkdownForFeishuCardV2 } from '@bugrca/shared';
export { formatLocalTimestamp } from '@bugrca/shared';
export {
    DEFAULT_MAX_CARD_MARKDOWN_LENGTH,
    REPORT_COLLAPSE_MIN_CHARS,
    REPORT_COLLAPSE_MIN_LINES,
    type BugCardButton,
    type BugCardCollapsiblePanel,
    type BugCardField,
    type BugCardHeaderTag,
    type BugCardOptions,
    type BugListCardOptions,
    type BugListEntryView,
    type BugListSection,
    type BugStatusCounts,
    type CardReportPresentation,
    type HelpCardOptions,
    type SingleBugStatusCardOptions,
    type TruncatedTextResult,
} from './types';
export { truncateCardMarkdown } from './markdownTruncate';
export {
    buildBugCard,
    buildCardReportPresentation,
    buildZenTaoBugUrl,
    formatBugCardHeaderTitle,
} from './bugCard';
export { buildFormatErrorCard, buildHelpCard } from './helpAndErrorCards';
export {
    buildDingTalkQrCard,
    buildDingTalkQrResolvedCard,
    type DingTalkQrCardOptions,
    type DingTalkQrResolvedCardOptions,
} from './qrCard';
export { buildBugListCard, buildSingleBugStatusCard } from './statusCards';
export * from './FeishuBugCardBuilder';
