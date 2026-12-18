import { logger } from '../../utils/logger';
import { HttpClient } from '../client/HttpClient';
import type { BugId, ProductId, ZenTaoBugDetailData, ZenTaoBugListItem } from '../types';
import { parseBugDetailData, parseBugListData } from '../parsers/bug';
import { parseEnvelope } from '../parsers/envelope';

const log = logger.tag('BugApi');

export class BugApi {
    constructor(private readonly httpClient: HttpClient) {
        log.info('BugApi initialized');
    }

    async getBugsByProductId(
        productId: ProductId,
        options?: { signal?: AbortSignal | undefined },
    ): Promise<ZenTaoBugListItem[]> {
        const raw = await this.httpClient.get(`/products/${productId}/bugs`, {
            params: { browseType: 'assigntome' },
            ...(options?.signal !== undefined && { signal: options.signal }),
        });
        const bugs = parseBugListData(parseEnvelope(raw));
        log.info(`Fetched ${bugs.length} bugs for product with ID ${productId}`);
        return bugs;
    }

    async getBugDetail(
        bugId: BugId,
        options?: { signal?: AbortSignal | undefined },
    ): Promise<ZenTaoBugDetailData> {
        const raw = await this.httpClient.get(`/bugs/${bugId}`, {
            ...(options?.signal !== undefined && { signal: options.signal }),
        });
        const detail = parseBugDetailData(parseEnvelope(raw));
        log.info(`Fetched bug detail for bug with ID ${bugId}`);
        return detail;
    }
}
