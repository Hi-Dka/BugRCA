export type CardColorTheme =
    | 'blue'
    | 'wathet'
    | 'turquoise'
    | 'green'
    | 'yellow'
    | 'orange'
    | 'red'
    | 'carmine'
    | 'violet'
    | 'purple'
    | 'indigo'
    | 'grey'
    | 'default';

export type CardHeaderTagColor = CardColorTheme | 'neutral';

export type CardButtonType = 'default' | 'primary' | 'danger';

export type CardTextSize = 'heading' | 'normal' | 'notation';

export type CardTextAlign = 'left' | 'center' | 'right';

export interface CardLink {
    url: string;
    pc_url?: string;
    android_url?: string;
    ios_url?: string;
}

export interface CardHeaderTag {
    tag: 'text_tag';
    text: {
        tag: 'plain_text';
        content: string;
    };
    color?: CardHeaderTagColor;
    element_id?: string;
}

export interface CardHeader {
    title: {
        tag: 'plain_text' | 'lark_md';
        content: string;
    };
    subtitle?: {
        tag: 'plain_text' | 'lark_md';
        content: string;
    };
    template?: CardColorTheme;
    text_tag_list?: CardHeaderTag[];
}

export interface CardMarkdownElement {
    tag: 'markdown';
    content: string;
    text_size?: CardTextSize;
    text_align?: CardTextAlign;
    margin?: string;
    element_id?: string;
}

export interface CardPlainTextElement {
    tag: 'div';
    text: {
        tag: 'plain_text' | 'lark_md';
        content: string;
        text_size?: CardTextSize;
        text_color?: string;
        text_align?: CardTextAlign;
    };
}

export interface CardDividerElement {
    tag: 'hr';
}

export type CardButtonBehavior =
    | {
          type: 'callback';
          value: Record<string, unknown>;
      }
    | {
          type: 'open_url';
          default_url: string;
          pc_url?: string;
          android_url?: string;
          ios_url?: string;
      };

export interface CardButtonElement {
    tag: 'button';
    text: {
        tag: 'plain_text';
        content: string;
    };
    type?: CardButtonType;
    width?: 'default' | 'fill' | 'hug';
    size?: 'tiny' | 'small' | 'medium' | 'large';
    behaviors?: CardButtonBehavior[];
    element_id?: string;
}

export interface CardColumnElement {
    tag: 'column';
    width?: 'auto' | 'weighted';
    weight?: number;
    vertical_align?: 'top' | 'center' | 'bottom';
    vertical_spacing?: string;
    padding?: string;
    elements: Array<CardElement | CardCustomElement>;
}

export interface CardColumnSetElement {
    tag: 'column_set';
    flex_mode?: 'none' | 'stretch' | 'flow' | 'bisect' | 'trisect';
    horizontal_spacing?: string;
    background_style?: string;
    columns: CardColumnElement[];
}

export interface CardCollapsiblePanelElement {
    tag: 'collapsible_panel';
    element_id?: string;
    expanded: boolean;
    direction?: 'vertical' | 'horizontal';
    vertical_spacing?: string;
    padding?: string;
    background_color?: string;
    border?: {
        color?: string;
        corner_radius?: string;
    };
    header: {
        title: {
            tag: 'plain_text' | 'markdown';
            content: string;
        };
        background_color?: string;
        vertical_align?: 'top' | 'center' | 'bottom';
        padding?: string;
        icon_position?: 'left' | 'right' | 'follow_text';
        icon_expanded_angle?: number;
    };
    elements: Array<CardElement | CardCustomElement>;
}

export interface CardCustomElement {
    tag: string;
    [key: string]: unknown;
}

export type CardElement =
    | CardMarkdownElement
    | CardPlainTextElement
    | CardDividerElement
    | CardButtonElement
    | CardColumnSetElement
    | CardCollapsiblePanelElement;

export interface CardV2Config {
    update_multi?: boolean;
    width_mode?: 'default' | 'compact' | 'fill';
    enable_forward?: boolean;
    [key: string]: unknown;
}

export interface FeishuCardV2Payload {
    schema: '2.0';
    config?: CardV2Config;
    card_link?: CardLink;
    header?: CardHeader;
    body: {
        elements: Array<CardElement | CardCustomElement>;
    };
}

export interface LegacyFeishuCardPayload {
    config?: Record<string, unknown>;
    header?: CardHeader;
    elements: Array<CardElement | CardCustomElement>;
}

export type FeishuCardPayload = FeishuCardV2Payload | LegacyFeishuCardPayload;
