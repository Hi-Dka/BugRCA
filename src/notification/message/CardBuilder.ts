import {
    type CardButtonBehavior,
    type CardButtonElement,
    type CardButtonType,
    type CardCollapsiblePanelElement,
    type CardColorTheme,
    type CardColumnElement,
    type CardCustomElement,
    type CardElement,
    type CardHeader,
    type CardHeaderTag,
    type CardHeaderTagColor,
    type CardLink,
    type CardTextAlign,
    type CardTextSize,
    type FeishuCardV2Payload,
} from './types';

export interface CardButtonInput {
    text: string;
    type?: CardButtonType | undefined;
    url?: string | undefined;
    value?: Record<string, unknown> | undefined;
    width?: 'default' | 'fill' | 'hug' | undefined;
}

export interface CollapsiblePanelOptions {
    title: string;
    expanded?: boolean | undefined;
    markdown?: string | undefined;
    elements?: Array<CardElement | CardCustomElement> | undefined;
    backgroundColor?: string | undefined;
    borderColor?: string | undefined;
}

export class CardBuilder {
    private header: CardHeader | undefined = undefined;
    private cardLink: CardLink | undefined = undefined;
    private elements: Array<CardElement | CardCustomElement> = [];
    private currentButtonGroup: CardButtonElement[] = [];
    private updateMulti = true;
    private widthMode: 'default' | 'compact' | 'fill' = 'fill';

    setTitle(title: string, color?: CardColorTheme): this {
        this.header = {
            ...(this.header !== undefined && {
                ...(this.header.subtitle !== undefined && { subtitle: this.header.subtitle }),
                ...(this.header.text_tag_list !== undefined && {
                    text_tag_list: this.header.text_tag_list,
                }),
            }),
            title: {
                tag: 'plain_text',
                content: title,
            },
            ...(color !== undefined && { template: color }),
        };
        return this;
    }

    setSubtitle(subtitle: string): this {
        const trimmed = subtitle.trim();
        if (!trimmed) {
            return this;
        }
        this.header = {
            ...(this.header ?? { title: { tag: 'plain_text', content: '' } }),
            subtitle: {
                tag: 'plain_text',
                content: trimmed,
            },
        };
        return this;
    }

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
            ...(this.header ?? { title: { tag: 'plain_text', content: '' } }),
            text_tag_list: [...existingTags, nextTag],
        };
        return this;
    }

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

    addMarkdown(
        markdown: string,
        options?: {
            textSize?: CardTextSize | undefined;
            textAlign?: CardTextAlign | undefined;
            margin?: string | undefined;
        },
    ): this {
        this.flushButtons();
        this.elements.push({
            tag: 'markdown',
            content: markdown,
            ...(options?.textSize !== undefined && { text_size: options.textSize }),
            ...(options?.textAlign !== undefined && { text_align: options.textAlign }),
            ...(options?.margin !== undefined && { margin: options.margin }),
        });
        return this;
    }

    addPlainText(
        text: string,
        options?: {
            textSize?: CardTextSize | undefined;
            textColor?: string | undefined;
            textAlign?: CardTextAlign | undefined;
        },
    ): this {
        this.flushButtons();
        this.elements.push({
            tag: 'div',
            text: {
                tag: 'plain_text',
                content: text,
                ...(options?.textSize !== undefined && { text_size: options.textSize }),
                ...(options?.textColor !== undefined && { text_color: options.textColor }),
                ...(options?.textAlign !== undefined && { text_align: options.textAlign }),
            },
        });
        return this;
    }

    addNote(text: string, format: 'lark_md' | 'plain_text' = 'lark_md'): this {
        this.flushButtons();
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

    addField(label: string, value: string): this {
        return this.addMarkdown(`**${label}**\n${value}`);
    }

    addFields(fields: Array<{ label: string; value: string; isShort?: boolean }>): this {
        this.flushButtons();
        if (fields.length === 0) {
            return this;
        }

        let pendingRow: Array<{ label: string; value: string }> = [];
        const flushRow = (): void => {
            if (pendingRow.length === 0) {
                return;
            }
            if (pendingRow.length === 1) {
                const only = pendingRow[0]!;
                this.elements.push({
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
                this.elements.push({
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
                this.elements.push({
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
        return this;
    }

    addCollapsiblePanel(options: CollapsiblePanelOptions): this {
        this.flushButtons();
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
            background_color: options.backgroundColor ?? 'grey',
            border: {
                color: options.borderColor ?? 'grey',
                corner_radius: '6px',
            },
            header: {
                title: {
                    tag: 'plain_text',
                    content: options.title,
                },
                vertical_align: 'center',
                padding: '4px 8px 4px 8px',
                icon_position: 'right',
                icon_expanded_angle: -180,
            },
            elements: panelElements,
        };
        this.elements.push(panel);
        return this;
    }

    addDivider(): this {
        this.flushButtons();
        this.elements.push({
            tag: 'hr',
        });
        return this;
    }

    addButton(
        text: string,
        options?: {
            type?: CardButtonType | undefined;
            url?: string | undefined;
            value?: Record<string, unknown> | undefined;
            width?: 'default' | 'fill' | 'hug' | undefined;
        },
    ): this {
        this.currentButtonGroup.push(this.buildButtonElement({ text, ...options }));
        return this;
    }

    addButtonRow(buttons: readonly CardButtonInput[]): this {
        this.flushButtons();
        for (const button of buttons) {
            this.currentButtonGroup.push(this.buildButtonElement(button));
        }
        this.flushButtons();
        return this;
    }

    addRawElement(element: CardElement | CardCustomElement): this {
        this.flushButtons();
        this.elements.push(element);
        return this;
    }

    setWidthMode(mode: 'default' | 'compact' | 'fill'): this {
        this.widthMode = mode;
        return this;
    }

    setWideScreen(enable: boolean): this {
        this.widthMode = enable ? 'fill' : 'compact';
        return this;
    }

    private buildButtonElement(options: CardButtonInput): CardButtonElement {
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
            ...(options.type !== undefined && { type: options.type }),
            ...(options.width !== undefined && { width: options.width }),
            ...(behaviors.length > 0 && { behaviors }),
        };
        return button;
    }

    private flushButtons(): void {
        if (this.currentButtonGroup.length === 0) {
            return;
        }
        if (this.currentButtonGroup.length === 1) {
            this.elements.push(this.currentButtonGroup[0]!);
            this.currentButtonGroup = [];
            return;
        }

        const columns: CardColumnElement[] = this.currentButtonGroup.map((button) => ({
            tag: 'column',
            width: 'auto',
            vertical_align: 'top',
            elements: [button],
        }));
        this.elements.push({
            tag: 'column_set',
            flex_mode: 'none',
            horizontal_spacing: '8px',
            background_style: 'default',
            columns,
        });
        this.currentButtonGroup = [];
    }

    build(): FeishuCardV2Payload {
        this.flushButtons();
        const payload: FeishuCardV2Payload = {
            schema: '2.0',
            config: {
                update_multi: this.updateMulti,
                width_mode: this.widthMode,
            },
            ...(this.cardLink !== undefined && { card_link: this.cardLink }),
            ...(this.header !== undefined && { header: this.header }),
            body: {
                elements: [...this.elements],
            },
        };

        return payload;
    }

    buildJSON(): string {
        return JSON.stringify(this.build());
    }
}
