import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import {
    createDingTalkDownloadQueue,
    extractDingTalkShareTargets,
    extractArchiveRecursively,
    prepareBugLogDirectory,
    relocateExtractedMedia,
    toBugActionId,
    toBugId,
    type DownloadDingTalkFileOptions,
    type DownloadDingTalkFileResult,
    type SessionZenTaoClient,
    type ZenTaoBugDetailData,
} from '@bugrca/client';

const execFileAsync = promisify(execFile);

function makeBugDetail(overrides: {
    id?: number;
    steps?: string;
    actions?: ZenTaoBugDetailData['actions'];
}): ZenTaoBugDetailData {
    return {
        bug: {
            id: toBugId(overrides.id ?? 465836),
            title: 'Test DingTalk Bug',
            status: 'active',
            subStatus: '',
            product: 422,
            severity: 3,
            pri: 2,
            type: 'codeerror',
            steps: overrides.steps ?? '',
            openedBy: 'tester',
            openedDate: '2026-12-30 10:00:00',
            openedBuild: 'trunk',
            assignedTo: 'dev',
            activatedCount: 0,
            activatedDate: '',
            resolution: '',
            resolvedBy: '',
            resolvedDate: '',
            resolvedBuild: '',
            closedBy: '',
            closedDate: '',
            Bugreason: '',
            Bugcounterplan: '',
            Selftestresults: '',
            files: {},
        },
        actions: overrides.actions ?? [],
    };
}

test('extractDingTalkShareTargets extracts from steps and comments, ignores history and Baidu Netdisk, and deduplicates with password merge', () => {
    const urlA =
        'https://space.dingtalk.com/s/gwHPAAAAAlreOu0Czn1R8jQD2gAgNjFmYTdmZDM2M2VmNGRiYzg2MWJhYTA1NmI0MmU5OTY';
    const urlB =
        'https://space.dingtalk.com/s/gwHPAAAAAlrFROcCziCSMd8D2gAgNDU5YzE1OTc3YjdiNGE0ZGExNDQwNDI0NjU5ZTE1MWE';
    const urlHistoryOnly =
        'https://space.dingtalk.com/s/gwHPAAAAOLDHISTORYLINKONLY000000';

    const detail = makeBugDetail({
        steps: `<p>通过网盘分享：<a href="https://pan.baidu.com/s/1NHdO8rsh2VtBwnscjEGI9g?pwd=8pcx">baidu</a> 提取码: 8pcx</p>
                <p>日志：<a target="_blank" href="${urlA}">${urlA}</a></p>`,
        actions: [
            {
                id: toBugActionId(1),
                actor: 'tester',
                action: 'edited',
                date: '2026-12-30 10:01:00',
                comment: '',
                extra: '',
                files: {},
                history: [
                    {
                        field: 'steps',
                        old: `<p><a href="${urlHistoryOnly}">${urlHistoryOnly}</a> 密码: OLD1</p>`,
                        oldValue: '',
                        new: '',
                        newValue: '',
                        diff: '',
                    },
                ],
            },
            {
                id: toBugActionId(2),
                actor: 'tester',
                action: 'commented',
                date: '2026-12-30 10:05:00',
                comment: `<p><a href="${urlA}/">${urlA}</a> 密码: JxfU</p>`,
                extra: '',
                files: {},
                history: [],
            },
            {
                id: toBugActionId(3),
                actor: 'tester',
                action: 'assigned',
                date: '2026-12-30 10:10:00',
                comment: `<p><a target="_blank" href="${urlB}">${urlB}</a> 密码: ARWL</p>`,
                extra: 'dev',
                files: {},
                history: [],
            },
        ],
    });

    const targets = extractDingTalkShareTargets(detail);
    assert.equal(targets.length, 2);
    assert.equal(targets[0]?.url, urlA);
    assert.equal(targets[0]?.password, 'JxfU');
    assert.equal(targets[1]?.url, urlB);
    assert.equal(targets[1]?.password, 'ARWL');
});

test('extractArchiveRecursively unpacks zip containing tar.zst and relocateExtractedMedia moves video/images with collision-safe suffixes', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-nested-archive-'));
    try {
        const innerSrc = path.join(tmpRoot, 'inner-src');
        await mkdir(innerSrc, { recursive: true });
        await writeFile(path.join(innerSrc, 'radio.log'), 'radio log line\n', 'utf8');
        await writeFile(path.join(innerSrc, 'capture.mp4'), 'fake-mp4-bytes', 'utf8');
        await writeFile(path.join(innerSrc, 'screen.png'), 'fake-png-bytes', 'utf8');

        const innerTarZst = path.join(tmpRoot, 'Tsplog.tar.zst');
        await execFileAsync('tar', ['--zstd', '-cf', innerTarZst, '-C', innerSrc, '.']);

        const outerZip = path.join(tmpRoot, 'bundle.zip');
        await execFileAsync('zip', ['-j', outerZip, innerTarZst]);

        const extractedRoot = path.join(tmpRoot, 'extracted');
        const mediaDir = path.join(tmpRoot, 'media');
        await mkdir(mediaDir, { recursive: true });
        await writeFile(path.join(mediaDir, 'screen.png'), 'existing-png', 'utf8');

        const warnings: string[] = [];
        const result = await extractArchiveRecursively(outerZip, extractedRoot, {
            timeoutMs: 30_000,
            warnings,
        });

        assert.ok(result);
        assert.equal(result.nestedExtractedCount, 1);
        assert.equal(warnings.length, 0);

        // Intermediate nested Tsplog.tar.zst should be removed after successful extraction.
        await assert.rejects(() => access(path.join(result.extractedDir, 'Tsplog.tar.zst')));

        // Extracted log file should exist inside nested directory.
        const logText = await readFile(path.join(result.extractedDir, 'Tsplog', 'radio.log'), 'utf8');
        assert.equal(logText, 'radio log line\n');

        // Move media files to media/ and verify collision-safe naming.
        const moved = await relocateExtractedMedia(extractedRoot, mediaDir);
        assert.equal(moved.length, 2);
        assert.equal(await readFile(path.join(mediaDir, 'capture.mp4'), 'utf8'), 'fake-mp4-bytes');
        assert.equal(await readFile(path.join(mediaDir, 'screen.png'), 'utf8'), 'existing-png');
        assert.equal(await readFile(path.join(mediaDir, 'screen-2.png'), 'utf8'), 'fake-png-bytes');
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('prepareBugLogDirectory downloads deduplicated DingTalk archive, extracts nested contents, moves media, and invokes QR callback', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-buglog-dt-'));
    try {
        // Build a zip fixture containing a log file + an mp4 video.
        const srcDir = path.join(tmpRoot, 'fixture-src');
        await mkdir(srcDir, { recursive: true });
        await writeFile(path.join(srcDir, 'kernel.log'), 'kernel ok\n', 'utf8');
        await writeFile(path.join(srcDir, 'repro.mp4'), 'video-data', 'utf8');
        const fixtureZip = path.join(tmpRoot, 'fixture.zip');
        await execFileAsync('zip', ['-j', fixtureZip, path.join(srcDir, 'kernel.log'), path.join(srcDir, 'repro.mp4')]);

        const url = 'https://space.dingtalk.com/s/gwHPAAAA_TEST_BUGLOG_001';
        const detail = makeBugDetail({
            id: 465836,
            steps: `<p><a href="${url}">${url}</a> 密码: JxfU</p>`,
            actions: [
                {
                    id: toBugActionId(10),
                    actor: 'tester',
                    action: 'commented',
                    date: '2026-12-30 11:00:00',
                    comment: `<p>重复发一遍 ${url} 密码: JxfU</p>`,
                    extra: '',
                    files: {},
                    history: [],
                },
            ],
        });

        const calls: DownloadDingTalkFileOptions[] = [];
        const qrEvents: Array<{ bugId: number; url: string }> = [];
        const qrResolutions: Array<{ status: string; filename?: string; errorMessage?: string }> = [];
        const fakeZenTao: SessionZenTaoClient = {
            getAllBugs: async () => [],
            getBugDetail: async () => detail,
            downloadFile: async () => ({ path: '', bytesWritten: 0 }),
            downloadDingTalkFile: async (opts): Promise<DownloadDingTalkFileResult> => {
                calls.push(opts);
                await opts.onQrCode?.({
                    imageBuffer: Buffer.from('fake-qr-png'),
                    mimeType: 'image/png',
                    pageUrl: opts.url,
                    pageTitle: 'DingTalk',
                });
                await opts.onQrVerified?.();
                const destPath = path.join(opts.destDir!, 'dingtalk-bundle.zip');
                await copyFile(fixtureZip, destPath);
                return {
                    path: destPath,
                    suggestedFilename: 'dingtalk-bundle.zip',
                    bytesWritten: 100,
                    qrAuthTriggered: true,
                };
            },
        };

        const result = await prepareBugLogDirectory({
            worktreePath: tmpRoot,
            bugId: toBugId(465836),
            detail,
            zentao: fakeZenTao,
            dingtalkDownloadQueue: createDingTalkDownloadQueue(),
            onDingTalkQrCode: ({ bugId, url: qrUrl }) => {
                qrEvents.push({ bugId, url: qrUrl });
                return (outcome) => {
                    qrResolutions.push(outcome);
                };
            },
        });

        // Deduplicated: only downloaded once despite appearing in steps + comment.
        assert.equal(calls.length, 1);
        assert.equal(calls[0]?.password, 'JxfU');
        assert.equal(qrEvents.length, 1);
        assert.equal(qrEvents[0]?.bugId, 465836);
        assert.deepEqual(qrResolutions, [
            { status: 'verified' },
            { status: 'verified', filename: 'dingtalk-bundle.zip' },
        ]);
        assert.equal(result.extractedArchives.length, 1);
        assert.equal(
            await readFile(path.join(result.mediaDir, 'repro.mp4'), 'utf8'),
            'video-data',
        );
        assert.equal(
            await readFile(path.join(result.extractedDir, 'dingtalk-bundle', 'kernel.log'), 'utf8'),
            'kernel ok\n',
        );
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
