const PLACEHOLDER_REGEX = /\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g;

/**
 * Renders `{{variable}}` placeholders in a single pass so substituted values
 * containing literal `{{...}}` tokens are never re-interpolated.
 */
export function renderPromptTemplate(
    template: string,
    variables: Readonly<Record<string, string>>,
): string {
    return template.replace(PLACEHOLDER_REGEX, (match, key: string) => {
        if (Object.prototype.hasOwnProperty.call(variables, key)) {
            return variables[key] ?? '';
        }
        return match;
    });
}
