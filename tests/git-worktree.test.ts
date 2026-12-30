import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
    GitError,
    addWorktree,
    deleteBranch,
    execGit,
    fetch,
    getCommonDir,
    getCurrentBranch,
    getHeadCommit,
    getRepoRoot,
    getStatus,
    isGitRepo,
    listRemotes,
    listWorktrees,
    pruneWorktrees,
    removeWorktree,
    resolveRef,
} from '@bugrca/client';

async function initTempRepo(baseDir: string, name = 'repo'): Promise<string> {
    const repoDir = path.join(baseDir, name);
    await mkdir(repoDir, { recursive: true });
    await execGit(['init', '-b', 'main'], { cwd: repoDir });
    await execGit(['config', 'user.name', 'BugRCA Test'], { cwd: repoDir });
    await execGit(['config', 'user.email', 'test@bugrca.local'], { cwd: repoDir });
    await writeFile(path.join(repoDir, 'README.md'), 'initial\n', 'utf8');
    await execGit(['add', 'README.md'], { cwd: repoDir });
    await execGit(['commit', '-m', 'initial commit'], { cwd: repoDir });
    return await realpath(repoDir);
}

test('inspection helpers resolve repo root, common dir, branch, head, and refs', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-git-inspect-'));
    try {
        const nonRepoDir = path.join(tmpRoot, 'not-a-repo');
        await mkdir(nonRepoDir, { recursive: true });
        assert.equal(await isGitRepo(nonRepoDir), false);
        await assert.rejects(
            () => getRepoRoot(nonRepoDir),
            (err: unknown) => err instanceof GitError && err.kind === 'not_git_repo',
        );

        const repoDir = await initTempRepo(tmpRoot);
        const subDir = path.join(repoDir, 'nested', 'dir');
        await mkdir(subDir, { recursive: true });

        assert.equal(await isGitRepo(repoDir), true);
        assert.equal(await isGitRepo(subDir), true);
        assert.equal(await getRepoRoot(subDir), repoDir);
        assert.equal(await getCommonDir(subDir), path.join(repoDir, '.git'));
        assert.equal(await getCurrentBranch(repoDir), 'main');

        const headSha = await getHeadCommit(repoDir);
        assert.match(headSha, /^[0-9a-f]{40}$/);
        assert.equal(await resolveRef(repoDir, 'main'), headSha);
        assert.equal(await resolveRef(repoDir, 'HEAD'), headSha);
        assert.equal(await resolveRef(repoDir, 'does-not-exist'), undefined);

        // Create annotated tag and verify resolveRef resolves to the commit SHA
        await execGit(['tag', '-a', 'v1.0.0', '-m', 'release'], { cwd: repoDir });
        assert.equal(await resolveRef(repoDir, 'v1.0.0'), headSha);

        // Detached HEAD returns undefined for branch while preserving HEAD commit
        await execGit(['checkout', '--detach', headSha], { cwd: repoDir });
        assert.equal(await getCurrentBranch(repoDir), undefined);
        assert.equal(await getHeadCommit(repoDir), headSha);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('getStatus returns clean list and parses spaced and renamed paths accurately', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-git-status-'));
    try {
        const repoDir = await initTempRepo(tmpRoot);
        assert.deepEqual(await getStatus(repoDir), []);

        const origFile = path.join(repoDir, 'file with spaces.txt');
        await writeFile(origFile, 'hello\n', 'utf8');
        await execGit(['add', 'file with spaces.txt'], { cwd: repoDir });
        await execGit(['commit', '-m', 'add spaced file'], { cwd: repoDir });

        // Rename tracked spaced file and stage it, modify README, add untracked spaced file
        const renamedFile = path.join(repoDir, 'renamed file.txt');
        await rename(origFile, renamedFile);
        await execGit(['add', '-A'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), 'dirty edit\n', 'utf8');
        await writeFile(path.join(repoDir, 'untracked item.log'), 'log\n', 'utf8');

        const status = await getStatus(repoDir);
        assert.deepEqual(status, [
            {
                indexStatus: ' ',
                worktreeStatus: 'M',
                path: 'README.md',
            },
            {
                indexStatus: 'R',
                worktreeStatus: ' ',
                path: 'renamed file.txt',
                originalPath: 'file with spaces.txt',
            },
            {
                indexStatus: '?',
                worktreeStatus: '?',
                path: 'untracked item.log',
            },
        ]);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('fetch updates remote refs without modifying foreground branch or dirty working tree', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-git-fetch-'));
    try {
        const bareOrigin = path.join(tmpRoot, 'origin.git');
        await mkdir(bareOrigin, { recursive: true });
        await execGit(['init', '--bare', '-b', 'main'], { cwd: bareOrigin });

        // Seed upstream from a separate contributor clone
        const seeder = await initTempRepo(tmpRoot, 'seeder');
        await execGit(['remote', 'add', 'origin', bareOrigin], { cwd: seeder });
        await execGit(['push', '-u', 'origin', 'main'], { cwd: seeder });

        // Foreground clone checked out to a dirty WIP branch
        const foreground = path.join(tmpRoot, 'foreground');
        await execGit(['clone', bareOrigin, foreground], { cwd: tmpRoot });
        await execGit(['config', 'user.name', 'Foreground User'], { cwd: foreground });
        await execGit(['config', 'user.email', 'fg@bugrca.local'], { cwd: foreground });
        await execGit(['checkout', '-b', 'feat/wip'], { cwd: foreground });
        await writeFile(path.join(foreground, 'README.md'), 'local dirty edit\n', 'utf8');
        const fgHeadBefore = await getHeadCommit(foreground);

        // Push a new commit upstream
        await writeFile(path.join(seeder, 'upstream.txt'), 'new upstream commit\n', 'utf8');
        await execGit(['add', 'upstream.txt'], { cwd: seeder });
        await execGit(['commit', '-m', 'upstream update'], { cwd: seeder });
        await execGit(['push', 'origin', 'main'], { cwd: seeder });
        const upstreamHead = await getHeadCommit(seeder);

        assert.notEqual(await resolveRef(foreground, 'origin/main'), upstreamHead);

        await fetch(foreground, { remote: 'origin', prune: true });

        assert.equal(await resolveRef(foreground, 'origin/main'), upstreamHead);
        assert.equal(await getCurrentBranch(foreground), 'feat/wip');
        assert.equal(await getHeadCommit(foreground), fgHeadBefore);
        const fgStatus = await getStatus(foreground);
        assert.deepEqual(fgStatus, [
            { indexStatus: ' ', worktreeStatus: 'M', path: 'README.md' },
        ]);

        await assert.rejects(
            () => fetch(foreground, { refspecs: ['main'] }),
            (err: unknown) => err instanceof GitError && err.kind === 'validation',
        );
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('addWorktree creates isolated worktree without affecting dirty foreground and lists worktrees', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-git-wt-add-'));
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const firstCommit = await getHeadCommit(repoDir);

        await writeFile(path.join(repoDir, 'second.txt'), 'v2\n', 'utf8');
        await execGit(['add', 'second.txt'], { cwd: repoDir });
        await execGit(['commit', '-m', 'second commit'], { cwd: repoDir });
        const secondCommit = await getHeadCommit(repoDir);

        // Put foreground on a WIP branch with staged, unstaged, and untracked changes
        await execGit(['checkout', '-b', 'feat/foreground'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'README.md'), 'foreground dirty\n', 'utf8');
        await writeFile(path.join(repoDir, 'staged.txt'), 'staged\n', 'utf8');
        await execGit(['add', 'staged.txt'], { cwd: repoDir });
        await writeFile(path.join(repoDir, 'scratch.txt'), 'untracked\n', 'utf8');
        const fgStatusBefore = await getStatus(repoDir);

        const wtPath = path.join(tmpRoot, 'worktrees', 'rca bug 101');
        const created = await addWorktree(repoDir, {
            path: wtPath,
            branch: 'rca/bug-101',
            startPoint: firstCommit,
        });

        assert.equal(created.path, await realpath(wtPath));
        assert.equal(created.branch, 'rca/bug-101');
        assert.equal(created.head, firstCommit);
        assert.equal(created.isDetached, false);

        // Foreground state must remain completely untouched
        assert.equal(await getCurrentBranch(repoDir), 'feat/foreground');
        assert.equal(await getHeadCommit(repoDir), secondCommit);
        assert.deepEqual(await getStatus(repoDir), fgStatusBefore);

        // Worktree is clean and bound to the same common git dir
        assert.deepEqual(await getStatus(created.path), []);
        assert.equal(await getCommonDir(created.path), path.join(repoDir, '.git'));
        assert.equal(await getCurrentBranch(created.path), 'rca/bug-101');
        assert.equal(await getHeadCommit(created.path), firstCommit);

        // Detached worktree mode creates no local branch
        const detachedPath = path.join(tmpRoot, 'worktrees', 'detached-wt');
        const detached = await addWorktree(repoDir, {
            path: detachedPath,
            branchMode: 'detach',
            startPoint: secondCommit,
        });
        assert.equal(detached.isDetached, true);
        assert.equal(detached.branch, undefined);
        assert.equal(detached.head, secondCommit);

        const allWorktrees = await listWorktrees(repoDir);
        assert.equal(allWorktrees.length, 3);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('addWorktree enforces reset (-B), create (-b), existing, branch_checked_out, and worktree_exists', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-git-wt-conflicts-'));
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const firstCommit = await getHeadCommit(repoDir);

        await writeFile(path.join(repoDir, 'next.txt'), 'next\n', 'utf8');
        await execGit(['add', 'next.txt'], { cwd: repoDir });
        await execGit(['commit', '-m', 'second commit'], { cwd: repoDir });
        const secondCommit = await getHeadCommit(repoDir);

        // Create an unattached branch pointing to firstCommit
        await execGit(['branch', 'rca/reusable', firstCommit], { cwd: repoDir });

        // Strict 'create' mode (-b) rejects existing branch
        const strictWt = path.join(tmpRoot, 'wt-strict');
        await assert.rejects(
            () =>
                addWorktree(repoDir, {
                    path: strictWt,
                    branch: 'rca/reusable',
                    branchMode: 'create',
                    startPoint: secondCommit,
                }),
            (err: unknown) => err instanceof GitError && err.kind === 'branch_exists',
        );
        assert.equal(await resolveRef(repoDir, 'rca/reusable'), firstCommit);

        // Default 'reset' mode (-B) force-resets existing unattached branch to secondCommit
        const resetWt = path.join(tmpRoot, 'wt-reset');
        const resetInfo = await addWorktree(repoDir, {
            path: resetWt,
            branch: 'rca/reusable',
            startPoint: secondCommit,
        });
        assert.equal(resetInfo.branch, 'rca/reusable');
        assert.equal(resetInfo.head, secondCommit);

        // 'existing' mode checks out an unattached branch without startPoint
        await execGit(['branch', 'rca/existing-only', firstCommit], { cwd: repoDir });
        const existingWt = path.join(tmpRoot, 'wt-existing');
        const existingInfo = await addWorktree(repoDir, {
            path: existingWt,
            branch: 'rca/existing-only',
            branchMode: 'existing',
        });
        assert.equal(existingInfo.branch, 'rca/existing-only');
        assert.equal(existingInfo.head, firstCommit);

        // Reject branch already checked out in foreground ('main')
        await assert.rejects(
            () =>
                addWorktree(repoDir, {
                    path: path.join(tmpRoot, 'wt-fg-conflict'),
                    branch: 'main',
                }),
            (err: unknown) => err instanceof GitError && err.kind === 'branch_checked_out',
        );

        // Reject branch already checked out in another linked worktree ('rca/reusable')
        await assert.rejects(
            () =>
                addWorktree(repoDir, {
                    path: path.join(tmpRoot, 'wt-linked-conflict'),
                    branch: 'rca/reusable',
                }),
            (err: unknown) => err instanceof GitError && err.kind === 'branch_checked_out',
        );

        // Reject existing destination directory
        const nonEmptyDir = path.join(tmpRoot, 'already-exists-dir');
        await mkdir(nonEmptyDir, { recursive: true });
        await writeFile(path.join(nonEmptyDir, 'file.txt'), 'occupied\n', 'utf8');
        await assert.rejects(
            () =>
                addWorktree(repoDir, {
                    path: nonEmptyDir,
                    branch: 'rca/new-branch',
                }),
            (err: unknown) => err instanceof GitError && err.kind === 'worktree_exists',
        );

        // Parameter validation checks
        await assert.rejects(
            () => addWorktree(repoDir, { path: 'relative/wt', branch: 'rca/x' }),
            (err: unknown) => err instanceof GitError && err.kind === 'validation',
        );
        await assert.rejects(
            () => addWorktree(repoDir, { path: path.join(tmpRoot, 'wt-no-branch') }),
            (err: unknown) => err instanceof GitError && err.kind === 'validation',
        );
        await assert.rejects(
            () =>
                addWorktree(repoDir, {
                    path: path.join(tmpRoot, 'wt-bad-detach'),
                    branch: 'rca/bad',
                    branchMode: 'detach',
                }),
            (err: unknown) => err instanceof GitError && err.kind === 'validation',
        );
        await assert.rejects(
            () =>
                addWorktree(repoDir, {
                    path: path.join(tmpRoot, 'wt-bad-existing'),
                    branch: 'rca/existing-only',
                    branchMode: 'existing',
                    startPoint: secondCommit,
                }),
            (err: unknown) => err instanceof GitError && err.kind === 'validation',
        );
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('removeWorktree preserves branch, supports force on dirty worktrees, pruneWorktrees cleans stale metadata, and deleteBranch deletes explicitly', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-git-wt-cleanup-'));
    try {
        const repoDir = await initTempRepo(tmpRoot);
        const baseSha = await getHeadCommit(repoDir);

        // 1. Clean worktree removal preserves branch (including new commits made in the worktree)
        const cleanWtPath = path.join(tmpRoot, 'wt-clean');
        const cleanWt = await addWorktree(repoDir, {
            path: cleanWtPath,
            branch: 'rca/bug-clean',
        });
        await writeFile(path.join(cleanWt.path, 'analysis.md'), 'root cause\n', 'utf8');
        await execGit(['add', 'analysis.md'], { cwd: cleanWt.path });
        await execGit(['commit', '-m', 'record analysis'], { cwd: cleanWt.path });
        const analysisSha = await getHeadCommit(cleanWt.path);

        await removeWorktree(repoDir, cleanWt.path);
        await assert.rejects(() => access(cleanWt.path));
        assert.equal(await resolveRef(repoDir, 'rca/bug-clean'), analysisSha);
        assert.equal((await listWorktrees(repoDir)).length, 1);

        // 2. Dirty worktree refuses non-force removal, succeeds with force: true, and preserves branch
        const dirtyWtPath = path.join(tmpRoot, 'wt-dirty');
        const dirtyWt = await addWorktree(repoDir, {
            path: dirtyWtPath,
            branch: 'rca/bug-dirty',
            startPoint: baseSha,
        });
        await writeFile(path.join(dirtyWt.path, 'temp-artifact.log'), 'temp\n', 'utf8');

        await assert.rejects(
            () => removeWorktree(repoDir, dirtyWt.path),
            (err: unknown) => err instanceof GitError && err.kind === 'command_failed',
        );
        await removeWorktree(repoDir, dirtyWt.path, { force: true });
        await assert.rejects(() => access(dirtyWt.path));
        assert.equal(await resolveRef(repoDir, 'rca/bug-dirty'), baseSha);

        // 3. pruneWorktrees cleans up externally deleted worktree registrations
        const staleWtPath = path.join(tmpRoot, 'wt-stale');
        const staleWt = await addWorktree(repoDir, {
            path: staleWtPath,
            branch: 'rca/bug-stale',
        });
        await rm(staleWt.path, { recursive: true, force: true });
        const beforePrune = await listWorktrees(repoDir);
        assert.equal(beforePrune.some((wt) => wt.isPrunable), true);

        await pruneWorktrees(repoDir);
        const afterPrune = await listWorktrees(repoDir);
        assert.equal(afterPrune.length, 1);

        // 4. deleteBranch deletes explicitly (-d requires merged, -D deletes unmerged), and guards checked-out branches
        await assert.rejects(
            () => deleteBranch(repoDir, 'main'),
            (err: unknown) => err instanceof GitError && err.kind === 'branch_checked_out',
        );
        await assert.rejects(
            () => deleteBranch(repoDir, 'rca/bug-clean'),
            (err: unknown) => err instanceof GitError && err.kind === 'command_failed',
        );
        await deleteBranch(repoDir, 'rca/bug-clean', { force: true });
        assert.equal(await resolveRef(repoDir, 'rca/bug-clean'), undefined);

        await deleteBranch(repoDir, 'rca/bug-dirty');
        assert.equal(await resolveRef(repoDir, 'rca/bug-dirty'), undefined);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('listRemotes lists configured remote names and targeted branch fetch updates origin/main', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-git-remotes-'));
    try {
        const bareOrigin = path.join(tmpRoot, 'origin.git');
        await mkdir(bareOrigin, { recursive: true });
        await execGit(['init', '--bare', '-b', 'main'], { cwd: bareOrigin });

        const seeder = await initTempRepo(tmpRoot, 'seeder');
        assert.deepEqual(await listRemotes(seeder), []);

        await execGit(['remote', 'add', 'origin', bareOrigin], { cwd: seeder });
        await execGit(['push', '-u', 'origin', 'main'], { cwd: seeder });
        assert.deepEqual(await listRemotes(seeder), ['origin']);

        const foreground = path.join(tmpRoot, 'foreground');
        await execGit(['clone', bareOrigin, foreground], { cwd: tmpRoot });
        assert.deepEqual(await listRemotes(foreground), ['origin']);

        await writeFile(path.join(seeder, 'latest.txt'), 'upstream-v2\n', 'utf8');
        await execGit(['add', 'latest.txt'], { cwd: seeder });
        await execGit(['commit', '-m', 'upstream v2'], { cwd: seeder });
        await execGit(['push', 'origin', 'main'], { cwd: seeder });
        const v2Sha = await getHeadCommit(seeder);

        assert.notEqual(await resolveRef(foreground, 'origin/main'), v2Sha);
        await fetch(foreground, { remote: 'origin', refspecs: ['main'] });
        assert.equal(await resolveRef(foreground, 'origin/main'), v2Sha);
    } finally {
        await rm(tmpRoot, { recursive: true, force: true });
    }
});
