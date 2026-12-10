/**
 * Money-path test for the donation ledger.
 *
 * Covers the faults that Phase 1 fixed: a gift in a currency with no rate must
 * not count, a later rate change must not revalue a gift already given, and
 * a gift whose rate arrives late must be re-valueable by the administrator.
 *
 * The database is mocked, so nothing is written to the real database.
 * Run with: npm run test:donations
 */

const assert = require('assert');
const dbPath = require.resolve('../modules/mongoDBApi');

// In-memory stand-in for the two collections the donation module uses.
const settings = {
    key: 'main', title: 'Test goal', goalAmount: 300, goalCurrency: 'USD',
    baseRaised: 0, rates: { UGX: 4390 }
};
const donations = [];

const mockDb = {
    async readRow(filter, dbName, collection) {
        if (dbName === 'newHymnal' && collection === 'donationSettings') {
            return { found: true, err: false, listing: Object.assign({}, settings) };
        }
        if (dbName === 'newHymnal' && collection === 'donations') {
            const found = donations.find((d) => String(d._id) === String(filter._id));
            return { found: !!found, err: false, listing: found || null };
        }
        return { found: false, err: false, listing: null };
    },
    async readRows(filter, dbName, collection) {
        if (dbName === 'newHymnal' && collection === 'donations') {
            const list = donations.filter((d) => (filter.status ? d.status === filter.status : true));
            return { err: false, listings: list };
        }
        return { err: false, listings: [] };
    },
    async readRowsPaged(filter, dbName, collection, page, pageSize) {
        const all = await mockDb.readRows(filter, dbName, collection);
        const list = all.listings || [];
        const size = pageSize || 25;
        const start = ((page || 1) - 1) * size;
        return { err: false, listings: list.slice(start, start + size), total: list.length };
    },
    async createListing(doc) { donations.push(doc); return doc; },
    async updateRow(filter, update) {
        const found = donations.find((d) => String(d._id) === String(filter._id));
        if (found) { Object.assign(found, update); }
    },
    async updateRow2(filter, next) { Object.assign(settings, next); },
    async deleteRow(filter) {
        const i = donations.findIndex((d) => String(d._id) === String(filter._id));
        if (i !== -1) { donations.splice(i, 1); }
    }
};

require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };
const donationDb = require('../modules/donationDb');

(async function run() {
    // A gift in the local currency converts at the configured rate.
    const ugx = await donationDb.addDonation(
        { amount: 43900, currency: 'UGX', method: 'mtn', name: 'Test Donor', showName: true },
        { source: 'self', approved: true }
    );
    assert.strictEqual(ugx.rate, 4390, 'the gift must record the rate it was converted at');
    assert.strictEqual(ugx.goalAmount, 10, '43900 UGX at 4390 per USD is 10 USD');
    assert.strictEqual(ugx.goalCurrency, 'USD');

    // A currency with no rate is recorded, but it is worth nothing.
    const eur = await donationDb.addDonation(
        { amount: 50, currency: 'EUR', method: 'bank', name: 'Secret Person', message: 'A private note' },
        { source: 'self', approved: true }
    );
    assert.strictEqual(eur.goalAmount, 0, 'a currency with no rate cannot be valued');

    let summary = await donationDb.getSummary();
    assert.strictEqual(summary.raised, 10, 'only convertible gifts count toward the goal');
    assert.strictEqual(summary.donorCount, 1, 'a gift with no rate must not inflate the donor count');
    assert.strictEqual(summary.unconvertedCount, 1, 'the unconvertible gift must still be counted');
    assert.deepStrictEqual(summary.currencies, ['USD', 'UGX'], 'only convertible currencies are offered');

    // Editing the rate must not revalue a gift that was already given.
    await donationDb.saveSettings({ rates: { UGX: 9000 } }, 'tester');
    summary = await donationDb.getSummary();
    assert.strictEqual(summary.raised, 10, 'changing the rate must not revalue an existing gift');

    // A gift given after the rate change uses the new rate.
    const later = await donationDb.addDonation(
        { amount: 9000, currency: 'UGX', method: 'mtn' }, { source: 'self', approved: true }
    );
    assert.strictEqual(later.goalAmount, 1, 'a new gift uses the current rate');
    summary = await donationDb.getSummary();
    assert.strictEqual(summary.raised, 11);
    assert.strictEqual(summary.donorCount, 2);

    // The donor wall never names a donor who did not opt in, and never shows
    // the message of one who did not.
    summary = await donationDb.getSummary();
    assert.ok(!summary.wall.some((w) => w.name === 'Secret Person'), 'a donor who did not opt in must not be named');
    summary.wall.forEach((w) => {
        if (w.name === 'Anonymous') { assert.strictEqual(w.message, '', 'an anonymous gift must not show its message'); }
    });
    assert.ok(summary.wall.some((w) => w.name === 'Test Donor'), 'a donor who opted in is named');

    // The console can see what a gift is really worth.
    const listed = await donationDb.listDonations({ status: 'approved', page: 1 });
    const eurRow = listed.items.find((d) => d.currency === 'EUR');
    assert.strictEqual(eurRow.goalValue, 0, 'the console must see that the gift is not counting');

    // Correcting an amount re-values the gift at the rate it was recorded at.
    const corrected = await donationDb.updateDonation(String(ugx._id), { amount: 8780, currency: 'UGX' }, 'tester');
    assert.strictEqual(corrected.goalAmount, 2, '8780 UGX at the original rate of 4390 is 2 USD');

    // When the missing rate arrives, the administrator can re-value the gift.
    await donationDb.saveSettings({ rates: { UGX: 9000, EUR: 0.9 } }, 'tester');
    summary = await donationDb.getSummary();
    assert.ok(summary.currencies.indexOf('EUR') !== -1, 'a currency with a rate is offered to donors');
    const revalued = await donationDb.updateDonation(String(eur._id), { amount: 50, currency: 'EUR' }, 'tester');
    assert.strictEqual(revalued.goalAmount, 55.56, '50 EUR at 0.9 per USD is 55.56 USD');

    // A blank rate removes that currency rather than leaving it offered.
    await donationDb.saveSettings({ rates: { UGX: 9000, EUR: '', GBP: '' } }, 'tester');
    summary = await donationDb.getSummary();
    assert.ok(summary.currencies.indexOf('EUR') === -1, 'a currency with no rate is not offered');

    // The default rate is the current market rate, not the old stale one.
    const defaults = await donationDb.getSettings();
    assert.ok(defaults.rates.UGX >= 4000, 'the UGX rate must not sit far below the market');

    console.log('Donation money-path tests passed.');
})().catch((err) => {
    console.error('Donation money-path test FAILED:', err.message);
    process.exit(1);
});
