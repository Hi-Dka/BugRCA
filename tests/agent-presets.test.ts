import assert from 'node:assert/strict';
import test from 'node:test';
import {
    AgentError,
    BUILTIN_AGENT_PRESETS,
    isBuiltinAgentProvider,
    resolveAgentConfig,
    type AgentConfig,
} from '@bugrca/client';

const TEST_CWD = '/tmp/bugrca-worktree';

test('BUILTIN_AGENT_PRESETS resolves opencode, agy, claude, and codex defaults', () => {
    const expected = [
        { provider: 'opencode', command: 'opencode', args: ['acp'] },
        { provider: 'agy', command: 'agy', args: ['acp'] },
        { provider: 'claude', command: 'claude-agent-acp', args: [] },
        { provider: 'codex', command: 'codex-acp', args: [] },
    ] as const;

    for (const entry of expected) {
        assert.equal(isBuiltinAgentProvider(entry.provider), true);
        assert.deepEqual(BUILTIN_AGENT_PRESETS[entry.provider], {
            command: entry.command,
            args: entry.args,
        });

        const resolved = resolveAgentConfig(
            { provider: entry.provider, cwd: TEST_CWD, timeoutMs: 30_000 },
            {},
        );
        assert.equal(resolved.provider, entry.provider);
        assert.equal(resolved.command, entry.command);
        assert.deepEqual(resolved.args, [...entry.args]);
        assert.equal(resolved.cwd, TEST_CWD);
        assert.equal(resolved.timeoutMs, 30_000);
    }

    assert.equal(isBuiltinAgentProvider('gemini'), false);
    assert.equal(isBuiltinAgentProvider('toString'), false);
});

test('explicit command and args override built-in presets (e.g. npx ACP bridge)', () => {
    const resolved = resolveAgentConfig(
        {
            provider: 'claude',
            cwd: TEST_CWD,
            command: 'npx',
            args: ['-y', '@agentclientprotocol/claude-agent-acp'],
            timeoutMs: 60_000,
        },
        {},
    );

    assert.equal(resolved.provider, 'claude');
    assert.equal(resolved.command, 'npx');
    assert.deepEqual(resolved.args, ['-y', '@agentclientprotocol/claude-agent-acp']);
});

test('custom ACP provider succeeds with explicit command and defaults args to []', () => {
    const resolved = resolveAgentConfig(
        {
            provider: '  custom-acp  ',
            cwd: TEST_CWD,
            command: '  /usr/local/bin/my-acp-agent  ',
            timeoutMs: 45_000,
        },
        {},
    );

    assert.equal(resolved.provider, 'custom-acp');
    assert.equal(resolved.command, '/usr/local/bin/my-acp-agent');
    assert.deepEqual(resolved.args, []);
});

test('custom ACP provider without explicit command is rejected', () => {
    assert.throws(
        () =>
            resolveAgentConfig(
                { provider: 'gemini', cwd: TEST_CWD, timeoutMs: 30_000 },
                {},
            ),
        (err: unknown) =>
            err instanceof AgentError &&
            err.kind === 'validation' &&
            /agent\.command is required for custom ACP provider 'gemini'/.test(err.message),
    );
});

test('resolveAgentConfig rejects invalid provider, command, and args values', () => {
    assert.throws(
        () =>
            resolveAgentConfig(
                { provider: '   ', cwd: TEST_CWD, command: 'my-bin', timeoutMs: 30_000 },
                {},
            ),
        (err: unknown) =>
            err instanceof AgentError &&
            err.kind === 'validation' &&
            /agent\.provider/.test(err.message),
    );

    assert.throws(
        () =>
            resolveAgentConfig(
                { provider: 'opencode', cwd: TEST_CWD, command: '   ', timeoutMs: 30_000 },
                {},
            ),
        (err: unknown) =>
            err instanceof AgentError &&
            err.kind === 'validation' &&
            /command must be a non-empty string/.test(err.message),
    );

    assert.throws(
        () =>
            resolveAgentConfig(
                {
                    provider: 'codex',
                    cwd: TEST_CWD,
                    args: ['--flag', 123] as unknown as string[],
                    timeoutMs: 30_000,
                } as AgentConfig,
                {},
            ),
        (err: unknown) =>
            err instanceof AgentError &&
            err.kind === 'validation' &&
            /args must only contain strings/.test(err.message),
    );
});

test('resolveAgentConfig does not auto-inject OPENCODE_CONFIG_CONTENT and merges env purely', () => {
    const resolvedOpenCode = resolveAgentConfig(
        {
            provider: 'opencode',
            cwd: TEST_CWD,
            timeoutMs: 30_000,
            env: {
                ANTHROPIC_API_KEY: 'sk-test',
                REMOVE_ME: undefined,
            },
        },
        {
            PATH: '/usr/bin',
            REMOVE_ME: 'inherited-secret',
        },
    );

    assert.equal('OPENCODE_CONFIG_CONTENT' in resolvedOpenCode.env, false);
    assert.equal(resolvedOpenCode.env['PATH'], '/usr/bin');
    assert.equal(resolvedOpenCode.env['ANTHROPIC_API_KEY'], 'sk-test');
    assert.equal('REMOVE_ME' in resolvedOpenCode.env, false);

    const explicitOpenCode = resolveAgentConfig(
        {
            provider: 'opencode',
            cwd: TEST_CWD,
            timeoutMs: 30_000,
            env: {
                OPENCODE_CONFIG_CONTENT: '{"model":"custom"}',
            },
        },
        {},
    );
    assert.equal(explicitOpenCode.env['OPENCODE_CONFIG_CONTENT'], '{"model":"custom"}');
});
