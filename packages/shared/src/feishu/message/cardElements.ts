import {
    type CardButtonBehavior,
    type CardButtonElement,
    type CardButtonType,
    type CardCollapsiblePanelElement,
    type CardColumnElement,
    type CardColumnSetElement,
    type CardCustomElement,
    type CardElement,
    type CardKpiItem,
} from './types';

/**
 * Describes the label, style, sizing, and click behaviors for a button added via `CardBuilder`.
 */
export interface CardButtonInput {
    text: string;
    type?: CardButtonType | undefined;
    url?: string | undefined;
    value?: Record<string, unknown> | undefined;
    width?: 'default' | 'fill' | 'hug' | undefined;
    size?: 'tiny' | 'small' | 'medium' | 'large' | undefined;
}

/**
 * Describes a labeled key-value field rendered by `CardBuilder.addFields`.
 */
export interface CardFieldInput {
    label: string;
    value: string;
    isShort?: boolean | undefined;
}

/**
 * Configures the header, initial expansion state, styling, and inner content of a collapsible panel in `CardBuilder`.
 */
export interface CollapsiblePanelOptions {
    title: string;
    expanded?: boolean | undefined;
    markdown?: string | undefined;
    elements?: Array<CardElement | CardCustomElement> | undefined;
    backgroundColor?: string | undefined;
    headerBackgroundColor?: string | undefined;
    borderColor?: string | undefined;
}

/**
 * Converts a `CardButtonInput` descriptor into a Feishu Card 2.0 `CardButtonElement` with `open_url` and/or `callback` behaviors.
 *
 * @param options - Button label, optional style, width, size, URL, and callback payload.
 * @returns The constructed `CardButtonElement`.
 */
export function buildButtonElement(options: CardButtonInput): CardButtonElement {
    const behaviors: CardButtonBehavior[] = [];
    if (options.url !== undefined && options.url.trim().length > 0) {
        const url = options.url.trim();
        behaviors.push({
            type: 'open_url',
            default_url: url,
            pc_url: url,
            android_url: url,
            ios_url: url,
        });
    }
    if (options.value !== undefined) {
        behaviors.push({
            type: 'callback',
            value: options.value,
        });
    }

    const button: CardButtonElement = {
        tag: 'button',
        text: {
            tag: 'plain_text',
            content: options.text,
        },
    };
    if (options.type !== undefined) button.type = options.type;
    if (options.width !== undefined) button.width = options.width;
    if (options.size !== undefined) button.size = options.size;
    if (behaviors.length > 0) button.behaviors = behaviors;
    return button;
}

/**
 * Packs one or more buttons into either a standalone button element or a horizontal `column_set`.
 *
 * @param buttons - Non-empty list of buttons to lay out.
 * @returns A single button element when `buttons.length === 1`, or a horizontal `column_set`.
 */
export function buildButtonGroupElement(buttons: readonly CardButtonElement[]): CardElement {
    if (buttons.length === 1) {
        return buttons[0]!;
    }
    const columns: CardColumnElement[] = buttons.map((button) => ({
        tag: 'column',
        width: 'auto',
        vertical_align: 'top',
        elements: [button],
    }));
    return {
        tag: 'column_set',
        flex_mode: 'none',
        horizontal_spacing: '8px',
        background_style: 'default',
        columns,
    };
}

/**
 * Formats labeled fields into full-width `markdown` blocks and two-column `column_set` rows for consecutive short fields.
 *
 * @param fields - Ordered list of field descriptors.
 * @returns Array of Feishu Card 2.0 elements representing the fields.
 */
export function buildFieldsElements(fields: readonly CardFieldInput[]): CardElement[] {
    const out: CardElement[] = [];
    let pendingRow: Array<{ label: string; value: string }> = [];

    const flushRow = (): void => {
        if (pendingRow.length === 0) {
            return;
        }
        if (pendingRow.length === 1) {
            const only = pendingRow[0]!;
            out.push({
                tag: 'markdown',
                content: `**${only.label}**\n${only.value}`,
            });
        } else {
            const columns: CardColumnElement[] = pendingRow.map((item) => ({
                tag: 'column',
                width: 'weighted',
                weight: 1,
                vertical_align: 'top',
                elements: [
                    {
                        tag: 'markdown',
                        content: `**${item.label}**\n${item.value}`,
                    },
                ],
            }));
            out.push({
                tag: 'column_set',
                flex_mode: 'none',
                horizontal_spacing: '12px',
                background_style: 'default',
                columns,
            });
        }
        pendingRow = [];
    };

    for (const field of fields) {
        if (field.isShort === false) {
            flushRow();
            out.push({
                tag: 'markdown',
                content: `**${field.label}**\n${field.value}`,
            });
            continue;
        }
        pendingRow.push({ label: field.label, value: field.value });
        if (pendingRow.length === 2) {
            flushRow();
        }
    }
    flushRow();
    return out;
}

/**
 * Builds a lightweight bordered Card 2.0 `collapsible_panel` using a subtle header tint,
 * clean body surface, and Feishu-compliant four-value pixel padding.
 *
 * @param options - Collapsible panel title, state, styling, and content options.
 * @returns The constructed `CardCollapsiblePanelElement`.
 */
export function buildCollapsiblePanelElement(
    options: CollapsiblePanelOptions,
): CardCollapsiblePanelElement {
    const panelElements: Array<CardElement | CardCustomElement> = [];
    if (options.markdown !== undefined && options.markdown.trim().length > 0) {
        panelElements.push({
            tag: 'markdown',
            content: options.markdown,
        });
    }
    if (options.elements && options.elements.length > 0) {
        panelElements.push(...options.elements);
    }

    // Feishu Card 2.0 collapsible_panel requires 1-value or explicit 4-value padding (rejects 2-value shorthand).
    const panel: CardCollapsiblePanelElement = {
        tag: 'collapsible_panel',
        expanded: options.expanded ?? false,
        direction: 'vertical',
        vertical_spacing: '8px',
        padding: '8px 12px 8px 12px',
        border: {
            color: options.borderColor ?? 'grey-200',
            corner_radius: '8px',
        },
        header: {
            title: {
                tag: 'plain_text',
                content: options.title,
            },
            background_color: options.headerBackgroundColor ?? 'grey-50',
            vertical_align: 'center',
            padding: '4px 8px 4px 8px',
            icon_position: 'right',
            icon_expanded_angle: -180,
        },
        elements: panelElements,
    };
    if (options.backgroundColor !== undefined) {
        panel.background_color = options.backgroundColor;
    }
    return panel;
}

/**
 * Builds a compact multi-column `column_set` KPI summary row with weighted columns and a subtle tinted surface.
 *
 * @param items - Ordered list of KPI metric cells (`label`, `value`, and optional semantic `color`).
 * @returns A `CardColumnSetElement` rendering all KPI metrics horizontally.
 */
export function buildKpiRowElement(items: readonly CardKpiItem[]): CardColumnSetElement {
    const columns: CardColumnElement[] = items.map((item) => {
        const valueText =
            item.color && item.color !== 'default'
                ? `<font color="${item.color}">**${String(item.value)}**</font>`
                : `**${String(item.value)}**`;
        return {
            tag: 'column',
            width: 'weighted',
            weight: 1,
            vertical_align: 'center',
            padding: '8px 4px 8px 4px',
            elements: [
                {
                    tag: 'markdown',
                    content: `${valueText}\n<font color="grey">${item.label}</font>`,
                    text_align: 'center',
                },
            ],
        };
    });

    return {
        tag: 'column_set',
        flex_mode: 'stretch',
        horizontal_spacing: '8px',
        background_style: 'grey',
        columns,
    };
}
