import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { ZenTaoClient, ZenTaoError, type DingTalkQrCodeEvent } from '@bugrca/client';

interface MockDriveServer {
    baseUrl: string;
    close(): Promise<void>;
}

/**
 * Starts a local HTTP server mimicking DingTalk Drive share pages (password gate, download button, optional QR modal).
 *
 * @returns Base URL and async close handle.
 */
async function startMockDingTalkServer(): Promise<MockDriveServer> {
    const fileBody = Buffer.from('2026-12-30 ERROR crash in SensorService\n', 'utf8');

    const server = http.createServer((req, res) => {
        const reqUrl = new URL(req.url ?? '/', 'http://127.0.0.1');

        if (reqUrl.pathname === '/share-direct') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head><title>DingTalk Drive Share</title></head>
<body>
  <div id="pwd-box">
    <input type="password" placeholder="请输入提取码" id="pwd" />
    <button type="submit" id="submit-btn">提取文件</button>
  </div>
  <div id="file-box" style="display:none">
    <a id="dl-btn" href="/download/bug-log.txt">下载</a>
  </div>
  <script>
    document.getElementById('submit-btn').addEventListener('click', () => {
      if (document.getElementById('pwd').value === 'a1b2') {
        document.getElementById('pwd-box').style.display = 'none';
        document.getElementById('file-box').style.display = 'block';
      }
    });
  </script>
</body>
</html>`);
            return;
        }

        if (reqUrl.pathname === '/share-qr') {
            res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
            res.end(`<!doctype html>
<html>
<head><title>DingTalk Drive QR Share</title></head>
<body>
  <div id="pwd-box">
    <input type="text" placeholder="请输入提取码" id="pwd" />
    <button id="submit-btn">确定</button>
  </div>
  <div id="file-box" style="display:none">
    <button id="dl-btn">直接下载</button>
  </div>
  <div id="qr-modal" class="login-modal" style="display:none; width:160px; height:160px; background:#fff; padding:12px;">
    <canvas id="qr-canvas" class="dingtalk-qrcode" width="120" height="120"></canvas>
  </div>
  <script>
    let authed = false;
    const ctx = document.getElementById('qr-canvas').getContext('2d');
    ctx.fillStyle = '#000';
    ctx.fillRect(10, 10, 100, 100);

    document.getElementById('submit-btn').addEventListener('click', () => {
      if (document.getElementById('pwd').value === '9999') {
        document.getElementById('pwd-box').style.display = 'none';
        document.getElementById('file-box').style.display = 'block';
      }
    });

    document.getElementById('dl-btn').addEventListener('click', () => {
      if (!authed) {
        document.getElementById('qr-modal').style.display = 'block';
        setTimeout(() => {
          authed = true;
          document.cookie = 'dingtalk_auth=ok; path=/';
          document.getElementById('qr-modal').style.display = 'none';
          const a = document.createElement('a');
          a.href = '/download/qr-log.txt';
          a.download = 'qr-log.txt';
          document.body.appendChild(a);
          a.click();
        }, 700);
        return;
      }
      window.location.href = '/download/qr-log.txt';
    });
  </script>
</body>
</html>`);
            return;
        }

        if (reqUrl.pathname.startsWith('/download/')) {
            const filename = path.basename(reqUrl.pathname);
            res.writeHead(200, {
                'Content-Type': 'application/octet-stream',
                'Content-Disposition': `attachment; filename="${filename}"`,
            });
            res.end(fileBody);
            return;
        }

        res.writeHead(404);
        res.end('Not found');
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    return {
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve()))),
    };
}

test('ZenTaoClient.downloadDingTalkFile fills password and downloads file into destDir', async () => {
    const mock = await startMockDingTalkServer();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-dingtalk-direct-'));
    try {
        const client = new ZenTaoClient({ baseUrl: 'https://zentao.example.com' });
        const result = await client.downloadDingTalkFile({
            url: `${mock.baseUrl}/share-direct`,
            password: 'a1b2',
            destDir: tmpDir,
            timeoutMs: 15_000,
        });

        assert.equal(result.suggestedFilename, 'bug-log.txt');
        assert.equal(result.path, path.join(tmpDir, 'bug-log.txt'));
        assert.equal(result.qrAuthTriggered, false);
        assert.ok(result.bytesWritten > 0);
        const content = await readFile(result.path, 'utf8');
        assert.match(content, /SensorService/);
    } finally {
        await mock.close();
        await rm(tmpDir, { recursive: true, force: true });
    }
});

test('ZenTaoClient.downloadDingTalkFile captures QR code, saves PNG, persists storageState, and completes download', async () => {
    const mock = await startMockDingTalkServer();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-dingtalk-qr-'));
    try {
        const client = new ZenTaoClient({ baseUrl: 'https://zentao.example.com' });
        const qrPath = path.join(tmpDir, 'qr.png');
        const statePath = path.join(tmpDir, 'storage-state.json');
        const capturedEvents: DingTalkQrCodeEvent[] = [];

        const result = await client.downloadDingTalkFile({
            url: `${mock.baseUrl}/share-qr`,
            password: '9999',
            destPath: path.join(tmpDir, 'downloaded.log'),
            qrCodeSavePath: qrPath,
            storageStatePath: statePath,
            timeoutMs: 15_000,
            qrScanTimeoutMs: 10_000,
            onQrCode: (event) => {
                capturedEvents.push(event);
            },
        });

        assert.equal(result.qrAuthTriggered, true);
        assert.equal(result.qrCodeSavedPath, qrPath);
        assert.equal(result.path, path.join(tmpDir, 'downloaded.log'));
        assert.equal(capturedEvents.length, 1);
        assert.equal(capturedEvents[0]?.mimeType, 'image/png');
        assert.ok((capturedEvents[0]?.imageBuffer.length ?? 0) > 50);

        const qrFileInfo = await stat(qrPath);
        assert.ok(qrFileInfo.size > 50);

        const stateRaw = await readFile(statePath, 'utf8');
        assert.match(stateRaw, /dingtalk_auth/);
    } finally {
        await mock.close();
        await rm(tmpDir, { recursive: true, force: true });
    }
});

test('ZenTaoClient.downloadDingTalkFile rejects when password prompt appears without password', async () => {
    const mock = await startMockDingTalkServer();
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-dingtalk-nopwd-'));
    try {
        const client = new ZenTaoClient({ baseUrl: 'https://zentao.example.com' });
        await assert.rejects(
            () =>
                client.downloadDingTalkFile({
                    url: `${mock.baseUrl}/share-direct`,
                    destDir: tmpDir,
                    timeoutMs: 10_000,
                }),
            (err: unknown) =>
                err instanceof ZenTaoError && /requires a password/i.test(err.message),
        );
    } finally {
        await mock.close();
        await rm(tmpDir, { recursive: true, force: true });
    }
});
