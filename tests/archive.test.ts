import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { access, chmod, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import {
    ArchiveError,
    consolidateLogcatDirectories,
    detectArchiveFormat,
    extractArchive,
    stripArchiveExtension,
    validateArchiveEntryPaths,
} from '@bugrca/client';

const execFileAsync = promisify(execFile);

async function exists(targetPath: string): Promise<boolean> {
    try {
        await access(targetPath);
        return true;
    } catch {
        return false;
    }
}

function buildMinimalZipBuffer(entries: ReadonlyArray<{ name: string; content: string }>): Buffer {
    const crcTable = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
        let c = i;
        for (let j = 0; j < 8; j++) {
            c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        }
        crcTable[i] = c >>> 0;
    }
    function crc32(buf: Buffer): number {
        let c = 0xffffffff;
        for (const byte of buf) {
            c = crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8);
        }
        return (c ^ 0xffffffff) >>> 0;
    }

    const localChunks: Buffer[] = [];
    const centralChunks: Buffer[] = [];
    let offset = 0;

    for (const entry of entries) {
        const nameBuf = Buffer.from(entry.name, 'utf8');
        const dataBuf = Buffer.from(entry.content, 'utf8');
        const crc = crc32(dataBuf);

        const local = Buffer.alloc(30 + nameBuf.length + dataBuf.length);
        local.writeUInt32LE(0x04034b50, 0);
        local.writeUInt16LE(20, 4);
        local.writeUInt16LE(0, 6);
        local.writeUInt16LE(0, 8);
        local.writeUInt16LE(0, 10);
        local.writeUInt16LE(0, 12);
        local.writeUInt32LE(crc, 14);
        local.writeUInt32LE(dataBuf.length, 18);
        local.writeUInt32LE(dataBuf.length, 22);
        local.writeUInt16LE(nameBuf.length, 26);
        local.writeUInt16LE(0, 28);
        nameBuf.copy(local, 30);
        dataBuf.copy(local, 30 + nameBuf.length);
        localChunks.push(local);

        const central = Buffer.alloc(46 + nameBuf.length);
        central.writeUInt32LE(0x02014b50, 0);
        central.writeUInt16LE(20, 4);
        central.writeUInt16LE(20, 6);
        central.writeUInt16LE(0, 8);
        central.writeUInt16LE(0, 10);
        central.writeUInt16LE(0, 12);
        central.writeUInt16LE(0, 14);
        central.writeUInt32LE(crc, 16);
        central.writeUInt32LE(dataBuf.length, 20);
        central.writeUInt32LE(dataBuf.length, 24);
        central.writeUInt16LE(nameBuf.length, 28);
        central.writeUInt16LE(0, 30);
        central.writeUInt16LE(0, 32);
        central.writeUInt16LE(0, 34);
        central.writeUInt16LE(0, 36);
        central.writeUInt32LE(0, 38);
        central.writeUInt32LE(offset, 42);
        nameBuf.copy(central, 46);
        centralChunks.push(central);

        offset += local.length;
    }

    const centralSize = centralChunks.reduce((sum, buf) => sum + buf.length, 0);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(offset, 16);
    eocd.writeUInt16LE(0, 20);

    return Buffer.concat([...localChunks, ...centralChunks, eocd]);
}

test('detectArchiveFormat and stripArchiveExtension recognize compound and single archive extensions', () => {
    assert.equal(detectArchiveFormat('Tsplog20261113.tar.zst'), 'tar.zst');
    assert.equal(detectArchiveFormat('bundle.TAR.GZ'), 'tar.gz');
    assert.equal(detectArchiveFormat('bundle.tgz'), 'tar.gz');
    assert.equal(detectArchiveFormat('bundle.tar.bz2'), 'tar.bz2');
    assert.equal(detectArchiveFormat('bundle.tar.xz'), 'tar.xz');
    assert.equal(detectArchiveFormat('bundle.tar'), 'tar');
    assert.equal(detectArchiveFormat('logs.zip'), 'zip');
    assert.equal(detectArchiveFormat('single.log.zst'), 'zst');
    assert.equal(detectArchiveFormat('video.mp4'), undefined);
    assert.equal(detectArchiveFormat('screen.png'), undefined);
    assert.equal(detectArchiveFormat('20261006-114500.log'), undefined);

    assert.equal(
        stripArchiveExtension('1580186-Tsplog20261113_135457.tar.zst'),
        '1580186-Tsplog20261113_135457',
    );
    assert.equal(stripArchiveExtension('1580187-logs.zip'), '1580187-logs');
});

test('extractArchive extracts tar.zst, tar.gz, zip, and zst into isolated destination directories', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-archive-extract-'));
    try {
        const srcDir = path.join(tmpRoot, 'src');
        await mkdir(path.join(srcDir, 'nested'), { recursive: true });
        await writeFile(path.join(srcDir, 'nested', 'hello.txt'), 'hello-world\n', 'utf8');

        const tarZstPath = path.join(tmpRoot, 'bundle.tar.zst');
        await execFileAsync('tar', ['--zstd', '-cf', tarZstPath, '-C', srcDir, '.']);
        const tarZstDest = path.join(tmpRoot, 'out', 'tar-zst');
        const tarZstRes = await extractArchive(tarZstPath, tarZstDest);
        assert.equal(tarZstRes.format, 'tar.zst');
        assert.equal(tarZstRes.extractedFileCount, 1);
        assert.equal(await readFile(path.join(tarZstDest, 'nested', 'hello.txt'), 'utf8'), 'hello-world\n');

        const tarGzPath = path.join(tmpRoot, 'bundle.tar.gz');
        await execFileAsync('tar', ['-czf', tarGzPath, '-C', srcDir, '.']);
        const tarGzDest = path.join(tmpRoot, 'out', 'tar-gz');
        const tarGzRes = await extractArchive(tarGzPath, tarGzDest);
        assert.equal(tarGzRes.format, 'tar.gz');
        assert.equal(await readFile(path.join(tarGzDest, 'nested', 'hello.txt'), 'utf8'), 'hello-world\n');

        const zipPath = path.join(tmpRoot, 'bundle.zip');
        await writeFile(zipPath, buildMinimalZipBuffer([{ name: 'sub/a.log', content: 'zip-data\n' }]));
        const zipDest = path.join(tmpRoot, 'out', 'zip');
        const zipRes = await extractArchive(zipPath, zipDest);
        assert.equal(zipRes.format, 'zip');
        assert.equal(zipRes.extractedFileCount, 1);
        assert.equal(await readFile(path.join(zipDest, 'sub', 'a.log'), 'utf8'), 'zip-data\n');

        const rawFile = path.join(tmpRoot, 'trace.log');
        await writeFile(rawFile, 'zst-line\n', 'utf8');
        await execFileAsync('zstd', ['-f', rawFile, '-o', path.join(tmpRoot, 'trace.log.zst')]);
        const zstDest = path.join(tmpRoot, 'out', 'zst');
        const zstRes = await extractArchive(path.join(tmpRoot, 'trace.log.zst'), zstDest);
        assert.equal(zstRes.format, 'zst');
        assert.equal(await readFile(path.join(zstDest, 'trace.log'), 'utf8'), 'zst-line\n');
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('extractArchive rejects path traversal entries and escaping symlinks', async () => {
    assert.throws(
        () => validateArchiveEntryPaths(['ok/file.log', '../outside.txt'], 'bad.zip'),
        (err: unknown) => err instanceof ArchiveError && err.kind === 'unsafe_path',
    );
    assert.throws(
        () => validateArchiveEntryPaths(['/etc/passwd'], 'abs.tar'),
        (err: unknown) => err instanceof ArchiveError && err.kind === 'unsafe_path',
    );

    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-archive-sec-'));
    try {
        const maliciousZip = path.join(tmpRoot, 'evil.zip');
        await writeFile(
            maliciousZip,
            buildMinimalZipBuffer([{ name: '../escape.txt', content: 'pwn' }]),
        );
        const destZip = path.join(tmpRoot, 'extract', 'zip');
        await assert.rejects(
            () => extractArchive(maliciousZip, destZip),
            (err: unknown) => err instanceof ArchiveError && err.kind === 'unsafe_path',
        );
        assert.equal(await exists(path.join(tmpRoot, 'extract', 'escape.txt')), false);

        const symSrc = path.join(tmpRoot, 'sym-src');
        await mkdir(symSrc, { recursive: true });
        await symlink('../../secret.txt', path.join(symSrc, 'bad-link'));
        const symTar = path.join(tmpRoot, 'evil-symlink.tar');
        await execFileAsync('tar', ['-cf', symTar, '-C', symSrc, '.']);

        const destTar = path.join(tmpRoot, 'extract', 'tar');
        await assert.rejects(
            () => extractArchive(symTar, destTar),
            (err: unknown) => err instanceof ArchiveError && err.kind === 'unsafe_path',
        );
        assert.equal(await exists(destTar), false);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('consolidateLogcatDirectories discovers multi-depth logcat dirs, unpacks zips, and preserves -2/-3 collisions', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-logcat-'));
    try {
        // 1) Nested android/logcat with 000001, 000002, 000003 + magic-byte extensionless zip + trailing .log
        const androidLogcat = path.join(tmpRoot, 'android', 'logcat');
        await mkdir(path.join(androidLogcat, '000001'), { recursive: true });
        await mkdir(path.join(androidLogcat, '000002'), { recursive: true });
        await mkdir(path.join(androidLogcat, '000003'), { recursive: true });

        await writeFile(
            path.join(androidLogcat, '000001', '19700101-000006.zip'),
            buildMinimalZipBuffer([
                { name: '19700101-000006.log', content: 'boot1-1970\n' },
                { name: '20261006-112233.log', content: 'boot1-wall\n' },
            ]),
        );
        // Extensionless ZIP file identified via PK magic bytes
        await writeFile(
            path.join(androidLogcat, '000002', '000002_chunk'),
            buildMinimalZipBuffer([{ name: '19700101-000006.log', content: 'boot2-1970\n' }]),
        );
        await writeFile(
            path.join(androidLogcat, '000003', '19700101-000006_20261006-113656.zip'),
            buildMinimalZipBuffer([
                { name: '19700101-000006.log', content: 'boot3-1970\n' },
                { name: '20261006-113656.log', content: 'boot3-wall\n' },
            ]),
        );
        await writeFile(
            path.join(androidLogcat, '000003', '20261006-114500.log'),
            'boot3-loose-log\n',
        );

        // 2) Second logcat directory at a different depth
        const mcuLogcat = path.join(tmpRoot, 'soc', 'logcat');
        await mkdir(mcuLogcat, { recursive: true });
        await writeFile(path.join(mcuLogcat, '20261006-114000.log'), 'soc-log\n');

        const summaries = await consolidateLogcatDirectories(tmpRoot);
        assert.equal(summaries.length, 2);

        const androidSummary = summaries.find((s) => s.logcatDir === androidLogcat)!;
        assert.equal(androidSummary.tmpDir, path.join(androidLogcat, 'tmp'));
        assert.equal(androidSummary.fileCount, 6);
        assert.equal(androidSummary.renamedCollisions, 2);
        assert.equal(androidSummary.unpackedZipCount, 3);
        assert.equal(androidSummary.timestamps.unsyncedFileCount, 3);
        assert.equal(androidSummary.timestamps.wallClockStart, '20261006-112233');
        assert.equal(androidSummary.timestamps.wallClockEnd, '20261006-114500');

        const tmpFiles = (await readdir(androidSummary.tmpDir)).sort();
        assert.deepEqual(tmpFiles, [
            '19700101-000006-2.log',
            '19700101-000006-3.log',
            '19700101-000006.log',
            '20261006-112233.log',
            '20261006-113656.log',
            '20261006-114500.log',
        ]);
        assert.equal(
            await readFile(path.join(androidSummary.tmpDir, '19700101-000006.log'), 'utf8'),
            'boot1-1970\n',
        );
        assert.equal(
            await readFile(path.join(androidSummary.tmpDir, '19700101-000006-2.log'), 'utf8'),
            'boot2-1970\n',
        );
        assert.equal(
            await readFile(path.join(androidSummary.tmpDir, '19700101-000006-3.log'), 'utf8'),
            'boot3-1970\n',
        );

        // Intermediate zips and empty batch directories were removed
        assert.deepEqual(await readdir(androidLogcat), ['tmp']);

        const socSummary = summaries.find((s) => s.logcatDir === mcuLogcat)!;
        assert.equal(socSummary.fileCount, 1);
        assert.equal(socSummary.timestamps.wallClockStart, '20261006-114000');
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('extractArchive and consolidateLogcatDirectories abort cleanly when AbortSignal is aborted', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-archive-abort-'));
    try {
        const controller = new AbortController();
        controller.abort();

        await assert.rejects(
            () =>
                extractArchive(path.join(tmpRoot, 'x.tar.zst'), path.join(tmpRoot, 'out'), {
                    signal: controller.signal,
                }),
            (err: unknown) => err instanceof ArchiveError && err.kind === 'aborted',
        );

        await assert.rejects(
            () => consolidateLogcatDirectories(tmpRoot, { signal: controller.signal }),
            (err: unknown) => err instanceof ArchiveError && err.kind === 'aborted',
        );
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('extractArchive streams archive listings >20MB via spawn without maxBuffer overflow and stops early on traversal entry', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-archive-stream-'));
    try {
        const archivePath = path.join(tmpRoot, 'huge.tar');
        await writeFile(archivePath, 'placeholder\n', 'utf8');

        // 1. Custom tar wrapper emitting >22MB listing stdout without hitting 20MB maxBuffer
        const streamTarScript = path.join(tmpRoot, 'fake-tar-huge.sh');
        await writeFile(
            streamTarScript,
            [
                '#!/usr/bin/env bash',
                'if [ "$1" = "-tf" ]; then',
                '  awk \'BEGIN { for (i = 0; i < 400000; i++) printf "logs/subdir/entry_%06d_with_long_name_for_buffer_test.log\\n", i }\'',
                '  exit 0',
                'fi',
                'if [ "$1" = "-xf" ]; then',
                '  mkdir -p "$4/logs"',
                '  printf "ok\\n" > "$4/logs/sample.log"',
                '  exit 0',
                'fi',
                'exit 1',
            ].join('\n'),
            'utf8',
        );
        await chmod(streamTarScript, 0o755);

        const destDir = path.join(tmpRoot, 'out-huge');
        const extracted = await extractArchive(archivePath, destDir, {
            commands: { tar: streamTarScript },
        });
        assert.equal(extracted.extractedFileCount, 1);
        assert.equal(await readFile(path.join(destDir, 'logs', 'sample.log'), 'utf8'), 'ok\n');

        // 2. Traversal path emitted mid-stream aborts listing cleanly before extract starts
        const evilTarScript = path.join(tmpRoot, 'fake-tar-evil.sh');
        await writeFile(
            evilTarScript,
            [
                '#!/usr/bin/env bash',
                'if [ "$1" = "-tf" ]; then',
                '  printf "logs/good.log\\n"',
                '  printf "../../etc/passwd\\n"',
                '  exit 0',
                'fi',
                'touch "' + path.join(tmpRoot, 'should_not_extract') + '"',
                'exit 1',
            ].join('\n'),
            'utf8',
        );
        await chmod(evilTarScript, 0o755);

        await assert.rejects(
            () =>
                extractArchive(archivePath, path.join(tmpRoot, 'out-evil'), {
                    commands: { tar: evilTarScript },
                }),
            (err: unknown) => err instanceof ArchiveError && err.kind === 'unsafe_path',
        );
        assert.equal(await exists(path.join(tmpRoot, 'should_not_extract')), false);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
