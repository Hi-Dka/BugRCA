import { type ProductId } from './ProductTypes';

export interface ZenTaoConfig {
    baseUrl: string;
    /** Explicit ZenTao product IDs queried by `getAllBugs()`. */
    productIds?: readonly (ProductId | number)[] | undefined;
    /** Max concurrent product bug list requests inside `getAllBugs()` (default: 2). */
    productConcurrency?: number | undefined;
}
