/**
 * Link registry test.
 *
 * The registry is the source of truth for an instance that makes a new link
 * on every session, so the two things that matter are checked here: a link
 * that is written can be read back, and writing again replaces it rather
 * than adding a second one.
 *
 * The database is mocked, so nothing is written to the real database.
 * Run with: npm run test:registry
 */

const assert = require('assert');
const dbPath = require.resolve('../modules/mongoDBApi');

// In-memory stand-in for the one collection the registry uses.
const rows = [];

const mockDb = {
    async readRow(filter, dbName, collection) {
        if (dbName === 'newHymnal' && collection === 'registry') {
            const found = rows.find((r) => r.key === filter.key);
            return { found: !!found, err: false, listing: found || null };
        }
        return { found: false, err: false, listing: null };
    },
    async readRows(filter, dbName, collection) {
        if (dbName === 'newHymnal' && collection === 'registry') {
            return { err: false, listings: rows.slice() };
        }
        return { err: false, listings: [] };
    },
    async updateRow2(filter, next, dbName, collection) {
        if (dbName === 'newHymnal' && collection === 'registry') {
            const i = rows.findIndex((r) => r.key === filter.key);
            if (i === -1) { rows.push(Object.assign({}, next)); }
            else { Object.assign(rows[i], next); }
        }
    },
    async deleteRow(filter, dbName, collection) {
        if (dbName === 'newHymnal' && collection === 'registry') {
            const i = rows.findIndex((r) => r.key === filter.key);
            if (i !== -1) { rows.splice(i, 1); }
        }
    }
};

require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
const linkRegistry = require('../modules/linkRegistry');

(async function run() {
    // An empty slot reads back empty rather than failing, so a caller can
    // tell "nothing stored yet" from "the server is broken".
    let entry = await linkRegistry.getEntry();
    assert.strictEqual(entry.key, 'current', 'the default slot is named current');
    assert.strictEqual(entry.value, '', 'an empty slot reads back empty');
    assert.strictEqual(entry.text, '');
    assert.strictEqual(entry.updatedAt, null);

    // A link that is written can be read back, and it is the source of truth.
    await linkRegistry.setEntry({
        value: 'https://nardopay.com/d/abc123?pay=1',
        text: 'the link for this session'
    });
    entry = await linkRegistry.getEntry();
    assert.strictEqual(entry.value, 'https://nardopay.com/d/abc123?pay=1', 'the link must read back as it was written');
    assert.strictEqual(entry.text, 'the link for this session', 'the text must read back as it was written');
    assert.ok(entry.updatedAt, 'the write must be dated');

    // The instance makes a new link on every session, so writing again must
    // replace the old link and not leave a second one behind.
    await linkRegistry.setEntry({
        value: 'https://nardopay.com/d/def456?pay=1',
        text: 'the next session'
    });
    entry = await linkRegistry.getEntry();
    assert.strictEqual(entry.value, 'https://nardopay.com/d/def456?pay=1', 'the newest link must be the one that reads back');
    assert.strictEqual(entry.text, 'the next session');
    assert.strictEqual(rows.length, 1, 'a second write must replace the first, not add to it');

    // Named slots sit side by side without overwriting each other.
    await linkRegistry.setEntry({ key: 'backup', value: 'https://nardopay.com/d/zzz999?pay=1', text: 'the one before' });
    entry = await linkRegistry.getEntry('current');
    assert.strictEqual(entry.value, 'https://nardopay.com/d/def456?pay=1', 'writing another slot must not disturb this one');
    entry = await linkRegistry.getEntry('backup');
    assert.strictEqual(entry.value, 'https://nardopay.com/d/zzz999?pay=1', 'the named slot must hold its own link');

    // The listing shows every slot that holds something.
    const all = await linkRegistry.listEntries();
    assert.strictEqual(all.length, 2, 'both slots must be listed');
    assert.deepStrictEqual(all.map((e) => e.key).sort(), ['backup', 'current']);

    // A key is cleaned up so a hostile key cannot reach the database.
    await linkRegistry.setEntry({ key: 'Weird Key!! ../x', value: 'v' });
    const cleaned = await linkRegistry.listEntries();
    assert.ok(cleaned.every((e) => /^[a-z0-9_-]+$/.test(e.key)), 'a key must be reduced to a safe name');

    // Emptying a slot removes it, and emptying one that is not there is not
    // an error.
    assert.strictEqual(await linkRegistry.clearEntry('backup'), true, 'the slot must report that it was emptied');
    assert.strictEqual(await linkRegistry.clearEntry('backup'), false, 'emptying it again must report there was nothing to do');
    entry = await linkRegistry.getEntry('current');
    assert.strictEqual(entry.value, 'https://nardopay.com/d/def456?pay=1', 'emptying one slot must leave the others alone');

    console.log('Link registry tests passed.');
})().catch((err) => {
    console.error('Link registry test FAILED:', err.message);
    console.error(err.stack);
    process.exit(1);
});
