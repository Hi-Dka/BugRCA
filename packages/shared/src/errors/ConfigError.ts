/**
 * Error thrown when a BugRCA configuration file cannot be located, loaded, or validated.
 */
export class ConfigError extends Error {
    /**
     * Creates a `ConfigError` with a diagnostic message, optional config file path, and optional underlying cause.
     *
     * @param message - Human-readable description of the configuration failure.
     * @param configPath - Optional path of the configuration file where the error occurred.
     * @param rawError - Optional underlying error stored as `cause`.
     */
    constructor(
        message: string,
        public readonly configPath?: string,
        rawError?: unknown,
    ) {
        super(message, rawError !== undefined ? { cause: rawError } : undefined);
        this.name = 'ConfigError';
    }
}
