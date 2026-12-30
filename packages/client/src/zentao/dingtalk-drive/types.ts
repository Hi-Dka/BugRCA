/**
 * Event payload emitted when a DingTalk Drive download requires QR code scan authentication.
 */
export interface DingTalkQrCodeEvent {
    imageBuffer: Buffer;
    mimeType: 'image/png';
    savedPath?: string;
    pageUrl: string;
    pageTitle: string;
}

/**
 * Callback invoked when a QR code authentication prompt is captured during a DingTalk Drive download.
 */
export type DingTalkQrCodeHandler = (event: DingTalkQrCodeEvent) => void | Promise<void>;

/**
 * Optional CSS/Playwright selector overrides for locating DingTalk Drive password, download, and QR elements.
 */
export interface DingTalkDriveSelectors {
    passwordInput?: readonly string[];
    passwordSubmit?: readonly string[];
    downloadButton?: readonly string[];
    qrCode?: readonly string[];
    qrModal?: readonly string[];
}

/**
 * Configuration options for downloading a file from a DingTalk Drive share link via Playwright.
 */
export interface DownloadDingTalkFileOptions {
    url: string;
    destPath?: string;
    destDir?: string;
    password?: string;
    onQrCode?: DingTalkQrCodeHandler;
    onQrVerified?: () => void | Promise<void>;
    qrCodeSavePath?: string;
    storageStatePath?: string;
    executablePath?: string;
    headless?: boolean;
    timeoutMs?: number;
    qrScanTimeoutMs?: number;
    downloadTimeoutMs?: number;
    selectors?: DingTalkDriveSelectors;
    signal?: AbortSignal;
}

/**
 * Result metadata returned after a DingTalk Drive file download completes.
 */
export interface DownloadDingTalkFileResult {
    path: string;
    suggestedFilename: string;
    bytesWritten: number;
    qrAuthTriggered: boolean;
    qrCodeSavedPath?: string;
}
