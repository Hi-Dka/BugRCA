import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { GitError, classifyGitStderr } from '../packages/client/src/git/error';
import { execGit } from '../packages/client/src/git/git';

test('classifyGitStderr classifies common LC_ALL=C Git error messages', () => {
    assert.equal(
        classifyGitStderr('fatal: not a git repository (or any of the parent directories): .git'),
        'not_git_repo',
    );
    assert.equal(
        classifyGitStderr("fatal: 'main' is already checked out at '/tmp/repo'"),
        'branch_checked_out',
    );
    assert.equal(
        classifyGitStderr("fatal: 'feature/x' is already used by worktree at '/tmp/wt'"),
        'branch_checked_out',
    );
    assert.equal(
        classifyGitStderr("fatal: cannot delete branch 'main' used by worktree at '/tmp/repo'"),
        'branch_checked_out',
    );
    assert.equal(
        classifyGitStderr("fatal: a branch named 'rca/bug-1' already exists", ['worktree', 'add']),
        'branch_exists',
    );
    assert.equal(
        classifyGitStderr("fatal: '/tmp/wt-1' already exists", ['worktree', 'add']),
        'worktree_exists',
    );
    assert.equal(
        classifyGitStderr(
            "fatal: '/tmp/wt-1' is a missing but already registered worktree; use 'add -f'",
            ['worktree', 'add'],
        ),
        'worktree_exists',
    );
    assert.equal(
        classifyGitStderr("fatal: 'nonexistent-ref' is not a valid object name"),
        'not_found',
    );
    assert.equal(classifyGitStderr('fatal: something unexpected happened'), 'command_failed');
});

test('GitError factory methods populate metadata and preserve rawError cause', () => {
    const raw = new Error('ENOENT');
    const spawnErr = GitError.spawn('missing-git', ['status'], '/tmp', raw);
    assert.equal(spawnErr.name, 'GitError');
    assert.equal(spawnErr.kind, 'spawn');
    assert.equal(spawnErr.cause, raw);
    assert.deepEqual(spawnErr.args, ['status']);
    assert.equal(spawnErr.cwd, '/tmp');

    const failErr = GitError.fromExecFailure({
        exitCode: 128,
        stderr: "fatal: 'main' is already checked out at '/tmp/repo'\n",
        args: ['worktree', 'add', '-B', 'main', '/tmp/wt'],
        cwd: '/tmp/repo',
    });
    assert.equal(failErr.kind, 'branch_checked_out');
    assert.equal(failErr.exitCode, 128);
    assert.match(failErr.message, /already checked out/);
});

test('execGit validates args, cwd, command, and numeric options', async () => {
    await assert.rejects(
        () => execGit([], { cwd: process.cwd() }),
        (err: unknown) => err instanceof GitError && err.kind === 'validation',
    );

    await assert.rejects(
        () => execGit(['   '], { cwd: process.cwd() }),
        (err: unknown) => err instanceof GitError && err.kind === 'validation',
    );

    await assert.rejects(
        () => execGit(['--version'], { cwd: 'relative/path' }),
        (err: unknown) => err instanceof GitError && err.kind === 'validation',
    );

    await assert.rejects(
        () => execGit(['--version'], { cwd: '/tmp/definitely-missing-bugrca-dir-xyz' }),
        (err: unknown) =>
            err instanceof GitError &&
            err.kind === 'validation' &&
            err.message.includes('does not exist'),
    );

    await assert.rejects(
        () => execGit(['--version'], { cwd: process.cwd(), command: '   ' }),
        (err: unknown) => err instanceof GitError && err.kind === 'validation',
    );

    await assert.rejects(
        () => execGit(['--version'], { cwd: process.cwd(), timeoutMs: Number.NaN }),
        (err: unknown) => err instanceof GitError && err.kind === 'validation',
    );

    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'bugrca-git-file-'));
    try {
        const filePath = path.join(tempDir, 'not-a-dir');
        await writeFile(filePath, 'hello', 'utf8');
        await assert.rejects(
            () => execGit(['--version'], { cwd: filePath }),
            (err: unknown) =>
                err instanceof GitError &&
                err.kind === 'validation' &&
                err.message.includes('not a directory'),
        );
    } finally {
        await rm(tempDir, { recursive: true, force: true });
    }
});

test('execGit executes git commands without shell and sets GIT_TERMINAL_PROMPT=0 and LC_ALL=C', async () => {
    const versionRes = await execGit(['--version'], { cwd: process.cwd() });
    assert.equal(versionRes.exitCode, 0);
    assert.match(versionRes.stdout, /^git version /);

    const envScript =
        'process.stdout.write(JSON.stringify({ prompt: process.env.GIT_TERMINAL_PROMPT, lc: process.env.LC_ALL, custom: process.env.BUGRCA_TEST_FLAG }))';
    const defaultEnvRes = await execGit(['-e', envScript], {
        cwd: process.cwd(),
        command: process.execPath,
    });
    assert.deepEqual(JSON.parse(defaultEnvRes.stdout), {
        prompt: '0',
        lc: 'C',
    });

    const overrideEnvRes = await execGit(['-e', envScript], {
        cwd: process.cwd(),
        command: process.execPath,
        env: {
            GIT_TERMINAL_PROMPT: '1',
            LC_ALL: undefined,
            BUGRCA_TEST_FLAG: 'yes',
        },
    });
    assert.deepEqual(JSON.parse(overrideEnvRes.stdout), {
        prompt: '1',
        custom: 'yes',
    });
});

test('execGit reports spawn errors, timeouts, and AbortSignal cancellations', async () => {
    await assert.rejects(
        () =>
            execGit(['--version'], {
                cwd: process.cwd(),
                command: 'definitely-nonexistent-git-binary-bugrca',
            }),
        (err: unknown) => err instanceof GitError && err.kind === 'spawn',
    );

    await assert.rejects(
        () =>
            execGit(['-e', 'setTimeout(() => {}, 5000)'], {
                cwd: process.cwd(),
                command: process.execPath,
                timeoutMs: 50,
            }),
        (err: unknown) => err instanceof GitError && err.kind === 'timeout',
    );

    const preAborted = new AbortController();
    preAborted.abort();
    await assert.rejects(
        () =>
            execGit(['--version'], {
                cwd: process.cwd(),
                signal: preAborted.signal,
            }),
        (err: unknown) => err instanceof GitError && err.kind === 'aborted',
    );

    const inFlightController = new AbortController();
    setTimeout(() => inFlightController.abort(), 40);
    await assert.rejects(
        () =>
            execGit(['-e', 'setTimeout(() => {}, 5000)'], {
                cwd: process.cwd(),
                command: process.execPath,
                signal: inFlightController.signal,
                timeoutMs: 5000,
            }),
        (err: unknown) => err instanceof GitError && err.kind === 'aborted',
    );
});
