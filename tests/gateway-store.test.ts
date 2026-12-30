import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
    GatewayStore,
    generateRandomPassword,
    hashGatewayPassword,
    verifyGatewayPassword,
} from '@bugrca/gateway';

test('GatewayStore hashes passwords with scrypt salts, drops legacy onboarding tables, and manages user lifecycle', async () => {
    const tmpRoot = await mkdtemp(path.join(os.tmpdir(), 'bugrca-gw-store-'));
    const dbPath = path.join(tmpRoot, 'gateway.sqlite');

    // Pre-populate legacy SQLite file with dropped external-onboarding tables plus an existing user.
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
        CREATE TABLE registration_requests (id INTEGER PRIMARY KEY, email TEXT);
        INSERT INTO registration_requests (id, email) VALUES (1, 'old@ext.com');
        CREATE TABLE feishu_visitors (open_id TEXT PRIMARY KEY);
        INSERT INTO feishu_visitors (open_id) VALUES ('ou_legacy_visitor');
        CREATE TABLE gateway_users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            email TEXT NOT NULL UNIQUE,
            password_hash TEXT NOT NULL,
            feishu_open_id TEXT UNIQUE,
            feishu_user_id TEXT,
            role TEXT NOT NULL DEFAULT 'user',
            status TEXT NOT NULL DEFAULT 'enabled',
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
    `);
    legacyDb
        .prepare(
            `INSERT INTO gateway_users (email, password_hash, feishu_open_id, role, status, created_at, updated_at)
             VALUES (?, ?, ?, 'user', 'enabled', '2026-12-18T00:00:00.000Z', '2026-12-18T00:00:00.000Z')`,
        )
        .run('legacy@company.com', hashGatewayPassword('LegacyPw!1'), 'ou_legacy_emp');
    legacyDb.close();

    const store = new GatewayStore({ dbPath });
    try {
        assert.equal(store.getUserVersion(), 1);
        // Legacy tables dropped cleanly while existing gateway_users preserved
        const remainingTables = store.querySql(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('registration_requests', 'feishu_visitors')`,
            (row) => row,
        );
        assert.equal(remainingTables.length, 0);
        assert.ok(store.authenticateUser('legacy@company.com', 'LegacyPw!1'));

        // scrypt salted hashes never store plaintext and authenticate properly
        const generated = generateRandomPassword();
        assert.ok(generated.length >= 10);
        const hash1 = hashGatewayPassword('TopSecret#123');
        const hash2 = hashGatewayPassword('TopSecret#123');
        assert.notEqual(hash1, hash2);
        assert.ok(hash1.startsWith('scrypt$'));
        assert.doesNotMatch(hash1, /TopSecret#123/);
        assert.equal(verifyGatewayPassword('TopSecret#123', hash1), true);
        assert.equal(verifyGatewayPassword('WrongPass', hash1), false);

        const admin = store.createUser({
            email: ' Admin@Company.com ',
            password: 'AdminPass!1',
            feishuOpenId: 'ou_admin',
            role: 'admin',
        });
        assert.equal(admin.email, 'admin@company.com');
        assert.equal(store.authenticateUser('admin@company.com', 'AdminPass!1')?.id, admin.id);
        assert.equal(store.authenticateUser('admin@company.com', 'wrong'), undefined);

        // Disable rejects auth; enable restores auth; password reset updates hash
        store.setUserStatus('admin@company.com', 'disabled');
        assert.equal(store.authenticateUser('admin@company.com', 'AdminPass!1'), undefined);
        store.setUserStatus('admin@company.com', 'enabled');
        store.updateUserPassword('admin@company.com', 'NewAdmin!2');
        assert.equal(store.authenticateUser('admin@company.com', 'AdminPass!1'), undefined);
        assert.equal(store.authenticateUser('admin@company.com', 'NewAdmin!2')?.id, admin.id);
    } finally {
        store.close();
        await rm(tmpRoot, { recursive: true, force: true });
    }
});

test('GatewayStore claim_tokens enforce TTL, maxUses=2, atomic open_id lock, group exclusivity, members, and outbound attribution', () => {
    const store = new GatewayStore({ dbPath: ':memory:' });
    try {
        store.createUser({ email: 'alice@company.com', password: 'pw1' });
        store.createUser({ email: 'bob@company.com', password: 'pw2', feishuOpenId: 'ou_bob' });

        const baseMs = Date.parse('2026-12-18T12:00:00.000Z');
        const token = store.createClaimToken({
            email: 'alice@company.com',
            ttlMs: 1800_000,
            maxUses: 2,
            createdBy: 'ou_admin',
            nowMs: baseMs,
        });

        // 1. First claim succeeds -> binds oc_proj_a owner to ou_alice and locks token to ou_alice
        const claim1 = store.redeemClaimToken({
            token: token.token,
            chatId: 'oc_proj_a',
            openId: 'ou_alice',
            userId: 'u_alice',
            displayName: 'Alice',
            nowMs: baseMs + 10_000,
        });
        assert.equal(claim1.ok, true);
        if (!claim1.ok) throw new Error('expected claim1');
        assert.equal(claim1.remainingUses, 1);
        assert.equal(claim1.binding.ownerOpenId, 'ou_alice');
        assert.equal(store.getUserByEmail('alice@company.com')?.feishuOpenId, 'ou_alice');
        assert.equal(store.getGroupMemberRole('oc_proj_a', 'ou_alice'), 'owner');

        // 2. Different openId attempting to hijack 2nd use is denied WITHOUT consuming remaining use
        const mismatchClaim = store.redeemClaimToken({
            token: token.token,
            chatId: 'oc_proj_b',
            openId: 'ou_intruder',
            nowMs: baseMs + 20_000,
        });
        assert.equal(mismatchClaim.ok, false);
        if (!mismatchClaim.ok) {
            assert.equal(mismatchClaim.reason, 'open_id_mismatch');
        }
        assert.equal(store.getClaimToken(token.token)?.usedCount, 1);

        // 3. Same user claims 2nd group oc_proj_b -> exhausts maxUses=2
        const claim2 = store.redeemClaimToken({
            token: token.token,
            chatId: 'oc_proj_b',
            openId: 'ou_alice',
            nowMs: baseMs + 30_000,
        });
        assert.equal(claim2.ok, true);
        if (!claim2.ok) throw new Error('expected claim2');
        assert.equal(claim2.remainingUses, 0);

        // 4. 3rd group claim fails as exhausted
        const claim3 = store.redeemClaimToken({
            token: token.token,
            chatId: 'oc_proj_c',
            openId: 'ou_alice',
            nowMs: baseMs + 40_000,
        });
        assert.equal(claim3.ok, false);
        if (!claim3.ok) {
            assert.equal(claim3.reason, 'exhausted');
        }

        // 5. Expired token fails without consuming uses
        const expToken = store.createClaimToken({
            email: 'alice@company.com',
            ttlMs: 60_000,
            maxUses: 2,
            createdBy: 'ou_admin',
            nowMs: baseMs,
        });
        const expiredRes = store.redeemClaimToken({
            token: expToken.token,
            chatId: 'oc_proj_c',
            openId: 'ou_alice',
            nowMs: baseMs + 60_001,
        });
        assert.equal(expiredRes.ok, false);
        if (!expiredRes.ok) {
            assert.equal(expiredRes.reason, 'expired');
        }

        // 6. Another user cannot overwrite an already-bound group until super-admin unbinds it
        const bobToken = store.createClaimToken({
            email: 'bob@company.com',
            ttlMs: 600_000,
            createdBy: 'ou_admin',
            nowMs: baseMs,
        });
        const hijackRes = store.redeemClaimToken({
            token: bobToken.token,
            chatId: 'oc_proj_a',
            openId: 'ou_bob',
            nowMs: baseMs + 50_000,
        });
        assert.equal(hijackRes.ok, false);
        if (!hijackRes.ok) {
            assert.equal(hijackRes.reason, 'group_already_bound');
            assert.equal(hijackRes.existingEmail, 'alice@company.com');
        }

        // 7. Member management (collaborator add/remove/list, owner protected)
        const addCollab = store.addGroupMember({
            chatId: 'oc_proj_a',
            openId: 'ou_collab_1',
            displayName: 'Collab One',
            addedByOpenId: 'ou_alice',
        });
        assert.equal(addCollab.ok, true);
        assert.equal(store.getGroupMemberRole('oc_proj_a', 'ou_collab_1'), 'collaborator');
        assert.equal(store.listGroupMembers('oc_proj_a').map((m) => m.role).join(','), 'owner,collaborator');

        const rmOwner = store.removeGroupMember('oc_proj_a', 'ou_alice');
        assert.equal(rmOwner.ok, false);
        if (!rmOwner.ok) {
            assert.equal(rmOwner.reason, 'cannot_remove_owner');
        }
        assert.equal(store.removeGroupMember('oc_proj_a', 'ou_collab_1').ok, true);
        assert.equal(store.getGroupMemberRole('oc_proj_a', 'ou_collab_1'), undefined);

        // Unbinding frees group so Bob can claim it cleanly
        assert.equal(store.unbindGroup('oc_proj_a'), true);
        assert.equal(store.getGroupBinding('oc_proj_a'), undefined);
        const bobReclaim = store.redeemClaimToken({
            token: bobToken.token,
            chatId: 'oc_proj_a',
            openId: 'ou_bob',
            nowMs: baseMs + 60_000,
        });
        assert.equal(bobReclaim.ok, true);

        // 8. Outbound message attribution by messageId / rootId / threadId
        store.recordOutboundMessage({
            messageId: 'om_bot_1',
            rootId: 'om_root_1',
            threadId: 'omt_1',
            chatId: 'oc_proj_b',
            email: 'alice@company.com',
            clientId: 'client_b',
            source: 'client',
        });
        assert.equal(store.findOutboundMessage('om_bot_1')?.clientId, 'client_b');
        assert.equal(store.findOutboundMessageForReply({ parentId: 'om_bot_1' })?.email, 'alice@company.com');
        assert.equal(store.findOutboundMessageForReply({ rootId: 'om_root_1' })?.clientId, 'client_b');
        assert.equal(store.findOutboundMessageForReply({ threadId: 'omt_1' })?.source, 'client');
        assert.equal(store.findOutboundMessageForReply({ parentId: 'om_unrelated' }), undefined);
    } finally {
        store.close();
    }
});
