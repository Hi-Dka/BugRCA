import assert from 'node:assert/strict';
import test from 'node:test';
import {
    StorageClient,
    StorageError,
    type StorageMigration,
    asRecord,
    parseString,
} from '@bugrca/shared';

test('StorageClient.migrate applies ordered migrations, updates PRAGMA user_version, and is idempotent', () => {
    const store = new StorageClient({ dbPath: ':memory:' });
    try {
        assert.equal(store.getUserVersion(), 0);

        const migrationsV1: readonly StorageMigration[] = [
            {
                version: 1,
                name: 'create-items',
                up(db) {
                    db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);`);
                },
            },
        ];

        const first = store.migrate(migrationsV1);
        assert.deepEqual(first, {
            previousVersion: 0,
            currentVersion: 1,
            appliedVersions: [1],
        });
        assert.equal(store.getUserVersion(), 1);

        // Re-running with the same migrations is a no-op
        const second = store.migrate(migrationsV1);
        assert.deepEqual(second, {
            previousVersion: 1,
            currentVersion: 1,
            appliedVersions: [],
        });

        // Incremental upgrade applies only v2
        const migrationsV2: readonly StorageMigration[] = [
            ...migrationsV1,
            {
                version: 2,
                name: 'add-note-column',
                up(db) {
                    db.exec(`ALTER TABLE items ADD COLUMN note TEXT;`);
                },
            },
        ];

        const third = store.migrate(migrationsV2);
        assert.deepEqual(third, {
            previousVersion: 1,
            currentVersion: 2,
            appliedVersions: [2],
        });
        assert.equal(store.getUserVersion(), 2);

        store.insert('items', { id: 1, name: 'alpha', note: 'hello' });
        const rows = store.query('items', (raw, p) => {
            const rec = asRecord(raw, p);
            return {
                name: parseString(rec['name'], `${p}.name`),
                note: parseString(rec['note'], `${p}.note`),
            };
        });
        assert.deepEqual(rows, [{ name: 'alpha', note: 'hello' }]);
    } finally {
        store.close();
    }
});

test('StorageClient.migrate rolls back user_version on failure and rejects schema downgrades', () => {
    const store = new StorageClient({ dbPath: ':memory:' });
    try {
        const v1: StorageMigration = {
            version: 1,
            name: 'create-items',
            up(db) {
                db.exec(`CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL);`);
            },
        };
        store.migrate([v1]);
        assert.equal(store.getUserVersion(), 1);

        // Failing migration v2 must roll back both DDL/DML and user_version
        assert.throws(
            () =>
                store.migrate([
                    v1,
                    {
                        version: 2,
                        name: 'broken-migration',
                        up(db) {
                            db.insert('items', { id: 1, name: 'should-rollback' });
                            db.exec(`THIS IS INVALID SQL;`);
                        },
                    },
                ]),
            (err: unknown) => err instanceof StorageError,
        );
        assert.equal(store.getUserVersion(), 1);
        assert.equal(
            store.querySql('SELECT * FROM items', (raw) => raw).length,
            0,
        );

        // Downgrade guard: newer DB version than known migrations throws StorageError
        store.exec('PRAGMA user_version = 5;');
        assert.throws(
            () => store.migrate([v1]),
            (err: unknown) =>
                err instanceof StorageError && err.message.includes('newer than supported'),
        );
    } finally {
        store.close();
    }
});
