/**
 * NardoPay money-path test.
 *
 * Covers the parts of the donation path that can be wrong in a way nobody
 * notices until a real gift is affected:
 *
 *   - a webhook with a wrong signature must change nothing
 *   - a signed webhook must create an approved gift, valued at the rate
 *   - the same event delivered twice must create one gift, not two
 *   - a failed payment must create no gift at all
 *   - the donor's own details must travel through the link's metadata and
 *     come back on the gift
 *
 * The database and the NardoPay API are both mocked, so nothing is written
 * to the real database and no request leaves this machine.
 * Run with: npm run test:nardopay
 */

const assert = require('assert');
const crypto = require('crypto');
const dbPath = require.resolve('../modules/mongoDBApi');
const nardoPath = require.resolve('../modules/nardopay');

// --- the mocked database ---------------------------------------------------
const settings = {
    key: 'main', title: 'Test goal', goalAmount: 300, goalCurrency: 'USD',
    baseRaised: 0, rates: { UGX: 4390 }
};
const donations = [];
const sessions = [];

const mockDb = {
    async readRow(filter, dbName, collection) {
        if (dbName === 'newHymnal' && collection === 'donationSettings') {
            return { found: true, err: false, listing: Object.assign({}, settings) };
        }
        if (dbName === 'newHymnal' && collection === 'donations') {
            const found = donations.find((d) => matches(d, filter));
            return { found: !!found, err: false, listing: found || null };
        }
        if (dbName === 'newHymnal' && collection === 'nardoSessions') {
            const found = sessions.find((s) => matches(s, filter));
            return { found: !!found, err: false, listing: found || null };
        }
        return { found: false, err: false, listing: null };
    },
    async readRows(filter, dbName, collection) {
        if (dbName === 'newHymnal' && collection === 'donations') {
            return { err: false, listings: donations.filter((d) => (filter.status ? d.status === filter.status : true)) };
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
    async createListing(doc) {
        if (sessions.indexOf(doc) === -1 && doc.checkoutSessionId !== undefined) { sessions.push(doc); }
        else { donations.push(doc); }
        return doc;
    },
    async updateRow(filter, update) {
        const all = donations.concat(sessions);
        const found = all.find((d) => matches(d, filter));
        if (found) { Object.assign(found, update); }
    },
    async updateRow2(filter, next) { Object.assign(settings, next); },
    async deleteRow(filter) {
        const i = donations.findIndex((d) => matches(d, filter));
        if (i !== -1) { donations.splice(i, 1); }
    }
};

// A filter matches when every key in it equals the same key on the document.
function matches(doc, filter) {
    return Object.keys(filter || {}).every((key) => String(doc[key]) === String(filter[key]));
}

require.cache[dbPath] = { id: dbPath, filename: dbPath, loaded: true, exports: mockDb };

// --- the mocked NardoPay API ----------------------------------------------
process.env.NARDOPAY_API_KEY = 'test-key';
process.env.NARDOPAY_WEBHOOK_SECRET = 'test-secret';

const createdLinks = [];
const createdSessions = [];

const mockNardo = {
    async createDonationLink(options) {
        createdLinks.push(options);
        return {
            linkId: 'link-' + createdLinks.length,
            linkCode: 'code-' + createdLinks.length,
            url: 'https://nardopay.com/d/code-' + createdLinks.length + '?pay=1',
            currency: options.currency
        };
    },
    async createCheckoutSession(options) {
        createdSessions.push(options);
        return {
            id: 'cs-' + createdSessions.length,
            url: 'https://nardopay.com/d/code-1?pay=1&cs=cs-' + createdSessions.length,
            status: 'open',
            expiresAt: '2030-01-01T00:00:00Z'
        };
    },
    async readCheckoutSession(id) {
        return { id: id, status: 'open' };
    },
    accountCurrency() { return 'UGX'; },
    webhookUrl() { return 'https://example.test/api/donations/nardopay/webhook'; },
    redirectUrl() { return 'https://example.test/src/pages/mpagila.html?thanks=1'; },
    isConfigured() { return true; }
};

// The signature verifier is the part under test here, so it is kept from the
// real module and only the network calls are replaced.
const realNardo = require('../modules/nardopay');
Object.assign(mockNardo, {
    verifyWebhookSignature: realNardo.verifyWebhookSignature,
    parseWebhookEvent: realNardo.parseWebhookEvent
});

require.cache[nardoPath] = { id: nardoPath, filename: nardoPath, loaded: true, exports: mockNardo };

const donationDb = require('../modules/donationDb');
const nardopay = require('../modules/nardopay');

/** Builds the exact bytes NardoPay would send, signed the way it signs. */
function signedEvent(event) {
    const raw = Buffer.from(JSON.stringify(event));
    const signature = crypto.createHmac('sha256', 'test-secret').update(raw).digest('hex');
    return { raw, signature };
}

const COMPLETED = {
    event: 'payment.completed',
    transaction_id: 'tx-abc-123',
    reference: 'NP-REF-001',
    amount: 43900,
    currency: 'UGX',
    status: 'completed',
    payer_email: 'donor@example.com',
    payer_name: 'Ada Donor',
    metadata: { client_reference_id: 'ref-test-1', name: 'Ada Donor', show_name: 'true' }
};

(async function run() {
    // ---- 1. a session carries the donor's details to NardoPay --------------
    const session = await donationDb.createNardopaySession({
        amount: 43900,
        email: 'donor@example.com',
        name: 'Ada Donor',
        message: 'God bless you',
        showName: true,
        clientId: 'ref-test-1'
    });
    assert.ok(session.url, 'the donor must get a checkout address');
    assert.strictEqual(session.reference, 'ref-test-1', 'the session keeps the donor\'s own id');
    assert.strictEqual(session.currency, 'UGX', 'the gift is recorded in the account currency');
    assert.strictEqual(session.goalAmount, 10, '43900 UGX at 4390 per USD is 10 USD');

    const link = createdLinks[0];
    assert.ok(link, 'a link must be created');
    assert.strictEqual(link.metadata.client_reference_id, 'ref-test-1', 'the link metadata must carry our reference');
    assert.strictEqual(link.metadata.name, 'Ada Donor', 'the link metadata must carry the donor name');
    assert.strictEqual(link.metadata.show_name, 'true', 'the link metadata must carry the name opt-in');
    assert.strictEqual(link.metadata.message, 'God bless you', 'the link metadata must carry the message');

    // ---- 2. the same client id must not open a second checkout -----------
    const again = await donationDb.createNardopaySession({
        amount: 43900,
        email: 'donor@example.com',
        clientId: 'ref-test-1'
    });
    assert.strictEqual(again.url, session.url, 'a repeated tap must not open a second checkout');
    assert.strictEqual(createdLinks.length, 1, 'a repeated tap must not create a second link');

    // ---- 3. a signed webhook creates an approved gift ---------------------
    const { raw, signature } = signedEvent(COMPLETED);
    assert.ok(nardopay.verifyWebhookSignature(raw, signature), 'a correct signature must verify');
    assert.ok(!nardopay.verifyWebhookSignature(raw, 'a'.repeat(64)), 'a wrong signature must not verify');
    assert.ok(!nardopay.verifyWebhookSignature(Buffer.from('different'), signature), 'a changed body must not verify');

    const event = nardopay.parseWebhookEvent(raw);
    const handled = await donationDb.handleNardopayWebhook(event);
    assert.strictEqual(handled.status, 'recorded', 'the webhook must record the gift');

    assert.strictEqual(donations.length, 1, 'one gift must be recorded');
    const gift = donations[0];
    assert.strictEqual(gift.status, 'approved', 'a confirmed payment must be approved at once');
    assert.strictEqual(gift.source, 'nardopay', 'the gift must say it came from NardoPay');
    assert.strictEqual(gift.amount, 43900, 'the amount must be what NardoPay reported');
    assert.strictEqual(gift.currency, 'UGX', 'the currency must be the account currency');
    assert.strictEqual(gift.goalAmount, 10, 'the gift must be valued against the goal');
    assert.strictEqual(gift.rate, 4390, 'the gift must store the rate it was converted at');
    assert.strictEqual(gift.name, 'Ada Donor', 'the donor name must come from the session');
    assert.strictEqual(gift.message, 'God bless you', 'the message must come from the session');
    assert.strictEqual(gift.showName, true, 'the name opt-in must be carried across');
    assert.strictEqual(gift.nardoTransactionId, 'tx-abc-123', 'the gift must carry the transaction id');

    let summary = await donationDb.getSummary();
    assert.strictEqual(summary.raised, 10, 'the gift must count toward the goal');
    assert.strictEqual(summary.donorCount, 1, 'the gift must count as one donor');

    // ---- 4. the same event delivered again must not create a second gift --
    const repeat = await donationDb.handleNardopayWebhook(nardopay.parseWebhookEvent(raw));
    assert.strictEqual(repeat.status, 'duplicate', 'a repeated event must be recognised');
    assert.strictEqual(donations.length, 1, 'a repeated event must not create a second gift');
    summary = await donationDb.getSummary();
    assert.strictEqual(summary.raised, 10, 'a repeated event must not move the total');

    // ---- 5. a failed payment must create no gift --------------------------
    const failedRaw = signedEvent({
        event: 'payment.failed',
        transaction_id: 'tx-fail-999',
        reference: 'NP-REF-FAIL',
        amount: 43900,
        currency: 'UGX',
        status: 'failed',
        metadata: { client_reference_id: 'ref-fail-1' }
    });
    const failed = await donationDb.handleNardopayWebhook(nardopay.parseWebhookEvent(failedRaw.raw));
    assert.strictEqual(failed.status, 'ignored', 'a failed payment must not be recorded');
    assert.strictEqual(donations.length, 1, 'a failed payment must create no gift');
    summary = await donationDb.getSummary();
    assert.strictEqual(summary.raised, 10, 'a failed payment must not move the total');

    // ---- 6. the donor's own check on the way back -------------------------
    const confirmed = await donationDb.confirmNardopaySession({ reference: 'ref-test-1' });
    assert.ok(confirmed, 'the donor must be able to ask about their gift');
    assert.strictEqual(confirmed.status, 'paid', 'the session must show as paid');
    assert.strictEqual(confirmed.recorded, true, 'the gift must be in the ledger');

    const unknown = await donationDb.confirmNardopaySession({ reference: 'ref-nobody' });
    assert.strictEqual(unknown, null, 'an unknown reference must return nothing');

    // ---- 7. a payment with no session of ours is still a real gift ------
    const strayRaw = signedEvent({
        event: 'payment.completed',
        transaction_id: 'tx-stray-001',
        reference: 'NP-STRAY',
        amount: 999999,
        currency: 'UGX',
        status: 'completed',
        payer_name: 'Nobody We Know',
        metadata: {}
    });
    const stray = await donationDb.handleNardopayWebhook(nardopay.parseWebhookEvent(strayRaw.raw));
    assert.strictEqual(stray.status, 'unmatched', 'a payment with no session of ours must be reported as unmatched');
    assert.strictEqual(donations.length, 2, 'a payment with no session of ours must still be written down');
    assert.strictEqual(donations[1].status, 'approved', 'it must be approved, because the money was taken and the signature was checked');
    assert.strictEqual(donations[1].needsReview, true, 'it must be marked for the administrator, because it has no donor name');

    // ---- 8. a payment less than the checkout is the fee taken out -------
    // NardoPay charges its fee out of what the organisation receives, so a
    // donor who entered 500 can leave 422 on the project. That is the same
    // gift with the fee taken out, and it is credited as what was paid.
    await donationDb.createNardopaySession({
        amount: 5000,
        email: 'other@example.com',
        clientId: 'ref-test-2'
    });
    const lessRaw = signedEvent({
        event: 'payment.completed',
        transaction_id: 'tx-less-amount',
        reference: 'NP-LESS',
        amount: 4220,
        currency: 'UGX',
        status: 'completed',
        metadata: { client_reference_id: 'ref-test-2' }
    });
    const less = await donationDb.handleNardopayWebhook(nardopay.parseWebhookEvent(lessRaw.raw));
    assert.strictEqual(less.status, 'recorded', 'a payment less than the checkout must be credited');
    assert.strictEqual(donations.length, 3, 'a payment less than the checkout must create a gift');
    assert.strictEqual(donations[2].status, 'approved', 'it must be approved automatically');
    assert.strictEqual(donations[2].amount, 4220, 'it must be credited at what was actually paid');

    // ---- 9. a payment in another currency is still a real gift -----------
    const otherCurrencyRaw = signedEvent({
        event: 'payment.completed',
        transaction_id: 'tx-other-currency',
        reference: 'NP-OTHERCUR',
        amount: 50,
        currency: 'USD',
        status: 'completed',
        metadata: { client_reference_id: 'ref-test-2' }
    });
    const otherCurrency = await donationDb.handleNardopayWebhook(nardopay.parseWebhookEvent(otherCurrencyRaw.raw));
    assert.strictEqual(otherCurrency.status, 'recorded', 'a payment in another currency must be credited');
    assert.strictEqual(donations.length, 4, 'a payment in another currency must create a gift');
    assert.strictEqual(donations[3].status, 'approved', 'it must be approved automatically');
    assert.strictEqual(donations[3].currency, 'USD', 'it must be credited in the currency it was paid in');

    // ---- 10. a payment more than the checkout is credited and flagged ----
    const moreRaw = signedEvent({
        event: 'payment.completed',
        transaction_id: 'tx-more-amount',
        reference: 'NP-MORE',
        amount: 500000,
        currency: 'UGX',
        status: 'completed',
        metadata: { client_reference_id: 'ref-test-2' }
    });
    const more = await donationDb.handleNardopayWebhook(nardopay.parseWebhookEvent(moreRaw.raw));
    assert.strictEqual(more.status, 'recorded', 'a payment more than the checkout must be credited');
    assert.strictEqual(donations.length, 5, 'a payment more than the checkout must create a gift');
    assert.strictEqual(donations[4].status, 'approved', 'it must be approved automatically');
    assert.strictEqual(donations[4].needsReview, true, 'it must be flagged for a glance');

    // ---- 11. every NardoPay gift is approved without an administrator ---
    const nardoGifts = donations.filter((d) => d.source === 'nardopay');
    assert.strictEqual(nardoGifts.length, 5, 'every NardoPay payment must be on the ledger');
    nardoGifts.forEach((d) => {
        assert.strictEqual(d.status, 'approved', 'a NardoPay gift must never wait for an administrator');
    });

    // ---- 12. a donor who gives twice must have both gifts ---------------
    // The client id is the donor's browser id and it is the same for every
    // gift they give. If it were used to deduplicate, the second gift would
    // be swallowed by the first and the money would vanish from the ledger.
    const secondGiftRaw = signedEvent({
        event: 'payment.completed',
        transaction_id: 'tx-second-gift',
        reference: 'NP-SECOND',
        amount: 43900,
        currency: 'UGX',
        status: 'completed',
        metadata: { client_reference_id: 'ref-test-1' }
    });
    const before = donations.length;
    await donationDb.handleNardopayWebhook(nardopay.parseWebhookEvent(secondGiftRaw.raw));
    assert.strictEqual(donations.length, before + 1, 'a second gift from the same donor must be recorded as its own gift');
    assert.strictEqual(donations[donations.length - 1].amount, 43900, 'the second gift must carry its own amount');

    console.log('NardoPay money-path tests passed.');
})().catch((err) => {
    console.error('NardoPay money-path test FAILED:', err.message);
    console.error(err.stack);
    process.exit(1);
});
