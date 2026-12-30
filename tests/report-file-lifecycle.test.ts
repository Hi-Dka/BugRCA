import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { type PermissionRequestContext } from '@bugrca/client';
import {
    diffReportFileSnapshot,
    resolveAllowedReportPaths,
    snapshotReportFile,
    wrapPermissionHandlerWithReportWriteAllow,
} from '@bugrca/client';

function makePermissionContext(
    overrides: Partial<PermissionRequestContext>,
): PermissionRequestContext {
    return {
        sessionId: 'acp-1',
        toolCallId: 'tc-1',
        options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'reject', name: 'Reject', kind: 'reject_once' },
        ],
        rawRequest: {
            sessionId: 'acp-1',
            toolCall: { toolCallId: 'tc-1' },
            options: [],
        },
        ...overrides,
    };
}

test('snapshotReportFile and diffReportFileSnapshot classify created, updated, unchanged, and blank writes', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-report-tracker-'));
    try {
        const before = await snapshotReportFile(tmpDir);
        assert.deepEqual(before, { existed: false, content: undefined });

        // Still absent -> unchanged
        const stillAbsent = await snapshotReportFile(tmpDir);
        assert.deepEqual(diffReportFileSnapshot(before, stillAbsent), { change: 'unchanged' });

        // Blank report.md -> ignored as unchanged
        const reportPath = path.join(tmpDir, 'report.md');
        await writeFile(reportPath, '   \n\n  ', 'utf8');
        const blankSnap = await snapshotReportFile(tmpDir);
        assert.deepEqual(diffReportFileSnapshot(before, blankSnap), { change: 'unchanged' });

        // First non-empty write -> created
        await writeFile(reportPath, '## Summary\nRoot cause A\n', 'utf8');
        const createdSnap = await snapshotReportFile(tmpDir);
        assert.deepEqual(diffReportFileSnapshot(before, createdSnap), {
            change: 'created',
            content: '## Summary\nRoot cause A',
        });

        // Identical content -> unchanged
        const sameSnap = await snapshotReportFile(tmpDir);
        assert.deepEqual(diffReportFileSnapshot(createdSnap, sameSnap), { change: 'unchanged' });

        // Modified content -> updated
        await writeFile(reportPath, '## Summary\nRoot cause B\n', 'utf8');
        const updatedSnap = await snapshotReportFile(tmpDir);
        assert.deepEqual(diffReportFileSnapshot(createdSnap, updatedSnap), {
            change: 'updated',
            content: '## Summary\nRoot cause B',
        });
    } finally {
        await rm(tmpDir, { recursive: true, force: true });
    }
});

test('wrapPermissionHandlerWithReportWriteAllow auto-approves first creation via symlink or canonical path and blocks repo edits or existing-file edits', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-report-policy-'));
    try {
        const repoBugLogDir = path.join(tmpDir, 'repo', 'BugLog', '100', '20261229-200000');
        const worktreeDir = path.join(tmpDir, 'wt', 'bug-100');
        await mkdir(repoBugLogDir, { recursive: true });
        await mkdir(worktreeDir, { recursive: true });
        await symlink(path.join(tmpDir, 'repo', 'BugLog'), path.join(worktreeDir, 'BugLog'));

        const worktreeBugLogDir = path.join(worktreeDir, 'BugLog', '100', '20261229-200000');
        const allowedPaths = resolveAllowedReportPaths(worktreeBugLogDir, repoBugLogDir);
        assert.equal(allowedPaths.length, 2);

        let baseCalls = 0;
        const baseHandler = async () => {
            baseCalls += 1;
            return 'reject_once' as const;
        };

        const handler = wrapPermissionHandlerWithReportWriteAllow(baseHandler, {
            reportPaths: allowedPaths,
            cwd: worktreeDir,
        });

        // 1. Canonical path via rawInput.file_path -> auto-approved
        const resCanonical = await handler(
            makePermissionContext({
                kind: 'edit',
                rawInput: { file_path: path.join(repoBugLogDir, 'report.md') },
            }),
        );
        assert.equal(resCanonical, 'allow_once');
        assert.equal(baseCalls, 0);

        // 2. Symlink relative path via locations -> auto-approved
        const resRelative = await handler(
            makePermissionContext({
                kind: 'edit',
                locations: [{ path: 'BugLog/100/20261229-200000/report.md' }],
            }),
        );
        assert.equal(resRelative, 'allow_once');
        assert.equal(baseCalls, 0);

        // 3. Repository source file -> delegates to base handler
        const resRepo = await handler(
            makePermissionContext({
                kind: 'edit',
                rawInput: { file_path: path.join(worktreeDir, 'src/main.cpp') },
            }),
        );
        assert.equal(resRepo, 'reject_once');
        assert.equal(baseCalls, 1);

        // 4. Multi-path edit mixing report.md and another file -> fails closed to base handler
        const resMixed = await handler(
            makePermissionContext({
                kind: 'edit',
                locations: [
                    { path: path.join(repoBugLogDir, 'report.md') },
                    { path: path.join(repoBugLogDir, 'bug.md') },
                ],
            }),
        );
        assert.equal(resMixed, 'reject_once');
        assert.equal(baseCalls, 2);

        // 5. Execute tool kind -> never auto-approved even if path matches
        const resExec = await handler(
            makePermissionContext({
                kind: 'execute',
                rawInput: { path: path.join(repoBugLogDir, 'report.md') },
            }),
        );
        assert.equal(resExec, 'reject_once');
        assert.equal(baseCalls, 3);

        // 6a. Same-turn self-fix edit after initial write in the creation turn -> still auto-approved
        await writeFile(path.join(repoBugLogDir, 'report.md'), 'Initial report\n', 'utf8');
        const resSameTurnFix = await handler(
            makePermissionContext({
                kind: 'edit',
                rawInput: {
                    file_path: path.join(repoBugLogDir, 'report.md'),
                    old_string: 'Initial',
                    new_string: 'Fixed',
                },
            }),
        );
        assert.equal(resSameTurnFix, 'allow_once');
        assert.equal(baseCalls, 3);

        // 6b. On a subsequent follow-up turn after report.md exists on disk, edits delegate to base handler
        const followUpHandler = wrapPermissionHandlerWithReportWriteAllow(baseHandler, {
            reportPaths: allowedPaths,
            cwd: worktreeDir,
        });
        const resExisting = await followUpHandler(
            makePermissionContext({
                kind: 'edit',
                rawInput: { file_path: path.join(repoBugLogDir, 'report.md') },
            }),
        );
        assert.equal(resExisting, 'reject_once');
        assert.equal(baseCalls, 4);

        // 7. When allowExistingUpdate is true (interrupted resume), existing report.md IS auto-approved
        const resumeHandler = wrapPermissionHandlerWithReportWriteAllow(baseHandler, {
            reportPaths: allowedPaths,
            cwd: worktreeDir,
            allowExistingUpdate: true,
        });
        const resResume = await resumeHandler(
            makePermissionContext({
                kind: 'edit',
                rawInput: { file_path: path.join(repoBugLogDir, 'report.md') },
            }),
        );
        assert.equal(resResume, 'allow_once');
        assert.equal(baseCalls, 4);
    } finally {
        await rm(tmpDir, { recursive: true, force: true });
    }
});
