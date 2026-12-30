import {
    buildButtonElement,
    buildButtonGroupElement,
    buildCollapsiblePanelElement,
    buildFieldsElements,
    buildKpiRowElement,
    type CardButtonInput,
    type CardFieldInput,
    type CollapsiblePanelOptions,
} from './cardElements';
import {
    type CardButtonElement,
    type CardButtonType,
    type CardColorTheme,
    type CardCustomElement,
    type CardElement,
    type CardHeader,
    type CardHeaderIcon,
    type CardHeaderTag,
    type CardHeaderTagColor,
    type CardImageElement,
    type CardKpiItem,
    type CardLink,
    type CardTextAlign,
    type CardTextSize,
    type FeishuCardV2Payload,
} from './types';

export type { CardButtonInput, CardFieldInput, CollapsiblePanelOptions };

const DEFAULT_BODY_PADDING = '12px 16px 12px 16px';
const DEFAULT_BODY_VERTICAL_SPACING = '10px';

/**
 * Provides a fluent builder for constructing Feishu Card JSON 2.0 (`FeishuCardV2Payload`) payloads.
 */
export class CardBuilder {
    private header: CardHeader | undefined = undefined;
    private cardLink: CardLink | undefined = undefined;
    private elements: Array<CardElement | CardCustomElement> = [];
    private currentButtonGroup: CardButtonElement[] = [];
    private updateMulti = true;
    private widthMode: 'default' | 'compact' | 'fill' = 'fill';

    /**
     * Sets the card header title and optional color theme while preserving any existing subtitle, icon, and header tags.
     *
     * @param title - Plain-text title displayed in the card header.
     * @param color - Optional Feishu header color theme (`template`); defaults to `'wathet'` when omitted.
     * @returns This `CardBuilder` instance for method chaining.
     */
    setTitle(title: string, color?: CardColorTheme): this {
        const nextHeader: CardHeader = {
            title: {
                tag: 'plain_text',
                content: title,
            },
        };
        if (this.header?.subtitle !== undefined) nextHeader.subtitle = this.header.subtitle;
        if (this.header?.icon !== undefined) nextHeader.icon = this.header.icon;
        if (this.header?.text_tag_list !== undefined) {
            nextHeader.text_tag_list = this.header.text_tag_list;
        }
        nextHeader.template = color ?? 'wathet';
        this.header = nextHeader;
        return this;
    }

    /**
     * Sets a Feishu Card 2.0 native linear `standard_icon` on the card header.
     *
     * @param token - Feishu `standard_icon` token (for example `'bug_outlined'` or `'shield_outlined'`).
     * @param color - Optional semantic color tint for the icon.
     * @returns This `CardBuilder` instance for method chaining.
     */
    setIcon(token: string, color?: CardColorTheme): this {
        const trimmed = token.trim();
        if (!trimmed) {
            return this;
        }
        const icon: CardHeaderIcon = {
            tag: 'standard_icon',
            token: trimmed,
        };
        if (color !== undefined) icon.color = color;
        this.header = {
            ...(this.header ?? { title: { tag: 'plain_text', content: '' }, template: 'default' }),
            icon,
        };
        return this;
    }

    /**
     * Sets the card header subtitle, ignoring empty or whitespace-only values.
     *
     * @param subtitle - Plain-text subtitle displayed beneath the header title.
     * @returns This `CardBuilder` instance for method chaining.
     */
    setSubtitle(subtitle: string): this {
        const trimmed = subtitle.trim();
        if (!trimmed) {
            return this;
        }
        this.header = {
            ...(this.header ?? { title: { tag: 'plain_text', content: '' }, template: 'default' }),
            subtitle: {
                tag: 'plain_text',
                content: trimmed,
            },
        };
        return this;
    }

    /**
     * Appends a plain-text tag badge to the card header, up to Feishu's maximum of 3 header tags.
     *
     * @param text - Label text for the header tag.
     * @param color - Optional tag color theme; defaults to `'neutral'`.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addHeaderTag(text: string, color: CardHeaderTagColor = 'neutral'): this {
        const trimmed = text.trim();
        if (!trimmed) {
            return this;
        }
        const existingTags = this.header?.text_tag_list ?? [];
        if (existingTags.length >= 3) {
            return this;
        }
        const nextTag: CardHeaderTag = {
            tag: 'text_tag',
            text: {
                tag: 'plain_text',
                content: trimmed,
            },
            color,
        };
        this.header = {
            ...(this.header ?? { title: { tag: 'plain_text', content: '' }, template: 'default' }),
            text_tag_list: [...existingTags, nextTag],
        };
        return this;
    }

    /**
     * Sets or clears the card-level click-through URL across all platforms.
     *
     * @param url - Destination URL opened when the card is clicked, or an empty string to remove the link.
     * @returns This `CardBuilder` instance for method chaining.
     */
    setCardLink(url: string): this {
        const trimmed = url.trim();
        if (!trimmed) {
            this.cardLink = undefined;
            return this;
        }
        this.cardLink = {
            url: trimmed,
            pc_url: trimmed,
            android_url: trimmed,
            ios_url: trimmed,
        };
        return this;
    }

    /**
     * Flushes any pending buttons and appends a `markdown` element to the card body.
     *
     * @param markdown - Markdown content to render inside the element.
     * @param options - Optional typography and spacing overrides (`textSize`, `textAlign`, `margin`).
     * @returns This `CardBuilder` instance for method chaining.
     */
    addMarkdown(
        markdown: string,
        options?: {
            textSize?: CardTextSize | undefined;
            textAlign?: CardTextAlign | undefined;
            margin?: string | undefined;
        },
    ): this {
        this.flushButtons();
        const element: Extract<CardElement, { tag: 'markdown' }> = {
            tag: 'markdown',
            content: markdown,
        };
        if (options?.textSize !== undefined) element.text_size = options.textSize;
        if (options?.textAlign !== undefined) element.text_align = options.textAlign;
        if (options?.margin !== undefined) element.margin = options.margin;
        this.elements.push(element);
        return this;
    }

    /**
     * Flushes any pending buttons and appends a plain-text `div` element to the card body.
     *
     * @param text - Plain-text content to display.
     * @param options - Optional text styling overrides (`textSize`, `textColor`, `textAlign`).
     * @returns This `CardBuilder` instance for method chaining.
     */
    addPlainText(
        text: string,
        options?: {
            textSize?: CardTextSize | undefined;
            textColor?: string | undefined;
            textAlign?: CardTextAlign | undefined;
        },
    ): this {
        this.flushButtons();
        const textObj: Extract<CardElement, { tag: 'div' }>['text'] = {
            tag: 'plain_text',
            content: text,
        };
        if (options?.textSize !== undefined) textObj.text_size = options.textSize;
        if (options?.textColor !== undefined) textObj.text_color = options.textColor;
        if (options?.textAlign !== undefined) textObj.text_align = options.textAlign;
        this.elements.push({ tag: 'div', text: textObj });
        return this;
    }

    /**
     * Flushes any pending buttons, inserts a hairline `hr` divider when preceded by non-divider body content,
     * and appends a grey notation-sized note element.
     *
     * @param text - Note text to display.
     * @param format - Optional rendering format (`'lark_md'` or `'plain_text'`); defaults to `'lark_md'`.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addNote(text: string, format: 'lark_md' | 'plain_text' = 'lark_md'): this {
        this.flushButtons();
        const lastElement = this.elements[this.elements.length - 1];
        if (lastElement !== undefined && lastElement.tag !== 'hr') {
            this.elements.push({ tag: 'hr' });
        }

        if (format === 'plain_text') {
            this.elements.push({
                tag: 'div',
                text: {
                    tag: 'plain_text',
                    content: text,
                    text_size: 'notation',
                    text_color: 'grey',
                },
            });
            return this;
        }

        const trimmed = text.trim();
        const content = trimmed.includes('<font') ? trimmed : `<font color="grey">${trimmed}</font>`;
        this.elements.push({
            tag: 'markdown',
            content,
            text_size: 'notation',
        });
        return this;
    }

    /**
     * Appends a single labeled field formatted as a bold-label `markdown` element.
     *
     * @param label - Field heading rendered in bold.
     * @param value - Field value rendered on the following line.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addField(label: string, value: string): this {
        return this.addMarkdown(`**${label}**\n${value}`);
    }

    /**
     * Flushes any pending buttons and appends labeled fields, pairing consecutive short fields into two-column `column_set` rows.
     *
     * @param fields - List of field descriptors with `label`, `value`, and optional `isShort` flag.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addFields(fields: readonly CardFieldInput[]): this {
        this.flushButtons();
        if (fields.length === 0) {
            return this;
        }
        this.elements.push(...buildFieldsElements(fields));
        return this;
    }

    /**
     * Flushes any pending buttons and appends a multi-column KPI summary row.
     *
     * @param items - Ordered list of KPI metrics (`label`, `value`, optional `color`).
     * @returns This `CardBuilder` instance for method chaining.
     */
    addKpiRow(items: readonly CardKpiItem[]): this {
        this.flushButtons();
        if (items.length === 0) {
            return this;
        }
        this.elements.push(buildKpiRowElement(items));
        return this;
    }

    /**
     * Flushes any pending buttons and appends a lightweight bordered `collapsible_panel` element.
     *
     * @param options - Configuration for the panel title, initial `expanded` state, colors, Markdown content, and nested elements.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addCollapsiblePanel(options: CollapsiblePanelOptions): this {
        this.flushButtons();
        this.elements.push(buildCollapsiblePanelElement(options));
        return this;
    }

    /**
     * Flushes any pending buttons and appends a horizontal rule (`hr`) divider to the card body.
     *
     * @returns This `CardBuilder` instance for method chaining.
     */
    addDivider(): this {
        this.flushButtons();
        this.elements.push({ tag: 'hr' });
        return this;
    }

    /**
     * Queues a button into the current button group so adjacent buttons are laid out together on flush.
     *
     * @param text - Plain-text label displayed on the button.
     * @param options - Optional button style (`type`), `url`, callback `value`, `width`, and `size`.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addButton(
        text: string,
        options?: {
            type?: CardButtonType | undefined;
            url?: string | undefined;
            value?: Record<string, unknown> | undefined;
            width?: 'default' | 'fill' | 'hug' | undefined;
            size?: 'tiny' | 'small' | 'medium' | 'large' | undefined;
        },
    ): this {
        this.currentButtonGroup.push(buildButtonElement({ text, ...options }));
        return this;
    }

    /**
     * Flushes any pending buttons, adds the given buttons as a dedicated row, and flushes them immediately.
     *
     * @param buttons - Ordered list of button descriptors to place in the row.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addButtonRow(buttons: readonly CardButtonInput[]): this {
        this.flushButtons();
        for (const button of buttons) {
            this.currentButtonGroup.push(buildButtonElement(button));
        }
        this.flushButtons();
        return this;
    }

    /**
     * Flushes any pending buttons and appends a Feishu Card 2.0 image (`img`) element using an uploaded `imageKey`.
     *
     * @param imageKey - Feishu image key returned by `im.v1.image.create`.
     * @param altText - Optional accessible alt text.
     * @param options - Optional image scaling (`scaleType`) and click-to-preview (`preview`) settings.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addImage(
        imageKey: string,
        altText = 'image',
        options?: {
            scaleType?: CardImageElement['scale_type'];
            preview?: boolean;
        },
    ): this {
        this.flushButtons();
        const element: CardImageElement = {
            tag: 'img',
            img_key: imageKey,
            alt: {
                tag: 'plain_text',
                content: altText,
            },
            preview: options?.preview ?? true,
        };
        if (options?.scaleType !== undefined) element.scale_type = options.scaleType;
        this.elements.push(element);
        return this;
    }

    /**
     * Flushes any pending buttons and appends a pre-built Feishu card element directly to the body.
     *
     * @param element - Typed or custom Feishu card element to append.
     * @returns This `CardBuilder` instance for method chaining.
     */
    addRawElement(element: CardElement | CardCustomElement): this {
        this.flushButtons();
        this.elements.push(element);
        return this;
    }

    /**
     * Sets the Feishu Card 2.0 `width_mode` configuration.
     *
     * @param mode - Card width mode (`'default'`, `'compact'`, or `'fill'`).
     * @returns This `CardBuilder` instance for method chaining.
     */
    setWidthMode(mode: 'default' | 'compact' | 'fill'): this {
        this.widthMode = mode;
        return this;
    }

    /**
     * Toggles wide-screen layout by setting `width_mode` to `'fill'` when enabled or `'compact'` when disabled.
     *
     * @param enable - Whether to enable full-width card rendering.
     * @returns This `CardBuilder` instance for method chaining.
     */
    setWideScreen(enable: boolean): this {
        this.widthMode = enable ? 'fill' : 'compact';
        return this;
    }

    /**
     * Emits queued buttons into `elements` and resets the queue.
     */
    private flushButtons(): void {
        if (this.currentButtonGroup.length === 0) {
            return;
        }
        this.elements.push(buildButtonGroupElement(this.currentButtonGroup));
        this.currentButtonGroup = [];
    }

    /**
     * Flushes any remaining queued buttons and builds the final Feishu Card JSON 2.0 payload object.
     *
     * @returns The assembled `FeishuCardV2Payload` ready to send via Feishu APIs.
     */
    build(): FeishuCardV2Payload {
        this.flushButtons();
        const payload: FeishuCardV2Payload = {
            schema: '2.0',
            config: {
                update_multi: this.updateMulti,
                width_mode: this.widthMode,
            },
            body: {
                padding: DEFAULT_BODY_PADDING,
                vertical_spacing: DEFAULT_BODY_VERTICAL_SPACING,
                elements: [...this.elements],
            },
        };
        if (this.cardLink !== undefined) payload.card_link = this.cardLink;
        if (this.header !== undefined) payload.header = this.header;
        return payload;
    }

    /**
     * Builds the Feishu Card JSON 2.0 payload and serializes it to a JSON string.
     *
     * @returns The JSON-stringified `FeishuCardV2Payload`.
     */
    buildJSON(): string {
        return JSON.stringify(this.build());
    }
}
