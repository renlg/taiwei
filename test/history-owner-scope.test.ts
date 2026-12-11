import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { appendMessage, closeHistoryDatabases, searchMessages, upsertSession } from '../src/history/db.js';

// Regression guard for the owner_identity namespace bug:
// admin-written history rows must have owner_identity = NULL, so that a guest whose
// OAuth display name happens to be "admin" cannot match them via scoped search.
// A guest row is scoped to that guest's identity only.

test('admin history rows stay unscoped so a guest named admin cannot read them', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'taiwei-owner-scope-'));
  const previous = process.env.TAIWEI_HOME;
  process.env.TAIWEI_HOME = directory;
  try {
    // Admin row: owner_identity omitted => NULL.
    await upsertSession({ id: 'admin-row', title: 'Admin private note', source: 'delegate', ownerIdentity: undefined });
    await appendMessage({ sessionId: 'admin-row', role: 'user', content: 'admin secret private note', timestamp: Date.now() });
    // Guest row whose display name collides with the admin namespace.
    await upsertSession({ id: 'guest-row', title: 'Guest private note', source: 'gateway', ownerIdentity: 'admin' });
    await appendMessage({ sessionId: 'guest-row', role: 'user', content: 'guest secret private note', timestamp: Date.now() });

    // Guest 'admin' searches: must only see its own scoped row.
    const asGuest = await searchMessages('private note', 10, { ownerIdentity: 'admin' });
    assert.equal(asGuest.length, 1, 'guest must only see its own scoped row');
    assert.equal(asGuest[0]?.sessionId, 'guest-row');

    // Unscoped (admin) search sees everything, including the NULL admin row.
    const asAdmin = await searchMessages('private note', 10, undefined);
    assert.equal(asAdmin.length, 2, 'admin-wide search sees all rows');
    assert.ok(asAdmin.some((row) => row.sessionId === 'admin-row'));
  } finally {
    await closeHistoryDatabases();
    if (previous === undefined) delete process.env.TAIWEI_HOME; else process.env.TAIWEI_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  }
});
