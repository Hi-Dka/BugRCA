import test from 'node:test';
import assert from 'node:assert/strict';
import { GitError } from '../packages/client/src/git/error';
import { parseGitStatus, parseWorktreeList } from '../packages/client/src/git/parser';

test('parseWorktreeList parses main, linked, detached, bare, locked, and prunable stanzas', () => {
    const raw = [
        'worktree /tmp/my repo/main',
        'HEAD 1111111111111111111111111111111111111111',
        'branch refs/heads/main',
        '',
        'worktree /tmp/my repo/wt-detached',
        'HEAD 2222222222222222222222222222222222222222',
        'detached',
        'locked manual lock reason',
        '',
        'worktree /tmp/my repo/wt-stale',
        'HEAD 3333333333333333333333333333333333333333',
        'branch refs/heads/rca/bug-42',
        'prunable gitdir file points to non-existent location',
        '',
        'worktree /tmp/bare.git',
        'HEAD 0000000000000000000000000000000000000000',
        'bare',
        'locked',
        'prunable',
        '',
        '',
    ].join('\0');

    const parsed = parseWorktreeList(raw);
    assert.equal(parsed.length, 4);

    assert.deepEqual(parsed[0], {
        path: '/tmp/my repo/main',
        head: '1111111111111111111111111111111111111111',
        branch: 'main',
        isDetached: false,
        isBare: false,
        isLocked: false,
        isPrunable: false,
    });
    assert.equal('lockReason' in parsed[0]!, false);
    assert.equal('prunableReason' in parsed[0]!, false);

    assert.deepEqual(parsed[1], {
        path: '/tmp/my repo/wt-detached',
        head: '2222222222222222222222222222222222222222',
        isDetached: true,
        isBare: false,
        isLocked: true,
        lockReason: 'manual lock reason',
        isPrunable: false,
    });
    assert.equal('branch' in parsed[1]!, false);

    assert.deepEqual(parsed[2], {
        path: '/tmp/my repo/wt-stale',
        head: '3333333333333333333333333333333333333333',
        branch: 'rca/bug-42',
        isDetached: false,
        isBare: false,
        isLocked: false,
        isPrunable: true,
        prunableReason: 'gitdir file points to non-existent location',
    });

    assert.deepEqual(parsed[3], {
        path: '/tmp/bare.git',
        head: '0000000000000000000000000000000000000000',
        isDetached: false,
        isBare: true,
        isLocked: true,
        isPrunable: true,
    });
});

test('parseWorktreeList returns empty array for empty output and rejects malformed input', () => {
    assert.deepEqual(parseWorktreeList(''), []);
    assert.throws(
        () => parseWorktreeList('HEAD abc123\0\0'),
        (err: unknown) => err instanceof GitError && err.kind === 'validation',
    );
});

test('parseGitStatus parses clean, unstaged, staged, untracked, spaced, and renamed entries', () => {
    assert.deepEqual(parseGitStatus(''), []);

    const raw =
        ' M src/unstaged file.ts\0' +
        'A  src/added.ts\0' +
        '?? dir with spaces/untracked "quote".txt\0' +
        'R  src/new name.ts\0src/old name.ts\0' +
        'CM src/copied.ts\0src/source.ts\0';

    const parsed = parseGitStatus(raw);
    assert.deepEqual(parsed, [
        {
            indexStatus: ' ',
            worktreeStatus: 'M',
            path: 'src/unstaged file.ts',
        },
        {
            indexStatus: 'A',
            worktreeStatus: ' ',
            path: 'src/added.ts',
        },
        {
            indexStatus: '?',
            worktreeStatus: '?',
            path: 'dir with spaces/untracked "quote".txt',
        },
        {
            indexStatus: 'R',
            worktreeStatus: ' ',
            path: 'src/new name.ts',
            originalPath: 'src/old name.ts',
        },
        {
            indexStatus: 'C',
            worktreeStatus: 'M',
            path: 'src/copied.ts',
            originalPath: 'src/source.ts',
        },
    ]);
    assert.equal('originalPath' in parsed[0]!, false);
});

test('parseGitStatus throws validation GitError on malformed records', () => {
    assert.throws(
        () => parseGitStatus('bad\0'),
        (err: unknown) => err instanceof GitError && err.kind === 'validation',
    );

    assert.throws(
        () => parseGitStatus('R  src/new.ts\0'),
        (err: unknown) => err instanceof GitError && err.kind === 'validation',
    );
});
