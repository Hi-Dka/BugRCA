import test from 'node:test';
import assert from 'node:assert/strict';
import { PROTOCOL_VERSION, type RequestPermissionRequest } from '@agentclientprotocol/sdk';
import {
    PermissionPolicy,
    createReadOnlyExecutePermissionHandler,
    isSafeReadOnlyCommand,
} from '../src/agent';

function makePermissionRequest(
    kind: RequestPermissionRequest['toolCall']['kind'],
    rawInput: unknown,
    title?: string,
): RequestPermissionRequest {
    return {
        sessionId: 'ses-1',
        toolCall: {
            toolCallId: `tc-${PROTOCOL_VERSION}`,
            ...(kind !== undefined && { kind }),
            ...(title !== undefined && { title }),
            rawInput,
        },
        options: [
            { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject once', kind: 'reject_once' },
        ],
    };
}

test('isSafeReadOnlyCommand allows safe read-only log inspection pipelines and blocks mutating or unsafe commands', () => {
    // Allowed read-only inspection commands
    assert.equal(isSafeReadOnlyCommand('rg -n "openTuner" ./BugLog/463845/'), true);
    assert.equal(
        isSafeReadOnlyCommand(
            'cd ./BugLog/463845/20261217-160335/log/extracted && rg -n "error|fail" android/logcat/tmp/ | head -n 50',
        ),
        true,
    );
    assert.equal(isSafeReadOnlyCommand('grep -E "onStationChanged|openTuner" 20250618-000043.log | tail -n 20'), true);
    assert.equal(isSafeReadOnlyCommand('ls -la ./BugLog/463845'), true);
    assert.equal(isSafeReadOnlyCommand("sed -n '100,200p' 20250618-000043.log"), true);
    assert.equal(isSafeReadOnlyCommand('find ./BugLog -name "*.log" | sort'), true);
    assert.equal(isSafeReadOnlyCommand('git -C ./repo log -n 10 --oneline'), true);

    // Blocked mutating / unsafe commands
    assert.equal(isSafeReadOnlyCommand('rm -rf ./BugLog'), false);
    assert.equal(isSafeReadOnlyCommand('rg foo . && rm -rf /tmp/x'), false);
    assert.equal(isSafeReadOnlyCommand('rg foo .; id'), false);
    assert.equal(isSafeReadOnlyCommand('rg foo > out.txt'), false);
    assert.equal(isSafeReadOnlyCommand('echo $(touch /tmp/pwn)'), false);
    assert.equal(isSafeReadOnlyCommand('echo `id`'), false);
    assert.equal(isSafeReadOnlyCommand('rg --pre=evil foo .'), false);
    assert.equal(isSafeReadOnlyCommand("sed -i 's/a/b/' file.txt"), false);
    assert.equal(isSafeReadOnlyCommand('find . -name "*.log" -exec rm {} +'), false);
    assert.equal(isSafeReadOnlyCommand('find . -delete'), false);
    assert.equal(isSafeReadOnlyCommand('sort -o out.txt in.txt'), false);
    assert.equal(isSafeReadOnlyCommand('git reset --hard HEAD'), false);
    assert.equal(isSafeReadOnlyCommand('/tmp/evil/rg foo'), false);
});

test('createReadOnlyExecutePermissionHandler approves read-only execute calls and rejects edits/mutations', async () => {
    const policy = new PermissionPolicy(undefined, createReadOnlyExecutePermissionHandler());

    const allowedRead = await policy.evaluate(makePermissionRequest('read', { filePath: 'bug.md' }));
    assert.deepEqual(allowedRead, { outcome: { outcome: 'selected', optionId: 'once' } });

    const allowedGrep = await policy.evaluate(
        makePermissionRequest('execute', { command: 'rg -n "openTuner" ./BugLog/463845' }),
    );
    assert.deepEqual(allowedGrep, { outcome: { outcome: 'selected', optionId: 'once' } });

    const deniedRm = await policy.evaluate(
        makePermissionRequest('execute', { command: 'rm -rf ./BugLog' }),
    );
    assert.deepEqual(deniedRm, { outcome: { outcome: 'selected', optionId: 'reject' } });

    const deniedEdit = await policy.evaluate(
        makePermissionRequest('edit', { filePath: 'README.md' }, 'Edit README.md'),
    );
    assert.deepEqual(deniedEdit, { outcome: { outcome: 'selected', optionId: 'reject' } });
});
