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

/**
 * Represents a multi-platform click-through URL attached to a Feishu card.
 */
export interface CardLink {
    url: string;
    pc_url?: string;
    android_url?: string;
    ios_url?: string;
}

/**
 * Represents a colored plain-text badge tag displayed in a Feishu card header.
 */
export interface CardHeaderTag {
    tag: 'text_tag';
    text: {
        tag: 'plain_text';
        content: string;
    };
    color?: CardHeaderTagColor;
    element_id?: string;
}

/**
 * Represents a Feishu Card 2.0 native linear icon displayed in the card header.
 */
export interface CardHeaderIcon {
    tag: 'standard_icon';
    token: string;
    color?: CardColorTheme;
}

/**
 * Represents a single metric cell rendered inside a multi-column KPI summary row.
 */
export interface CardKpiItem {
    label: string;
    value: string | number;
    color?: CardColorTheme;
}

/**
 * Represents the header section of a Feishu card, including title, optional subtitle, icon, theme color, and header tags.
 */
export interface CardHeader {
    title: {
        tag: 'plain_text' | 'lark_md';
        content: string;
    };
    subtitle?: {
        tag: 'plain_text' | 'lark_md';
        content: string;
    };
    icon?: CardHeaderIcon;
    template?: CardColorTheme;
    text_tag_list?: CardHeaderTag[];
}

/**
 * Represents a Feishu Card 2.0 `markdown` body element.
 */
export interface CardMarkdownElement {
    tag: 'markdown';
    content: string;
    text_size?: CardTextSize;
    text_align?: CardTextAlign;
    margin?: string;
    element_id?: string;
}

/**
 * Represents a Feishu card `div` element rendering plain or `lark_md` text.
 */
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

/**
 * Represents a horizontal rule (`hr`) divider element inside a Feishu card.
 */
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

/**
 * Represents an interactive `button` element in a Feishu Card 2.0 payload.
 */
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

/**
 * Represents a single column container inside a Feishu card `column_set`.
 */
export interface CardColumnElement {
    tag: 'column';
    width?: 'auto' | 'weighted';
    weight?: number;
    vertical_align?: 'top' | 'center' | 'bottom';
    vertical_spacing?: string;
    padding?: string;
    elements: Array<CardElement | CardCustomElement>;
}

/**
 * Represents a multi-column horizontal layout (`column_set`) element in a Feishu card.
 */
export interface CardColumnSetElement {
    tag: 'column_set';
    flex_mode?: 'none' | 'stretch' | 'flow' | 'bisect' | 'trisect';
    horizontal_spacing?: string;
    background_style?: string;
    columns: CardColumnElement[];
}

/**
 * Represents an expandable/collapsible panel (`collapsible_panel`) element in a Feishu Card 2.0 payload.
 */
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

/**
 * Represents an image (`img`) element in a Feishu Card 2.0 payload referenced by an uploaded `img_key`.
 */
export interface CardImageElement {
    tag: 'img';
    img_key: string;
    alt: {
        tag: 'plain_text';
        content: string;
    };
    preview?: boolean;
    scale_type?: 'fit_horizontal' | 'crop_center' | 'crop_top';
}

/**
 * Represents an arbitrary custom or schema-extension Feishu card element with a `tag` discriminator.
 */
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
    | CardCollapsiblePanelElement
    | CardImageElement;

/**
 * Represents the top-level `config` block of a Feishu Card JSON 2.0 payload.
 */
export interface CardV2Config {
    update_multi?: boolean;
    width_mode?: 'default' | 'compact' | 'fill';
    enable_forward?: boolean;
    [key: string]: unknown;
}

/**
 * Represents a complete Feishu Card JSON 2.0 payload with `schema: '2.0'`, header, config, and body elements.
 */
export interface FeishuCardV2Payload {
    schema: '2.0';
    config?: CardV2Config;
    card_link?: CardLink;
    header?: CardHeader;
    body: {
        padding?: string;
        vertical_spacing?: string;
        elements: Array<CardElement | CardCustomElement>;
    };
}

/**
 * Represents a legacy Feishu Card JSON 1.0 payload with top-level `elements`.
 */
export interface LegacyFeishuCardPayload {
    config?: Record<string, unknown>;
    header?: CardHeader;
    elements: Array<CardElement | CardCustomElement>;
}

export type FeishuCardPayload = FeishuCardV2Payload | LegacyFeishuCardPayload;
