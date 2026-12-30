import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    WorkspaceError,
    addWorkspaceFolder,
    removeWorkspaceFolder,
    stripJsonc,
} from '@bugrca/client';

test('stripJsonc strips comments and trailing commas outside string literals', () => {
    const jsonc = `{
        // line comment
        "folders": [
            { "path": "/tmp/a", "name": "http://example.com /* keep */" }, // trailing comment
        ],
        /* block
           comment */
        "settings": {
            "editor.tabSize": 4,
        },
    }`;

    const parsed = JSON.parse(stripJsonc(jsonc)) as Record<string, unknown>;
    assert.deepEqual(parsed, {
        folders: [{ path: '/tmp/a', name: 'http://example.com /* keep */' }],
        settings: { 'editor.tabSize': 4 },
    });
});

test('addWorkspaceFolder creates missing file, preserves JSONC settings, deduplicates normalized paths, and updates name', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-ws-add-'));
    try {
        const missingWs = path.join(tmpRoot, 'nested', 'bugs.code-workspace');
        await assert.rejects(
            () =>
                addWorkspaceFolder(
                    missingWs,
                    { path: path.join(tmpRoot, 'wt-1') },
                    { createIfMissing: false },
                ),
            (err: unknown) => err instanceof WorkspaceError && err.code === 'NOT_FOUND',
        );

        const wt1 = path.join(tmpRoot, 'wt-1');
        const created = await addWorkspaceFolder(missingWs, { path: wt1, name: 'Bug #1' });
        assert.equal(created.changed, true);
        assert.deepEqual(created.folders, [{ path: wt1, name: 'Bug #1' }]);

        // Re-adding same normalized path with trailing separator does not duplicate
        const dup = await addWorkspaceFolder(missingWs, { path: `${wt1}${path.sep}` });
        assert.equal(dup.changed, false);
        assert.equal(dup.folders.length, 1);

        // Updating name updates single entry in place
        const renamed = await addWorkspaceFolder(missingWs, { path: wt1, name: 'Bug #1 Updated' });
        assert.equal(renamed.changed, true);
        assert.deepEqual(renamed.folders, [{ path: wt1, name: 'Bug #1 Updated' }]);

        // JSONC existing file preserves settings and unrelated keys
        const jsoncWs = path.join(tmpRoot, 'existing.code-workspace');
        await writeFile(
            jsoncWs,
            `{
                // user comment
                "folders": [
                    { "path": "./main-repo", "name": "Main", },
                ],
                "settings": { "typescript.tsdk": "node_modules/typescript/lib", },
                "extensions": { "recommendations": ["dbaeumer.vscode-eslint"], },
            }`,
            'utf8',
        );

        const wt2 = path.join(tmpRoot, 'wt-2');
        await addWorkspaceFolder(jsoncWs, { path: wt2, name: 'Bug #2' });
        const rawAfter = JSON.parse(await readFile(jsoncWs, 'utf8')) as Record<string, unknown>;
        assert.deepEqual(rawAfter['settings'], {
            'typescript.tsdk': 'node_modules/typescript/lib',
        });
        assert.deepEqual(rawAfter['extensions'], {
            recommendations: ['dbaeumer.vscode-eslint'],
        });
        assert.deepEqual(rawAfter['folders'], [
            { path: './main-repo', name: 'Main' },
            { path: wt2, name: 'Bug #2' },
        ]);

        // Relative equivalent path matches './main-repo' and does not duplicate
        const mainAbs = path.join(tmpRoot, 'main-repo');
        const noDupMain = await addWorkspaceFolder(jsoncWs, { path: mainAbs });
        assert.equal(noDupMain.changed, false);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('removeWorkspaceFolder removes matching normalized entry idempotently and rejects malformed workspace', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-ws-remove-'));
    try {
        const wsPath = path.join(tmpRoot, 'bugs.code-workspace');

        // Removing from non-existent workspace is idempotent and does not create file
        const missingRes = await removeWorkspaceFolder(wsPath, path.join(tmpRoot, 'wt-1'));
        assert.equal(missingRes.changed, false);
        assert.deepEqual(missingRes.folders, []);

        const wt1 = path.join(tmpRoot, 'wt-1');
        const wt2 = path.join(tmpRoot, 'wt-2');
        await addWorkspaceFolder(wsPath, { path: wt1, name: 'Bug #1' });
        await addWorkspaceFolder(wsPath, { path: wt2, name: 'Bug #2' });

        const removed = await removeWorkspaceFolder(wsPath, `${wt1}${path.sep}`);
        assert.equal(removed.changed, true);
        assert.deepEqual(removed.folders, [{ path: wt2, name: 'Bug #2' }]);

        const removedAgain = await removeWorkspaceFolder(wsPath, wt1);
        assert.equal(removedAgain.changed, false);

        const badWs = path.join(tmpRoot, 'bad.code-workspace');
        await writeFile(badWs, '["not-an-object"]', 'utf8');
        await assert.rejects(
            () => addWorkspaceFolder(badWs, { path: wt1 }),
            (err: unknown) => err instanceof WorkspaceError && err.code === 'PARSE_ERROR',
        );
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('concurrent addWorkspaceFolder and removeWorkspaceFolder calls serialize cleanly', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-ws-concurrent-'));
    try {
        const wsPath = path.join(tmpRoot, 'concurrent.code-workspace');
        const paths = Array.from({ length: 12 }, (_, idx) => path.join(tmpRoot, `wt-${idx}`));

        await Promise.all(
            paths.map((folderPath, idx) =>
                addWorkspaceFolder(wsPath, { path: folderPath, name: `Bug #${idx}` }),
            ),
        );

        const parsed = JSON.parse(await readFile(wsPath, 'utf8')) as {
            folders: Array<{ path: string; name?: string }>;
        };
        assert.equal(parsed.folders.length, 12);

        await Promise.all(
            paths.slice(0, 5).map((folderPath) => removeWorkspaceFolder(wsPath, folderPath)),
        );

        const afterRemove = JSON.parse(await readFile(wsPath, 'utf8')) as {
            folders: Array<{ path: string; name?: string }>;
        };
        assert.equal(afterRemove.folders.length, 7);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
