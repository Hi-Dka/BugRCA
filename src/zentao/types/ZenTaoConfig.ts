export interface ZenTaoConfig {
    baseUrl: string;
    /** Max concurrent product bug list requests inside `getAllBugs()` (default: 2). */
    productConcurrency?: number | undefined;
}
