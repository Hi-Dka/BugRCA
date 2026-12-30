import {
    ParseError,
    isRecord,
    optional,
    parseArray,
    parseId,
    parseNumber,
    parseShape,
    parseString,
    parseEnum,
    type Parser,
} from '@bugrca/shared';
import {
    BUG_STATUS,
    toBugActionId,
    toBugFileId,
    toBugId,
    type ZenTaoBugAction,
    type ZenTaoBugActionHistory,
    type ZenTaoBugDetail,
    type ZenTaoBugDetailData,
    type ZenTaoBugFile,
    type ZenTaoBugListData,
    type ZenTaoBugListItem,
} from '../types';

const parseOptionalAssignedTo: Parser<string> = (value: unknown, path: string): string => {
    if (typeof value === 'string') {
        return value;
    }
    if (isRecord(value)) {
        const realname = typeof value['realname'] === 'string' ? value['realname'].trim() : '';
        if (realname) {
            return realname;
        }
        const account = typeof value['account'] === 'string' ? value['account'].trim() : '';
        if (account) {
            return account;
        }
        return '';
    }
    throw new ParseError(path, 'string or user object', value);
};

const parseBugListItem = parseShape<ZenTaoBugListItem>({
    id: parseId(toBugId),
    title: parseString,
    status: optional(parseString),
    assignedTo: optional(parseOptionalAssignedTo),
});

const parseBugListPayload = parseShape<ZenTaoBugListData>({
    bugs: parseArray(parseBugListItem),
});

export function parseBugListData(body: Record<string, unknown>): ZenTaoBugListItem[] {
    return parseBugListPayload(body, 'response').bugs;
}

const parseBugFile = parseShape<ZenTaoBugFile>({
    id: parseId(toBugFileId),
    title: parseString,
    name: parseString,
    extension: parseString,
    size: parseNumber,
    url: parseString,
    webPath: optional(parseString),
    realPath: optional(parseString),
    addedBy: optional(parseString),
    addedDate: optional(parseString),
});

// ZenTao PHP API serializes an empty attachment map as `[]`; normalize it to `{}`.
export const parseBugFiles: Parser<Record<string, ZenTaoBugFile>> = (
    value: unknown,
    path: string,
): Record<string, ZenTaoBugFile> => {
    if (Array.isArray(value)) {
        if (value.length === 0) {
            return {};
        }
        throw new ParseError(path, 'attachment map or empty array', value);
    }

    if (!isRecord(value)) {
        throw new ParseError(path, 'attachment map or empty array', value);
    }

    const files: Record<string, ZenTaoBugFile> = {};
    for (const [key, entry] of Object.entries(value)) {
        files[key] = parseBugFile(entry, `${path}.${key}`);
    }
    return files;
};

const parseOptionalBugFiles: Parser<Record<string, ZenTaoBugFile>> = (
    value: unknown,
    path: string,
): Record<string, ZenTaoBugFile> => {
    if (value === undefined) {
        return {};
    }
    return parseBugFiles(value, path);
};

export const parseBugActionHistory = parseShape<ZenTaoBugActionHistory>({
    field: parseString,
    old: parseString,
    oldValue: parseString,
    new: parseString,
    newValue: parseString,
    diff: optional(parseString),
});

const parseBugAction = parseShape<ZenTaoBugAction>({
    id: parseId(toBugActionId),
    actor: parseString,
    action: parseString,
    date: parseString,
    comment: parseString,
    extra: optional(parseString),
    files: parseOptionalBugFiles,
    history: parseArray(parseBugActionHistory),
});

const parseBugDetail = parseShape<ZenTaoBugDetail>({
    id: parseId(toBugId),
    title: parseString,
    status: parseEnum(BUG_STATUS),
    subStatus: optional(parseString),
    product: optional(parseNumber),
    projectName: optional(parseString),
    severity: optional(parseNumber),
    pri: optional(parseNumber),
    type: optional(parseString),
    steps: parseString,
    openedBy: optional(parseString),
    openedDate: optional(parseString),
    openedBuild: optional(parseString),
    assignedTo: optional(parseString),
    activatedCount: optional(parseNumber),
    activatedDate: optional(parseString),
    resolution: optional(parseString),
    resolvedBy: optional(parseString),
    resolvedDate: optional(parseString),
    resolvedBuild: optional(parseString),
    closedBy: optional(parseString),
    closedDate: optional(parseString),
    Bugreason: optional(parseString),
    Bugcounterplan: optional(parseString),
    Selftestresults: optional(parseString),
    files: parseBugFiles,
});

const parseBugDetailPayload = parseShape<ZenTaoBugDetailData>({
    bug: parseBugDetail,
    actions: parseArray(parseBugAction),
});

export function parseBugDetailData(body: Record<string, unknown>): ZenTaoBugDetailData {
    return parseBugDetailPayload(body, 'response');
}
