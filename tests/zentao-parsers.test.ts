import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ParseError } from '@bugrca/shared';
import {
    toBugActionHistoryId,
    toBugActionId,
    toBugFileId,
    toBugId,
    toProductId,
} from '../packages/client/src/zentao/types';
import { ZenTaoError } from '../packages/client/src/zentao/errors/ZenTaoError';
import { parseEnvelope } from '../packages/client/src/zentao/parsers/envelope';
import {
    parseBugActionHistory,
    parseBugDetailData,
    parseBugFiles,
    parseBugListData,
} from '../packages/client/src/zentao/parsers/bug';
import { parseProductListData } from '../packages/client/src/zentao/parsers/product';
import { parseLoginData } from '../packages/client/src/zentao/parsers/auth';
import { HttpClient } from '../packages/client/src/zentao/client/HttpClient';
import { ZenTaoClient } from '../packages/client/src/zentao/client/ZenTaoClient';
import { BugApi } from '../packages/client/src/zentao/modules/BugApi';

test('branded ID constructors accept positive integers and reject invalid values', () => {
    const constructors = [
        toBugId,
        toBugActionId,
        toBugFileId,
        toBugActionHistoryId,
        toProductId,
    ];

    for (const construct of constructors) {
        assert.equal(construct(1), 1);
        assert.equal(construct(99), 99);

        for (const invalid of [0, -1, Number.NaN, 1.5]) {
            assert.throws(
                () => construct(invalid),
                (err: unknown) => err instanceof ParseError && Object.is(err.received, invalid),
            );
        }
    }
});

test('parseEnvelope returns body on success and throws ZenTaoError with raw payload otherwise', () => {
    const okPayload = { status: 'success', bugs: [] };
    assert.deepEqual(parseEnvelope(okPayload), okPayload);

    const failPayload = { status: 'fail', message: 'unauthorized' };
    assert.throws(
        () => parseEnvelope(failPayload),
        (err: unknown) =>
            err instanceof ZenTaoError &&
            err.response === failPayload &&
            err.message.includes('fail'),
    );

    assert.throws(
        () => parseEnvelope('not-an-object'),
        (err: unknown) => err instanceof ParseError && err.path === 'response',
    );
});

test('parseBugListData parses list items and rejects invalid ids or titles', () => {
    const items = parseBugListData({
        status: 'success',
        bugs: [
            { id: 12, title: 'Null pointer on login', extraField: 'ignored' },
            { id: 13, title: 'Timeout on save' },
        ],
    });
    assert.deepEqual(items, [
        { id: 12, title: 'Null pointer on login' },
        { id: 13, title: 'Timeout on save' },
    ]);

    const extendedItems = parseBugListData({
        status: 'success',
        bugs: [
            { id: 14, title: 'Radio mute', status: 'active', assignedTo: 'alice' },
            {
                id: 15,
                title: 'Audio noise',
                status: 'resolved',
                assignedTo: { id: 7, account: 'bob', realname: 'Bob Zhang' },
            },
            { id: 16, title: 'Crash', status: null, assignedTo: null },
        ],
    });
    assert.deepEqual(extendedItems, [
        { id: 14, title: 'Radio mute', status: 'active', assignedTo: 'alice' },
        { id: 15, title: 'Audio noise', status: 'resolved', assignedTo: 'Bob Zhang' },
        { id: 16, title: 'Crash' },
    ]);

    assert.throws(
        () => parseBugListData({ bugs: [{ id: 0, title: 'bad id' }] }),
        (err: unknown) => err instanceof ParseError && err.path === 'response.bugs[0].id',
    );
});

test('parseBugActionHistory treats diff as optional', () => {
    const withoutDiff = parseBugActionHistory(
        {
            field: 'status',
            old: 'active',
            oldValue: 'Active',
            new: 'resolved',
            newValue: 'Resolved',
        },
        'history[0]',
    );
    assert.equal('diff' in withoutDiff, false);

    const nulledDiff = parseBugActionHistory(
        {
            field: 'status',
            old: 'active',
            oldValue: 'Active',
            new: 'resolved',
            newValue: 'Resolved',
            diff: null,
        },
        'history[1]',
    );
    assert.equal('diff' in nulledDiff, false);

    const withDiff = parseBugActionHistory(
        {
            field: 'steps',
            old: 'a',
            oldValue: 'a',
            new: 'b',
            newValue: 'b',
            diff: '- a\n+ b',
        },
        'history[2]',
    );
    assert.equal(withDiff.diff, '- a\n+ b');
});

test('parseBugFiles handles attachment maps, empty PHP arrays, and invalid shapes', () => {
    assert.deepEqual(parseBugFiles([], 'response.bug.files'), {});

    const files = parseBugFiles(
        {
            '10': {
                id: 10,
                title: 'crash.log',
                name: 'crash.log',
                extension: 'log',
                size: 2048,
                url: '/files/10',
                webPath: null,
                realPath: '/data/10.log',
            },
        },
        'response.bug.files',
    );
    assert.deepEqual(files, {
        '10': {
            id: 10,
            title: 'crash.log',
            name: 'crash.log',
            extension: 'log',
            size: 2048,
            url: '/files/10',
            realPath: '/data/10.log',
        },
    });
    assert.equal('webPath' in files['10']!, false);

    assert.throws(
        () => parseBugFiles(['unexpected'], 'response.bug.files'),
        (err: unknown) => err instanceof ParseError && err.path === 'response.bug.files',
    );
    assert.throws(
        () => parseBugFiles('bad', 'response.bug.files'),
        (err: unknown) => err instanceof ParseError && err.path === 'response.bug.files',
    );
});

test('parseBugDetailData parses full bug detail and nested actions', () => {
    const detail = parseBugDetailData({
        bug: {
            id: 101,
            title: 'Crash on startup',
            status: 'active',
            steps: '<p>step 1</p>',
            openedBy: 'alice',
            assignedTo: null,
            files: [],
        },
        actions: [
            {
                id: 501,
                actor: 'alice',
                action: 'opened',
                date: '2026-11-18 10:00:00',
                comment: '',
                history: [],
            },
        ],
    });

    assert.equal(detail.bug.id, 101);
    assert.deepEqual(detail.bug.files, {});
    assert.equal('assignedTo' in detail.bug, false);
    assert.equal('severity' in detail.bug, false);
    assert.equal(detail.actions.length, 1);
    assert.equal(detail.actions[0]?.id, 501);
    assert.equal('extra' in detail.actions[0]!, false);
});

test('parseBugDetailData parses extended summary fields, RCA fields, and action.extra', () => {
    const detail = parseBugDetailData({
        status: 'success',
        bug: {
            id: 453560,
            title: 'Radio fails to search stations',
            status: 'closed',
            subStatus: 'Target is closed.',
            product: 390,
            projectName: 'JP360 ICA EX',
            severity: 3,
            pri: 2,
            type: 'codeerror',
            steps: '<p>Replay</p>',
            openedBy: 'xianghongzhao',
            openedDate: '2026-11-13 14:44:49',
            openedBuild: 'trunk',
            assignedTo: 'closed',
            activatedCount: 1,
            activatedDate: '2026-11-13 15:10:09',
            resolution: 'fixed',
            resolvedBy: 'yangxinxin',
            resolvedDate: '2026-11-13 18:02:00',
            resolvedBuild: 'trunk',
            closedBy: 'fb-xiamaojun',
            closedDate: '2026-11-16 13:19:17',
            Bugreason: '<p>Part number mismatch</p>',
            Bugcounterplan: '<p>Updated part number</p>',
            Selftestresults: '<p>None</p>',
            files: [],
        },
        actions: [
            {
                id: 6408360,
                actor: 'xmdj-zhangxinlei',
                action: 'resolved',
                date: '2026-11-13 14:54:34',
                comment: '<p>Need logs</p>',
                extra: 'leakinfo',
                files: [],
                history: [],
            },
            {
                id: 6408361,
                actor: 'yangxinxin',
                action: 'commented',
                date: '2026-11-13 15:00:00',
                comment: '',
                extra: null,
                history: [],
            },
        ],
    });

    assert.equal(detail.bug.product, 390);
    assert.equal(detail.bug.projectName, 'JP360 ICA EX');
    assert.equal(detail.bug.severity, 3);
    assert.equal(detail.bug.pri, 2);
    assert.equal(detail.bug.type, 'codeerror');
    assert.equal(detail.bug.subStatus, 'Target is closed.');
    assert.equal(detail.bug.openedBuild, 'trunk');
    assert.equal(detail.bug.activatedCount, 1);
    assert.equal(detail.bug.activatedDate, '2026-11-13 15:10:09');
    assert.equal(detail.bug.resolution, 'fixed');
    assert.equal(detail.bug.resolvedBy, 'yangxinxin');
    assert.equal(detail.bug.resolvedDate, '2026-11-13 18:02:00');
    assert.equal(detail.bug.resolvedBuild, 'trunk');
    assert.equal(detail.bug.closedBy, 'fb-xiamaojun');
    assert.equal(detail.bug.closedDate, '2026-11-16 13:19:17');
    assert.equal(detail.bug.Bugreason, '<p>Part number mismatch</p>');
    assert.equal(detail.bug.Bugcounterplan, '<p>Updated part number</p>');
    assert.equal(detail.bug.Selftestresults, '<p>None</p>');
    assert.equal(detail.actions[0]?.extra, 'leakinfo');
    assert.equal('extra' in detail.actions[1]!, false);
});

test('parseProductListData and parseLoginData validate product and login payloads', () => {
    const products = parseProductListData({
        products: [{ id: 7, name: 'BugRCA' }],
    });
    assert.deepEqual(products, [{ id: 7, name: 'BugRCA' }]);

    assert.throws(
        () => parseProductListData({ products: [{ id: -5, name: 'Bad' }] }),
        (err: unknown) => err instanceof ParseError && err.path === 'response.products[0].id',
    );

    assert.equal(parseLoginData({ token: 'abc-token' }), 'abc-token');
    assert.throws(
        () => parseLoginData({}),
        (err: unknown) => err instanceof ParseError && err.path === 'response.token',
    );
});

test('BugApi.getBugDetail issues a single GET request and returns validated detail', async () => {
    const client = new HttpClient({ baseUrl: 'https://zentao.example.com' });
    let getCalls = 0;
    client.get = async (path: string) => {
        getCalls += 1;
        assert.equal(path, '/bugs/101');
        return {
            status: 'success',
            bug: {
                id: 101,
                title: 'Crash on startup',
                status: 'active',
                steps: '<p>step 1</p>',
                files: [],
            },
            actions: [],
        };
    };

    const bugApi = new BugApi(client);
    const detail = await bugApi.getBugDetail(toBugId(101));
    assert.equal(getCalls, 1);
    assert.equal(detail.bug.id, 101);
    assert.deepEqual(detail.bug.files, {});
});

test('ZenTaoClient.getAllBugs queries only explicit deduplicated productIds, skips getProducts, retries transient failures, and respects AbortSignal', async () => {
    const originalFetch = globalThis.fetch;
    try {
        let inFlight = 0;
        let maxInFlight = 0;
        let getProductsCalls = 0;
        const product402Attempts = { count: 0 };
        const productIds = [400, 401, 402, 403, 404, 405];

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.includes('/products?')) {
                getProductsCalls += 1;
                throw new Error('getAllBugs must not call /products');
            }

            const match = /\/products\/(\d+)\/bugs/.exec(url);
            if (!match) {
                throw new Error(`Unexpected URL: ${url}`);
            }
            const productId = Number(match[1]);
            inFlight += 1;
            if (inFlight > maxInFlight) {
                maxInFlight = inFlight;
            }
            try {
                await new Promise((resolve) => setTimeout(resolve, 15));
                if (init?.signal?.aborted) {
                    const abortErr = new Error('The operation was aborted');
                    abortErr.name = 'AbortError';
                    throw abortErr;
                }
                if (productId === 402) {
                    product402Attempts.count += 1;
                    if (product402Attempts.count === 1) {
                        const netErr = new TypeError('fetch failed') as TypeError & {
                            cause?: Error & { code?: string };
                        };
                        const cause = new Error('read ECONNRESET') as Error & { code?: string };
                        cause.code = 'ECONNRESET';
                        netErr.cause = cause;
                        throw netErr;
                    }
                }
                return new Response(
                    JSON.stringify({
                        status: 'success',
                        bugs: [
                            {
                                id: productId * 10,
                                title: `Bug on ${productId}`,
                                status: 'active',
                            },
                        ],
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            } finally {
                inFlight -= 1;
            }
        }) as typeof fetch;

        // Missing or empty productIds is rejected
        const unscopedClient = new ZenTaoClient({ baseUrl: 'https://zentao.example.com' });
        await assert.rejects(
            () => unscopedClient.getAllBugs(),
            (err: unknown) => err instanceof ZenTaoError && /productIds/i.test(err.message),
        );
        assert.throws(
            () => new ZenTaoClient({ baseUrl: 'https://zentao.example.com', productIds: [] }),
            ZenTaoError,
        );

        const client = new ZenTaoClient({
            baseUrl: 'https://zentao.example.com',
            productIds: [...productIds, 400, 402],
        });
        const bugs = await client.getAllBugs({ retryDelayMs: 5 });

        assert.equal(getProductsCalls, 0);
        assert.equal(maxInFlight, 2);
        assert.equal(product402Attempts.count, 2);
        assert.equal(bugs.length, productIds.length);
        assert.deepEqual(
            bugs.map((b) => Number(b.id)),
            productIds.map((id) => id * 10),
        );

        // HttpClient surfaces fetch error cause instead of swallowing it into "fetch failed"
        const rawHttp = new HttpClient({ baseUrl: 'https://zentao.example.com' });
        globalThis.fetch = (async () => {
            const netErr = new TypeError('fetch failed') as TypeError & {
                cause?: Error & { code?: string };
            };
            const cause = new Error('read ECONNRESET') as Error & { code?: string };
            cause.code = 'ECONNRESET';
            netErr.cause = cause;
            throw netErr;
        }) as typeof fetch;
        await assert.rejects(
            () => rawHttp.get('/products/435/bugs'),
            (err: unknown) =>
                err instanceof ZenTaoError &&
                err.message.includes('fetch failed') &&
                err.message.includes('ECONNRESET'),
        );

        // AbortSignal cancels getAllBugs without retrying
        const abortController = new AbortController();
        abortController.abort();
        await assert.rejects(
            () => client.getAllBugs({ signal: abortController.signal }),
            (err: unknown) => err instanceof ZenTaoError && /aborted/i.test(err.message),
        );
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test('BugApi.getBugDetail and ZenTaoClient.getBugDetail forward AbortSignal cleanly', async () => {
    const client = new HttpClient({ baseUrl: 'https://zentao.example.com' });
    let seenSignal: AbortSignal | undefined;
    client.get = async (_path, options) => {
        seenSignal = options?.signal;
        if (options?.signal?.aborted) {
            throw new ZenTaoError('Request aborted');
        }
        return {
            status: 'success',
            bug: {
                id: 202,
                title: 'Signal test',
                status: 'active',
                steps: 'repro',
                files: [],
            },
            actions: [],
        };
    };

    const bugApi = new BugApi(client);
    const activeController = new AbortController();
    const detail = await bugApi.getBugDetail(toBugId(202), { signal: activeController.signal });
    assert.equal(detail.bug.id, 202);
    assert.equal(seenSignal, activeController.signal);

    const abortedController = new AbortController();
    abortedController.abort();
    await assert.rejects(
        () => bugApi.getBugDetail(toBugId(202), { signal: abortedController.signal }),
        (err: unknown) => err instanceof ZenTaoError && /aborted/i.test(err.message),
    );
});

test('ZenTaoClient auto-relogins single-flight on expired session and replays across API and downloadFile calls', async () => {
    const originalFetch = globalThis.fetch;
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-zt-relogin-'));
    try {
        let loginCount = 0;
        let bugDetailMode: '401' | 'html' | 'json-fail' = '401';
        let activeToken = '';
        let expiredNext = false;

        globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            const headers = new Headers(init?.headers);
            const sentToken = headers.get('Token');

            if (url.endsWith('/users/login')) {
                loginCount += 1;
                activeToken = `tok_${loginCount}`;
                expiredNext = false;
                return new Response(
                    JSON.stringify({ status: 'success', token: activeToken }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            }

            if (url.includes('/bugs/')) {
                if (expiredNext || sentToken !== activeToken) {
                    if (bugDetailMode === '401') {
                        return new Response(JSON.stringify({ error: 'Unauthorized' }), {
                            status: 401,
                            headers: { 'Content-Type': 'application/json' },
                        });
                    }
                    if (bugDetailMode === 'html') {
                        return new Response('<html><form action="/user-login"></form></html>', {
                            status: 200,
                            headers: { 'Content-Type': 'text/html' },
                        });
                    }
                    return new Response(
                        JSON.stringify({ status: 'fail', message: 'Not logged in' }),
                        { status: 200, headers: { 'Content-Type': 'application/json' } },
                    );
                }
                const match = /\/bugs\/(\d+)/.exec(url);
                const bugId = Number(match?.[1] ?? 1);
                return new Response(
                    JSON.stringify({
                        status: 'success',
                        bug: {
                            id: bugId,
                            title: `Bug ${bugId}`,
                            status: 'active',
                            steps: 'repro',
                            files: [],
                        },
                        actions: [],
                    }),
                    { status: 200, headers: { 'Content-Type': 'application/json' } },
                );
            }

            if (url.includes('/file-read-10.png')) {
                if (expiredNext || sentToken !== activeToken) {
                    return new Response('<!DOCTYPE html><html>Login</html>', {
                        status: 200,
                        headers: { 'Content-Type': 'text/html; charset=utf-8' },
                    });
                }
                return new Response(Buffer.from('PNG_DATA'), {
                    status: 200,
                    headers: { 'Content-Type': 'image/png' },
                });
            }

            throw new Error(`Unexpected URL in test: ${url}`);
        }) as typeof fetch;

        const client = new ZenTaoClient({ baseUrl: 'https://zentao.example.com' });

        // Without credentials (login never called), 401 is not retried
        await assert.rejects(
            () => client.getBugDetail(toBugId(501)),
            (err: unknown) => err instanceof ZenTaoError && err.code === 401,
        );
        assert.equal(loginCount, 0);

        await client.login('alice', 'secret');
        assert.equal(loginCount, 1);

        // Concurrent expired requests share one single-flight relogin
        expiredNext = true;
        bugDetailMode = '401';
        const [d1, d2, d3] = await Promise.all([
            client.getBugDetail(toBugId(601)),
            client.getBugDetail(toBugId(602)),
            client.getBugDetail(toBugId(603)),
        ]);
        assert.equal(loginCount, 2);
        assert.equal(d1.bug.id, 601);
        assert.equal(d2.bug.id, 602);
        assert.equal(d3.bug.id, 603);

        // HTML login response on API triggers relogin & replay
        expiredNext = true;
        bugDetailMode = 'html';
        const htmlRecovered = await client.getBugDetail(toBugId(604));
        assert.equal(loginCount, 3);
        assert.equal(htmlRecovered.bug.id, 604);

        // JSON status:fail auth message on API triggers relogin & replay
        expiredNext = true;
        bugDetailMode = 'json-fail';
        const jsonFailRecovered = await client.getBugDetail(toBugId(605));
        assert.equal(loginCount, 4);
        assert.equal(jsonFailRecovered.bug.id, 605);

        // downloadFile HTML login redirect triggers relogin & writes actual binary file
        expiredNext = true;
        const destFile = path.join(tmpRoot, 'image.png');
        const downloaded = await client.downloadFile('/file-read-10.png', destFile);
        assert.equal(loginCount, 5);
        assert.equal(downloaded.bytesWritten, 8);
        assert.equal(await readFile(destFile, 'utf8'), 'PNG_DATA');

        // users/login failure does not loop recursively and replay is capped at 1 try
        globalThis.fetch = (async (input: string | URL | Request) => {
            const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
            if (url.endsWith('/users/login')) {
                loginCount += 1;
                return new Response(JSON.stringify({ status: 'fail', message: 'Unauthorized' }), {
                    status: 401,
                    headers: { 'Content-Type': 'application/json' },
                });
            }
            return new Response(JSON.stringify({ error: 'Unauthorized' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
            });
        }) as typeof fetch;

        await assert.rejects(
            () => client.getBugDetail(toBugId(606)),
            (err: unknown) => err instanceof ZenTaoError && err.code === 401,
        );
        assert.equal(loginCount, 6);
    } finally {
        globalThis.fetch = originalFetch;
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
