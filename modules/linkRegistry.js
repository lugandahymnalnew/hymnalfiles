/**
 * Link Registry
 *
 * A tiny persistent store for one link and one piece of text, used as the
 * source of truth by an instance that creates a fresh link on every session.
 *
 * The instance writes the link it just made with a POST, and reads the
 * current one back with a GET. The stored copy is the answer, so the
 * instance does not have to keep the link in its own memory between calls.
 *
 * One document per named slot, in the collection "registry":
 *   { key, value, text, updatedAt, updatedBy }
 *
 * The key names the slot, so several things can be kept side by side
 * without overwriting each other. The default slot is "current".
 *
 * This is deliberately separate from the donation ledger. The donation
 * module keeps its own records and has its own rules about what counts
 * toward the goal; nothing here touches that.
 */

const db = require('./mongoDBApi');

const DB_NAME = 'newHymnal';
const REGISTRY = 'registry';

// The slot used when the caller does not name one.
const DEFAULT_KEY = 'current';

// How long a link and its text are kept. The point of the store is to hold
// the link for the next session, so it does not need to keep it forever.
const DEFAULT_TTL_DAYS = 30;

function cleanText(value, max) {
    return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

function normaliseKey(key) {
    const cleaned = cleanText(key, 80).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
    return cleaned || DEFAULT_KEY;
}

/**
 * Reads one slot.
 *
 * @param {string} [key]  The slot name. Defaults to "current".
 * @returns {Promise<{key: string, value: string, text: string, updatedAt: Date|null}>}
 */
async function getEntry(key) {
    const slot = normaliseKey(key);
    const result = await db.readRow({ key: slot }, DB_NAME, REGISTRY);
    if (!result || !result.found || !result.listing) {
        // A slot that has never been written is not an error. It reads back
        // empty so a caller can tell "nothing yet" from "the server is down".
        return { key: slot, value: '', text: '', updatedAt: null };
    }
    const row = result.listing;
    return {
        key: row.key || slot,
        value: cleanText(row.value, 4000),
        text: cleanText(row.text, 20000),
        updatedAt: row.updatedAt || null,
        updatedBy: row.updatedBy || null
    };
}

/**
 * Writes one slot.
 *
 * The write replaces whatever was in the slot, because the instance makes a
 * new link every session and the newest one is the one that matters.
 *
 * @param {Object} input
 * @param {string} [input.key]     The slot name. Defaults to "current".
 * @param {string} [input.value]   The link.
 * @param {string} [input.text]    The text that goes with it.
 * @param {string} [input.updatedBy] Who wrote it.
 * @param {number} [input.ttlDays] How long to keep it.
 * @returns {Promise<Object>} the stored entry.
 */
async function setEntry(input) {
    const slot = normaliseKey(input && input.key);
    const value = cleanText(input && input.value, 4000);
    const text = cleanText(input && input.text, 20000);

    const ttlDays = Number(input && input.ttlDays);
    const ttl = (Number.isFinite(ttlDays) && ttlDays > 0 ? ttlDays : DEFAULT_TTL_DAYS) * 24 * 60 * 60 * 1000;

    const now = new Date();
    const doc = {
        key: slot,
        value,
        text,
        updatedAt: now,
        updatedBy: cleanText(input && input.updatedBy, 80) || null,
        // When it should be cleared, so an old link is not read as the
        // current one long after it stopped being used.
        expiresAt: new Date(now.getTime() + ttl)
    };

    await db.updateRow2({ key: slot }, doc, DB_NAME, REGISTRY);
    return { key: slot, value, text, updatedAt: now, updatedBy: doc.updatedBy, expiresAt: doc.expiresAt };
}

/**
 * Lists the slots that hold something.
 *
 * @returns {Promise<Array<Object>>}
 */
async function listEntries() {
    const result = await db.readRows({}, DB_NAME, REGISTRY);
    const rows = (result && !result.err && Array.isArray(result.listings)) ? result.listings : [];
    return rows
        .map((row) => ({
            key: row.key,
            value: cleanText(row.value, 4000),
            text: cleanText(row.text, 20000),
            updatedAt: row.updatedAt || null,
            updatedBy: row.updatedBy || null,
            expiresAt: row.expiresAt || null
        }))
        .sort((a, b) => String(a.key).localeCompare(String(b.key)));
}

/**
 * Empties one slot.
 *
 * @param {string} [key]
 * @returns {Promise<boolean>} whether there was anything to remove.
 */
async function clearEntry(key) {
    const slot = normaliseKey(key);
    const existing = await db.readRow({ key: slot }, DB_NAME, REGISTRY);
    if (!existing || !existing.found) { return false; }
    await db.deleteRow({ key: slot }, DB_NAME, REGISTRY);
    return true;
}

module.exports = {
    DEFAULT_KEY,
    DEFAULT_TTL_DAYS,
    getEntry,
    setEntry,
    listEntries,
    clearEntry
};
