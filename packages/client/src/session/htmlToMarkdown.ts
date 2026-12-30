import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';
import { type ZenTaoBugDetailData } from '../zentao';

const FILE_READ_ALT_REGEX = /^\/?(file-read-\d+\.[a-z0-9]+)$/i;
const IMG_TAG_REGEX = /<img\b([^>]*)\/?>(?:<\/img>)?/gi;
const ATTR_REGEX = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

/**
 * Describes an inline `<img>` target extracted from ZenTao HTML for local download and Markdown rewriting.
 */
export interface InlineImageTarget {
    downloadUrl: string;
    fileName: string;
    altLabel: string;
}

/**
 * Records the download outcome for an extracted inline image target, either its local file path or an error message.
 */
export interface InlineImageOutcome {
    target: InlineImageTarget;
    localPath?: string;
    error?: string;
}

/**
 * Decodes common named and numeric (decimal and hexadecimal) HTML entities into plain characters.
 *
 * @param input - HTML string containing entities to decode.
 * @returns The decoded string.
 */
function decodeHtmlEntities(input: string): string {
    return input
        .replace(/&nbsp;/gi, ' ')
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&#(\d+);/g, (_match, dec: string) => {
            const code = Number(dec);
            return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
        })
        .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
            const code = Number.parseInt(hex, 16);
            return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : '';
        });
}

/**
 * Parses HTML attribute key-value pairs from the attribute segment of an `<img>` tag.
 * Attribute names are lowercased and values are entity-decoded and trimmed.
 *
 * @param attrChunk - Raw attribute text inside an `<img>` tag.
 * @returns A map of lowercase attribute names to decoded values.
 */
function parseImgAttributes(attrChunk: string): Record<string, string> {
    const attrs: Record<string, string> = {};
    ATTR_REGEX.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = ATTR_REGEX.exec(attrChunk)) !== null) {
        const key = match[1]?.toLowerCase();
        const rawVal = match[2] ?? match[3] ?? match[4] ?? '';
        if (key) {
            attrs[key] = decodeHtmlEntities(rawVal).trim();
        }
    }
    return attrs;
}

/**
 * Sanitizes a raw image filename to a safe basename without path separators, control characters, or leading dots.
 * Falls back to `'image.png'` when the sanitized name would be empty.
 *
 * @param rawName - Candidate filename or path extracted from an image attribute or URL.
 * @returns A safe local filename.
 */
function sanitizeImageFilename(rawName: string): string {
    const cleaned = path
        .basename(rawName)
        .replace(/[\\/\0\r\n]/g, '_')
        .replace(/^\.+/, '')
        .trim();
    return cleaned.length > 0 ? cleaned : 'image.png';
}

/**
 * Resolves an `<img>` element's attributes into a downloadable `InlineImageTarget`.
 * Supports ZenTao `file-read-<id>.<ext>` alt/query formats, URL path basenames, and falls back to a SHA-1-hashed PNG name when `src` has no recognizable filename.
 *
 * @param attrs - Parsed lowercase attribute map from an `<img>` tag.
 * @returns The resolved `InlineImageTarget`, or `undefined` when neither a matching `alt` nor a `src` is present.
 */
function resolveInlineImageTarget(attrs: Record<string, string>): InlineImageTarget | undefined {
    const alt = attrs['alt'] ?? '';
    const src = attrs['src'] ?? '';

    const altMatch = FILE_READ_ALT_REGEX.exec(alt);
    if (altMatch?.[1]) {
        const fileName = sanitizeImageFilename(altMatch[1]);
        return {
            downloadUrl: `/${fileName}`,
            fileName,
            altLabel: fileName,
        };
    }

    if (src.length > 0) {
        try {
            const parsed = new URL(src, 'http://zentao.local');
            const fParam = parsed.searchParams.get('f');
            const fileIdParam = parsed.searchParams.get('fileID');
            const extParam = parsed.searchParams.get('t') ?? 'png';
            if (fParam === 'read' && fileIdParam && /^\d+$/.test(fileIdParam)) {
                const safeExt = extParam.replace(/[^a-z0-9]/gi, '').toLowerCase() || 'png';
                const fileName = `file-read-${fileIdParam}.${safeExt}`;
                return {
                    downloadUrl: `/${fileName}`,
                    fileName,
                    altLabel: alt || fileName,
                };
            }

            const baseFromPath = path.basename(parsed.pathname);
            if (baseFromPath && baseFromPath !== '/' && /\.[a-z0-9]{2,5}$/i.test(baseFromPath)) {
                const fileName = sanitizeImageFilename(baseFromPath);
                return {
                    downloadUrl: src,
                    fileName,
                    altLabel: alt || fileName,
                };
            }
        } catch {
            // Fall through to hash-based filename below.
        }

        const digest = createHash('sha1').update(src).digest('hex').slice(0, 12);
        const fileName = `inline-${digest}.png`;
        return {
            downloadUrl: src,
            fileName,
            altLabel: alt || fileName,
        };
    }

    return undefined;
}

/**
 * Extracts deduplicated inline `<img>` targets across all HTML fields in a bug detail payload.
 */
export function collectInlineImageTargets(detail: ZenTaoBugDetailData): InlineImageTarget[] {
    const htmlSources: string[] = [detail.bug.steps];
    if (detail.bug.Bugreason) htmlSources.push(detail.bug.Bugreason);
    if (detail.bug.Bugcounterplan) htmlSources.push(detail.bug.Bugcounterplan);
    if (detail.bug.Selftestresults) htmlSources.push(detail.bug.Selftestresults);
    for (const action of detail.actions) {
        if (action.comment) {
            htmlSources.push(action.comment);
        }
    }

    const byFileName = new Map<string, InlineImageTarget>();
    for (const html of htmlSources) {
        IMG_TAG_REGEX.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = IMG_TAG_REGEX.exec(html)) !== null) {
            const attrs = parseImgAttributes(match[1] ?? '');
            const resolved = resolveInlineImageTarget(attrs);
            if (!resolved) {
                continue;
            }
            const key = resolved.fileName.toLowerCase();
            if (!byFileName.has(key)) {
                byFileName.set(key, resolved);
            }
        }
    }

    return [...byFileName.values()];
}

/**
 * Strips all HTML tags, decodes HTML entities, and trims surrounding whitespace.
 *
 * @param input - Raw HTML fragment to convert to plain text.
 * @returns The stripped and decoded plain text.
 */
function stripTagsToPlain(input: string): string {
    return decodeHtmlEntities(input.replace(/<[^>]+>/g, '')).trim();
}

/**
 * Converts ZenTao HTML fragments into clean Markdown, rewriting `<img>` tags to local
 * `./media/<fileName>` references (or failure annotations when an image failed to download).
 */
export function htmlToMarkdown(
    html: string,
    imageOutcomes: ReadonlyMap<string, InlineImageOutcome>,
): string {
    if (!html || html.trim().length === 0) {
        return '';
    }

    let text = html.replace(/\r\n/g, '\n');
    const codePlaceholders: string[] = [];
    const placeholderToken = `BUGRCA_CODE_${randomUUID()}`;
    const stashCode = (value: string): string => {
        const index = codePlaceholders.push(value) - 1;
        return `${placeholderToken}_${index}_END`;
    };

    text = text.replace(IMG_TAG_REGEX, (_full, attrChunk: string) => {
        const attrs = parseImgAttributes(attrChunk);
        const resolved = resolveInlineImageTarget(attrs);
        if (!resolved) {
            return '';
        }
        const outcome = imageOutcomes.get(resolved.fileName.toLowerCase());
        if (outcome?.localPath) {
            return `![${resolved.altLabel}](./media/${resolved.fileName})`;
        }
        if (outcome?.error) {
            return `[image: ${resolved.fileName} (download failed: ${outcome.error})]`;
        }
        return `![${resolved.altLabel}](./media/${resolved.fileName})`;
    });

    text = text.replace(/<pre[^>]*>([\s\S]*?)<\/pre>/gi, (_full, inner: string) => {
        const body = stripTagsToPlain(inner.replace(/<br\s*\/?>/gi, '\n'));
        return body ? stashCode(`\n\n\`\`\`\n${body}\n\`\`\`\n\n`) : '\n';
    });

    text = text.replace(/<code[^>]*>([\s\S]*?)<\/code>/gi, (_full, inner: string) => {
        const body = stripTagsToPlain(inner);
        return body ? stashCode(`\`${body}\``) : '';
    });

    text = text.replace(
        /<a\b[^>]*href=(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))[^>]*>([\s\S]*?)<\/a>/gi,
        (_full, dHref: string | undefined, sHref: string | undefined, uHref: string | undefined, labelHtml: string) => {
            const href = decodeHtmlEntities(dHref ?? sHref ?? uHref ?? '').trim();
            const label = stripTagsToPlain(labelHtml);
            if (!href) {
                return label;
            }
            if (!label || label === href) {
                return href;
            }
            return `[${label}](${href})`;
        },
    );

    text = text.replace(/<(?:strong|b)\b[^>]*>([\s\S]*?)<\/(?:strong|b)>/gi, (_full, inner: string) => {
        const body = inner.trim();
        return body ? `**${body}**` : '';
    });

    text = text.replace(/<h[1-6]\b[^>]*>([\s\S]*?)<\/h[1-6]>/gi, (_full, inner: string) => {
        const body = stripTagsToPlain(inner);
        return body ? `\n\n**${body}**\n\n` : '\n';
    });

    text = text.replace(/<li\b[^>]*>/gi, '\n- ');
    text = text.replace(/<br\s*\/?>/gi, '\n');
    text = text.replace(/<\/(?:p|div|li|tr|blockquote|ul|ol)>/gi, '\n');
    text = text.replace(/<(?:p|div|tr|blockquote|ul|ol)\b[^>]*>/gi, '');
    text = text.replace(/<[^>]+>/g, '');

    text = decodeHtmlEntities(text);
    const placeholderRegex = new RegExp(`${placeholderToken}_(\\d+)_END`, 'g');
    text = text.replace(placeholderRegex, (_full, idx: string) => {
        return codePlaceholders[Number(idx)] ?? '';
    });
    text = text
        .split('\n')
        .map((line) => line.replace(/[ \t]+$/g, '').replace(/^[ \t]+(?=\S)/g, ''))
        .join('\n')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

    return text;
}
