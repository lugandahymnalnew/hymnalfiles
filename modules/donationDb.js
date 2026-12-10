/**
 * Donation Database Module
 * Donor records + the public "progress toward the goal" numbers.
 *
 * Collections (database "newHymnal"):
 *   donations         one document per donation
 *   donationSettings  one document {key: 'main'} holding the goal, the amount
 *                     already raised before tracking began, and FX rates
 *   nardoSessions     one document per NardoPay checkout session, holding the
 *                     donor's details and the link they were sent to
 *
 * A donation only counts toward progress once its status is "approved".
 * Donors can report their own gift (status "pending"); an admin approves it
 * after checking the bank / World Remit statement. Admins can also
 * record gifts directly (created already approved).
 *
 * A gift paid through NardoPay does not wait for an admin. The signed webhook
 * NardoPay sends when the payment settles is the confirmation, so it creates
 * the gift already approved. The donor's details travel to NardoPay in the
 * link's metadata and come back on the webhook, which is what attaches the
 * gift to the right donor record.
 *
 * Every gift stores the rate it was converted at ("rate", "goalAmount",
 * "goalCurrency"). That is what stops a later rate change from quietly
 * revaluing the whole history.
 */

const db = require('./mongoDBApi');
const { ObjectId } = require('mongodb');
const nardopay = require('./nardopay');

const DB_NAME = 'newHymnal';
const DONATIONS = 'donations';
const SETTINGS = 'donationSettings';
const NARDO_SESSIONS = 'nardoSessions';

const STATUSES = ['pending', 'approved', 'rejected'];

// The rails a gift can arrive on.
//
// This list is the ledger's vocabulary, not the list of rails on offer. The
// public page now offers NardoPay, bank transfer and World Remit only, but
// the older rails stay here on purpose: gifts given through MTN and Airtel
// are already recorded against them, and a value that is not in this list
// would be rewritten to "other" the next time the record was touched, which
// would quietly lose what the gift actually was.
const METHODS = ['paypal', 'worldremit', 'mtn', 'airtel', 'bank', 'cash', 'other'];

// Rates are "units of <currency> per 1 unit of the goal currency" (goal is USD).
const DEFAULT_SETTINGS = {
    key: 'main',
    title: 'Bring the hymnal to iPhone and Windows',
    goalAmount: 300,
    goalCurrency: 'USD',
    baseRaised: 0,
    // Units of the local currency per 1 unit of the goal currency.
    // Mid-market 28 Oct 2026: XE 4391.89, TradingEconomics 4393.20,
    // Investing.com 4382.70. The previous 3700 was roughly 16% below the
    // market, which silently over-credited the progress bar. This number
    // wants a monthly look.
    rates: { UGX: 4390 },
    // When this default rate was set, so the page can date it.
    ratesUpdatedAt: new Date('2026-10-28T00:00:00Z'),
    updatedAt: null,
    updatedBy: null
};

function cleanText(value, max) {
    return String(value == null ? '' : value).replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}

async function getSettings() {
    const result = await db.readRow({ key: 'main' }, DB_NAME, SETTINGS);
    if (result && result.found) {
        const s = result.listing;
        return Object.assign({}, DEFAULT_SETTINGS, s, { rates: Object.assign({}, DEFAULT_SETTINGS.rates, s.rates || {}) });
    }
    return Object.assign({}, DEFAULT_SETTINGS);
}

async function saveSettings(input, adminName) {
    const current = await getSettings();
    const next = {
        key: 'main',
        title: input.title !== undefined ? cleanText(input.title, 120) || current.title : current.title,
        goalAmount: input.goalAmount !== undefined ? Number(input.goalAmount) : current.goalAmount,
        goalCurrency: cleanText(input.goalCurrency || current.goalCurrency, 3).toUpperCase() || 'USD',
        baseRaised: input.baseRaised !== undefined ? Number(input.baseRaised) : current.baseRaised,
        rates: current.rates,
        updatedAt: new Date(),
        updatedBy: adminName || null
    };
    if (!(next.goalAmount > 0) || next.goalAmount > 1e9) {
        throw new Error('goalAmount must be a positive number');
    }
    if (!(next.baseRaised >= 0) || next.baseRaised > 1e9) {
        throw new Error('baseRaised must be zero or more');
    }
    if (input.rates && typeof input.rates === 'object') {
        // Normalise the submitted keys first, so "is this currency being
        // managed?" compares like with like.
        const submitted = {};
        Object.keys(input.rates).slice(0, 10).forEach((code) => {
            const key = cleanText(code, 3).toUpperCase();
            if (key) { submitted[key] = Number(input.rates[code]); }
        });
        const rates = {};
        // Only the currencies the settings form manages are replaced. Anything
        // else the organisation had configured is left alone.
        Object.keys(current.rates).forEach((code) => {
            if (!(code in submitted)) { rates[code] = current.rates[code]; }
        });
        Object.keys(submitted).forEach((key) => {
            const rate = submitted[key];
            // A blank or zero rate removes that currency: it can no longer be
            // given, because a currency with no rate is worth zero.
            if (rate > 0 && rate < 1e9) { rates[key] = rate; }
        });
        next.rates = rates;
        // Record when the rates were last touched, so a stale rate is visible
        // rather than silently over-crediting the goal.
        next.ratesUpdatedAt = JSON.stringify(next.rates) === JSON.stringify(current.rates)
            ? (current.ratesUpdatedAt || null)
            : new Date();
    } else {
        next.ratesUpdatedAt = current.ratesUpdatedAt || null;
    }
    await db.updateRow2({ key: 'main' }, next, DB_NAME, SETTINGS);
    return next;
}

// Converts one donation into the goal currency (0 if the currency is unknown).
function toGoalCurrency(donation, settings) {
    const amount = Number(donation.amount) || 0;
    const cur = String(donation.currency || settings.goalCurrency).toUpperCase();
    if (cur === settings.goalCurrency) { return amount; }
    const rate = Number(settings.rates[cur]);
    return rate > 0 ? amount / rate : 0;
}

// Units of a currency per 1 unit of the goal currency. 0 means the currency
// has no rate yet, so a gift in it cannot be valued.
function rateFor(currency, settings) {
    if (currency === settings.goalCurrency) { return 1; }
    const rate = Number(settings.rates[currency]);
    return rate > 0 ? rate : 0;
}

// The value of one gift in the goal currency.
//
// A gift stores the rate it was converted at, so changing the rate later does
// not quietly revalue the history. Gifts recorded before that field existed
// are converted with the current rate, which is the only value they ever had.
function giftValue(donation, settings) {
    if (donation.goalCurrency === settings.goalCurrency && typeof donation.goalAmount === 'number') {
        return donation.goalAmount;
    }
    return toGoalCurrency(donation, settings);
}

// The currencies a donor can actually give in: the goal currency plus every
// currency that has a rate. A currency without a rate would be recorded but
// worth zero, so the public form must not offer it.
function convertibleCurrencies(settings) {
    const list = [settings.goalCurrency];
    Object.keys(settings.rates || {}).forEach((code) => {
        const cur = String(code).toUpperCase();
        if (rateFor(cur, settings) > 0 && list.indexOf(cur) === -1) { list.push(cur); }
    });
    return list;
}

/**
 * Public numbers for the donate page: total raised, percentage of the goal,
 * donor count and a "wall" of recent approved donors. Names are only shown for
 * donors who opted in (showName); everyone else appears as "Anonymous".
 * Individual amounts are deliberately not published.
 */
async function getSummary() {
    const settings = await getSettings();
    const result = await db.readRows({ status: 'approved' }, DB_NAME, DONATIONS);
    const list = result && !result.err && Array.isArray(result.listings) ? result.listings : [];

    // Only gifts that convert are counted. A gift in a currency with no rate
    // stays on record but adds nothing to the bar and nobody to the donor
    // count, which is what used to make it look as if a gift had landed.
    let raised = Number(settings.baseRaised) || 0;
    let donorCount = 0;
    let unconvertedCount = 0;
    list.forEach((d) => {
        const value = giftValue(d, settings);
        if (value > 0) { raised += value; donorCount++; } else { unconvertedCount++; }
    });
    raised = Math.round(raised * 100) / 100;

    const percent = Math.min(100, Math.round((raised / settings.goalAmount) * 1000) / 10);

    // The goal and the raised amount expressed in every currency that has a
    // rate, so a donor can see what the goal means in the money they will
    // actually send. The server does the conversion; the page says plainly
    // that the figure is an approximation because the rate moves.
    const localValues = {};
    Object.keys(settings.rates || {}).forEach((code) => {
        const cur = String(code).toUpperCase();
        const rate = rateFor(cur, settings);
        if (rate > 0) {
            localValues[cur] = {
                goal: Math.round(settings.goalAmount * rate),
                raised: Math.round(raised * rate),
                rate: rate
            };
        }
    });

    const wall = list
        .slice()
        .sort((a, b) => new Date(b.donatedAt || b.createdAt) - new Date(a.donatedAt || a.createdAt))
        .slice(0, 12)
        .map((d) => ({
            name: d.showName && d.name ? d.name : 'Anonymous',
            message: d.showName ? d.message || '' : '',
            date: d.donatedAt || d.createdAt
        }));

    return {
        title: settings.title,
        goalAmount: settings.goalAmount,
        currency: settings.goalCurrency,
        raised,
        remaining: Math.max(0, Math.round((settings.goalAmount - raised) * 100) / 100),
        percent,
        reached: raised >= settings.goalAmount,
        donorCount,
        unconvertedCount,
        currencies: convertibleCurrencies(settings),
        localValues,
        wall,
        updatedAt: settings.updatedAt,
        ratesUpdatedAt: settings.ratesUpdatedAt
    };
}

function normalizeDonation(input, { source, approved, adminName }, settings) {
    const amount = Number(input.amount);
    if (!(amount > 0) || amount > 1e9) {
        throw new Error('Amount must be a number greater than zero');
    }
    const currency = cleanText(input.currency || 'UGX', 3).toUpperCase();
    if (!/^[A-Z]{3}$/.test(currency)) {
        throw new Error('Currency must be a 3-letter code such as UGX or USD');
    }
    const method = METHODS.indexOf(input.method) !== -1 ? input.method : 'other';
    let donatedAt = input.donatedAt ? new Date(input.donatedAt) : new Date();
    if (isNaN(donatedAt.getTime())) { donatedAt = new Date(); }

    // The rate this gift is converted at, stored on the gift. goalAmount is 0
    // when the currency has no rate yet, which means the gift is on record but
    // is not yet worth anything toward the goal.
    const rate = rateFor(currency, settings);
    const goalAmount = rate > 0 ? Math.round((amount / rate) * 100) / 100 : 0;

    return {
        _id: new ObjectId(),
        name: cleanText(input.name, 60),
        showName: input.showName === true || input.showName === 'true' || input.showName === 'on',
        amount: Math.round(amount * 100) / 100,
        currency,
        goalCurrency: settings.goalCurrency,
        rate,
        goalAmount,
        method,
        reference: cleanText(input.reference, 80),
        message: cleanText(input.message, 200),
        // Set by the mobile app so a report retried after a dropped connection
        // can't be counted twice.
        clientId: cleanText(input.clientId, 64),
        status: approved ? 'approved' : 'pending',
        source,
        donatedAt,
        createdAt: new Date(),
        reviewedBy: approved ? adminName || null : null,
        reviewedAt: approved ? new Date() : null
    };
}

async function addDonation(input, options) {
    const clientId = cleanText(input.clientId, 64);
    // The client id is the donor's own id, and it is used to stop a report
    // that was retried after a dropped connection from being counted twice.
    //
    // It is deliberately not used to deduplicate a NardoPay gift. There the
    // donor's browser id is reused for every gift they give, so a second gift
    // would be swallowed by the first. The transaction id is the key for
    // those, and it is checked before the gift is written.
    if (clientId && options.dedupeByClientId !== false) {
        const dup = await db.readRow({ clientId }, DB_NAME, DONATIONS);
        if (dup && dup.found) { return dup.listing; }
    }
    const settings = await getSettings();
    const doc = normalizeDonation(input, options, settings);
    await db.createListing(doc, DB_NAME, DONATIONS);
    return doc;
}

// ------------------------------------------------------------- NardoPay ----
//
// A gift paid through NardoPay follows three steps:
//
//   1. The donor asks for a checkout. We create a NardoPay donation link
//      carrying the donor's details in its metadata, open a checkout session
//      on it, and record the session against the donor's own id.
//   2. The donor pays on NardoPay's hosted checkout.
//   3. NardoPay signs the event and posts it to our webhook. That signed
//      event is the confirmation, so it creates the gift already approved.
//
// The donation record is only written in step 3. A session that is opened and
// then abandoned leaves no gift behind, which is right: a donor who never
// paid has not given anything, and a pending record for every abandoned
// checkout would bury the real gifts in the admin queue.

/**
 * Creates a NardoPay checkout for one donor.
 *
 * The donor's own id goes into the link's metadata. NardoPay echoes the
 * metadata back on the webhook, and that is how the webhook knows which
 * session the payment belongs to.
 *
 * NardoPay has no idempotency key, so a link is created per request. The
 * donor's client id is checked first: a donor who taps the button twice
 * while the first request is still in flight must not end up with two
 * sessions and two gifts.
 *
 * @param {Object} input
 * @param {number} input.amount
 * @param {string} [input.currency]
 * @param {string} [input.email]    Required by NardoPay for a checkout.
 * @param {string} [input.name]
 * @param {string} [input.phone]
 * @param {string} [input.message]
 * @param {boolean} [input.showName] Whether the donor agreed to be named.
 * @param {string} [input.method]    The rail the donor will use (mtn, card...).
 * @param {string} [input.clientId]  The donor's own id, for a retry.
 * @returns {Promise<Object>} the session details the page needs.
 */
async function createNardopaySession(input) {
    const clientId = cleanText(input.clientId, 64);
    const amount = Number(input.amount);
    if (!(amount > 0) || amount > 1e9) {
        throw new Error('Amount must be a number greater than zero');
    }
    const email = cleanText(input.email, 120).toLowerCase();
    if (!email || email.indexOf('@') === -1) {
        throw new Error('An email address is required to open the checkout');
    }

    // A donor who taps the button twice gets the same checkout back.
    if (clientId) {
        const existing = await db.readRow({ clientId }, DB_NAME, NARDO_SESSIONS);
        if (existing && existing.found && existing.listing && existing.listing.status === 'open') {
            return sessionPayload(existing.listing);
        }
    }

    const settings = await getSettings();
    // NardoPay charges in the account currency, so the amount is sent in that
    // currency and the rate is looked up for it.
    const currency = String(nardopay.accountCurrency() || 'UGX').toUpperCase();
    const rate = rateFor(currency, settings);
    const goalAmount = rate > 0 ? Math.round((amount / rate) * 100) / 100 : 0;

    const reference = clientId || `nardo-${new ObjectId().toString('hex')}`;

    const link = await nardopay.createDonationLink({
        amount,
        currency,
        title: settings.title,
        description: 'Donation towards the New Luganda Hymnal project.',
        metadata: {
            client_reference_id: reference,
            client_id: clientId,
            name: cleanText(input.name, 60),
            message: cleanText(input.message, 200),
            show_name: input.showName === true || input.showName === 'true' ? 'true' : 'false',
            method: METHODS.indexOf(input.method) !== -1 ? input.method : 'other',
            goal_currency: settings.goalCurrency,
            goal_amount: goalAmount
        },
        webhookUrl: nardopay.webhookUrl() || undefined,
        redirectUrl: nardopay.redirectUrl() || undefined,
        thankYouMessage: 'Thank you for your gift to the New Luganda Hymnal.'
    });

    const session = await nardopay.createCheckoutSession({
        linkCode: link.linkCode,
        email,
        name: cleanText(input.name, 80),
        phone: cleanText(input.phone, 20),
        clientReferenceId: reference,
        metadata: { client_reference_id: reference },
        successUrl: nardopay.redirectUrl() || undefined
    });

    const doc = {
        _id: new ObjectId(),
        clientId,
        reference,
        linkCode: link.linkCode,
        linkId: link.linkId,
        checkoutSessionId: session.id,
        url: session.url,
        amount: Math.round(amount * 100) / 100,
        currency,
        goalCurrency: settings.goalCurrency,
        rate,
        goalAmount,
        name: cleanText(input.name, 60),
        email,
        message: cleanText(input.message, 200),
        showName: input.showName === true || input.showName === 'true',
        method: METHODS.indexOf(input.method) !== -1 ? input.method : 'other',
        status: 'open',
        transactionId: null,
        createdAt: new Date(),
        expiresAt: session.expiresAt ? new Date(session.expiresAt) : null,
        paidAt: null
    };
    await db.createListing(doc, DB_NAME, NARDO_SESSIONS);
    return sessionPayload(doc);
}

/**
 * The session details the donate page needs. The checkout address is the
 * only thing the browser acts on; the rest is for the page to show.
 */
function sessionPayload(doc) {
    return {
        url: doc.url,
        sessionId: doc.checkoutSessionId,
        reference: doc.reference,
        amount: doc.amount,
        currency: doc.currency,
        goalAmount: doc.goalAmount,
        goalCurrency: doc.goalCurrency,
        status: doc.status,
        expiresAt: doc.expiresAt,
        createdAt: doc.createdAt
    };
}

/**
 * The donor's own check on the way back from the checkout.
 *
 * This is a convenience, not the confirmation. The gift is marked paid only
 * by the signed webhook; this call reports what the ledger already knows, so
 * a donor who comes back before the webhook lands is told their gift is
 * being confirmed rather than told it was lost.
 *
 * @param {Object} input
 * @param {string} [input.sessionId]
 * @param {string} [input.reference]
 * @returns {Promise<Object|null>}
 */
async function confirmNardopaySession(input) {
    const reference = cleanText(input.reference, 80);
    const sessionId = cleanText(input.sessionId, 80);

    let doc = null;
    if (reference) {
        const found = await db.readRow({ reference }, DB_NAME, NARDO_SESSIONS);
        if (found && found.found) { doc = found.listing; }
    }
    if (!doc && sessionId) {
        const found = await db.readRow({ checkoutSessionId: sessionId }, DB_NAME, NARDO_SESSIONS);
        if (found && found.found) { doc = found.listing; }
    }
    if (!doc) { return null; }

    // The webhook may not have arrived yet. NardoPay is asked directly whether
    // the session was paid, but the answer is only used to tell the donor what
    // is happening: the gift is still created by the webhook, so a payment
    // that NardoPay reports as paid but has not sent the event for is not
    // counted twice, and one that has not paid is not counted at all.
    let remoteStatus = null;
    if (doc.status === 'open' && doc.checkoutSessionId) {
        const remote = await nardopay.readCheckoutSession(doc.checkoutSessionId);
        if (remote && remote.transaction_id) {
            remoteStatus = 'paid';
        }
    }

    const paid = doc.status === 'paid' || remoteStatus === 'paid';
    return {
        reference: doc.reference,
        status: paid ? 'paid' : doc.status,
        amount: doc.amount,
        currency: doc.currency,
        goalAmount: doc.goalAmount,
        // True only once the gift is actually in the ledger.
        recorded: doc.status === 'paid'
    };
}

/**
 * Handles the signed webhook NardoPay sends when a payment settles.
 *
 * This is the authoritative path: a gift paid through NardoPay is confirmed
 * here, not by an admin and not by the browser. NardoPay retries a failed
 * delivery up to four times, so the same event can arrive more than once and
 * the handler must not create the gift twice. The transaction id is the
 * durable key.
 *
 * @param {Object} event  The parsed event (see nardopay.parseWebhookEvent).
 * @returns {Promise<Object>} what happened, for the server log.
 */
async function handleNardopayWebhook(event) {
    if (!event || !event.event) {
        throw new Error('The webhook body could not be read');
    }

    const transactionId = cleanText(event.transactionId, 80);
    const reference = cleanText(event.reference, 80);
    const metadataReference = cleanText((event.metadata || {}).client_reference_id, 80);

    // The transaction id is the durable key: NardoPay sends the same event
    // again when a delivery failed, and a repeat must not create a second
    // gift.
    if (transactionId) {
        const seen = await db.readRow({ nardoTransactionId: transactionId }, DB_NAME, DONATIONS);
        if (seen && seen.found) {
            return { status: 'duplicate', donation: seen.listing };
        }
    }

    // Only a completed payment becomes a gift. A failed payment leaves no
    // gift, and a session that was never paid leaves nothing behind.
    if (event.event !== 'payment.completed' && event.event !== 'subscription.renewed') {
        await markSession(metadataReference || reference, { status: 'failed' });
        return { status: 'ignored', reason: event.event };
    }

    const amount = Number(event.amount);
    if (!(amount > 0)) {
        throw new Error('The webhook did not carry an amount');
    }

    // Find the session the payment belongs to, so the donor's details and the
    // currency they paid in come from our own record rather than from the
    // webhook body.
    //
    // Our own reference is tried first: it is the id we put in the link's
    // metadata, so it is the one that is guaranteed to match. NardoPay's own
    // reference is the fallback for a link made outside this flow.
    const session = await findSession(metadataReference || reference);

    // A payment we have no session for is still a real gift.
    //
    // The signature on the event has already been checked, so NardoPay is
    // telling us that money was taken. There is no session to compare the
    // amount against, so the amount on the event is the amount that is
    // credited. The gift is approved like any other, because it was paid for
    // and verified; it is only marked for the administrator because there is
    // no donor name and no message to attach to it.
    if (!session) {
        const gift = await addDonation({
            amount,
            currency: event.currency || 'UGX',
            name: event.payerName,
            message: 'Paid through NardoPay.',
            showName: false,
            method: 'other',
            reference: transactionId || reference,
            clientId: `nardo-unmatched-${transactionId || reference}`
        }, {
            source: 'nardopay',
            approved: true,
            dedupeByClientId: false,
            adminName: 'NardoPay'
        });
        await db.updateRow({ _id: gift._id }, { nardoTransactionId: transactionId, needsReview: true }, DB_NAME, DONATIONS);
        gift.nardoTransactionId = transactionId;
        return { status: 'unmatched', reason: 'No matching donation session', donation: gift };
    }

    // The currency may differ from the checkout, and that is a real gift too.
    //
    // A donor who chose a country whose currency is not the account currency
    // pays in their own currency, and the event carries that currency. The
    // gift is credited in the currency it was paid in, which is what the
    // ledger converts against the goal.
    if (session.currency && event.currency && session.currency !== event.currency) {
        const gift = await addDonation({
            amount,
            currency: event.currency,
            name: session.name,
            message: session.message,
            showName: session.showName === true,
            method: METHODS.indexOf(session.method) !== -1 ? session.method : 'other',
            reference: transactionId || reference,
            clientId: session.clientId || undefined
        }, {
            source: 'nardopay',
            approved: true,
            dedupeByClientId: false,
            adminName: 'NardoPay'
        });
        await db.updateRow({ _id: gift._id }, { nardoTransactionId: transactionId, nardoReference: reference }, DB_NAME, DONATIONS);
        gift.nardoTransactionId = transactionId;
        await markSession(metadataReference || reference, {
            status: 'paid',
            transactionId,
            paidAt: new Date()
        });
        return { status: 'recorded', reason: 'Paid in a different currency to the checkout', donation: gift };
    }

    // The amount may be lower than the checkout, and that is normal.
    //
    // NardoPay charges its own fee out of what the organisation receives, so
    // a donor who enters 500 UGX can leave 422 UGX on the project. A gift of
    // 422 for a 500 checkout is the same gift with the fee taken out of it,
    // and it is credited as what was actually paid.
    //
    // A payment *higher* than the checkout is unusual, but the money was
    // still taken and the signature still proves it. The gift is credited at
    // what was paid, and it is marked for the administrator because a larger
    // sum than the donor was asked for is worth a glance.
    if (amount > session.amount + 0.01) {
        const gift = await addDonation({
            amount,
            currency: session.currency || event.currency || 'UGX',
            name: session.name,
            message: `Paid through NardoPay. The checkout was for ${session.amount} ${session.currency}, and ${amount} ${session.currency} was paid.`,
            showName: session.showName === true,
            method: METHODS.indexOf(session.method) !== -1 ? session.method : 'other',
            reference: transactionId || reference,
            clientId: session.clientId || undefined
        }, {
            source: 'nardopay',
            approved: true,
            dedupeByClientId: false,
            adminName: 'NardoPay'
        });
        await db.updateRow({ _id: gift._id }, { nardoTransactionId: transactionId, nardoReference: reference, needsReview: true }, DB_NAME, DONATIONS);
        gift.nardoTransactionId = transactionId;
        await markSession(metadataReference || reference, {
            status: 'paid',
            transactionId,
            paidAt: new Date()
        });
        return { status: 'recorded', reason: 'More was paid than the checkout asked for', donation: gift };
    }

    const settings = await getSettings();

    const currency = session.currency || event.currency || settings.goalCurrency;
    const name = cleanText(session.name, 60);
    const message = cleanText(session.message, 200);
    const showName = session.showName === true;
    const method = METHODS.indexOf(session.method) !== -1 ? session.method : 'other';

    const doc = await addDonation({
        amount,
        currency,
        name,
        message,
        showName,
        method,
        reference: transactionId || reference,
        clientId: session.clientId || undefined
    }, {
        source: 'nardopay',
        approved: true,
        dedupeByClientId: false,
        adminName: 'NardoPay'
    });

    // The gift carries the NardoPay transaction id, so a repeat of the event
    // is recognised and ignored.
    await db.updateRow({ _id: doc._id }, { nardoTransactionId: transactionId, nardoReference: reference }, DB_NAME, DONATIONS);
    doc.nardoTransactionId = transactionId;

    await markSession(metadataReference || reference, {
        status: 'paid',
        transactionId,
        paidAt: new Date()
    });

    return { status: 'recorded', donation: doc };
}

/**
 * Finds the session a webhook belongs to, by the reference we put in the
 * link's metadata or the transaction reference NardoPay sends back.
 */
async function findSession(reference) {
    if (!reference) { return null; }
    const found = await db.readRow({ reference }, DB_NAME, NARDO_SESSIONS);
    if (found && found.found) { return found.listing; }
    return null;
}

/**
 * Updates a session's state. A session that cannot be found is not an
 * error: the webhook may arrive for a link made outside this flow.
 */
async function markSession(reference, update) {
    if (!reference) { return; }
    const found = await db.readRow({ reference }, DB_NAME, NARDO_SESSIONS);
    if (!found || !found.found) { return; }
    await db.updateRow({ _id: found.listing._id }, update, DB_NAME, NARDO_SESSIONS);
}

async function listDonations({ status, page, pageSize }) {
    const query = STATUSES.indexOf(status) !== -1 ? { status } : {};
    const result = await db.readRowsPaged(query, DB_NAME, DONATIONS, page, pageSize || 25, { createdAt: -1 });
    if (!result || result.err) { throw new Error((result && result.message) || 'Failed to load donations'); }
    const counts = {};
    for (const s of STATUSES) {
        const r = await db.readRowsPaged({ status: s }, DB_NAME, DONATIONS, 1, 1);
        counts[s] = r && !r.err ? r.total : 0;
    }
    // goalValue is what a gift is actually worth toward the goal, so the
    // console can show that a gift in a currency with no rate is not counting.
    const settings = await getSettings();
    const items = result.listings.map((d) => Object.assign({}, d, { goalValue: giftValue(d, settings) }));
    return { items, total: result.total, counts };
}

async function updateDonation(id, input, adminName) {
    if (!ObjectId.isValid(id)) { throw new Error('Invalid donation ID'); }
    const existing = await db.readRow({ _id: new ObjectId(id) }, DB_NAME, DONATIONS);
    if (!existing || !existing.found) { return null; }

    const settings = await getSettings();
    const update = {};
    if (input.status !== undefined) {
        if (STATUSES.indexOf(input.status) === -1) { throw new Error('Invalid status'); }
        update.status = input.status;
        update.reviewedBy = adminName || null;
        update.reviewedAt = new Date();
    }
    if (input.name !== undefined) { update.name = cleanText(input.name, 60); }
    if (input.showName !== undefined) { update.showName = input.showName === true || input.showName === 'true'; }
    if (input.amount !== undefined) {
        const amount = Number(input.amount);
        if (!(amount > 0) || amount > 1e9) { throw new Error('Amount must be greater than zero'); }
        update.amount = Math.round(amount * 100) / 100;
    }
    if (input.currency !== undefined) { update.currency = cleanText(input.currency, 3).toUpperCase(); }
    if (input.method !== undefined) { update.method = METHODS.indexOf(input.method) !== -1 ? input.method : 'other'; }
    if (input.reference !== undefined) { update.reference = cleanText(input.reference, 80); }
    if (input.message !== undefined) { update.message = cleanText(input.message, 200); }
    if (input.donatedAt !== undefined) {
        const d = new Date(input.donatedAt);
        if (!isNaN(d.getTime())) { update.donatedAt = d; }
    }
    // Correcting the amount or the currency changes what the gift is worth, so
    // the stored conversion is recalculated. The gift keeps the rate it was
    // recorded at unless the currency itself changed.
    if (update.amount !== undefined || update.currency !== undefined) {
        const currency = update.currency || existing.listing.currency;
        const amount = update.amount !== undefined ? update.amount : Number(existing.listing.amount);
        const rate = (currency === existing.listing.currency && existing.listing.rate > 0)
            ? existing.listing.rate
            : rateFor(currency, settings);
        update.goalCurrency = settings.goalCurrency;
        update.rate = rate;
        update.goalAmount = rate > 0 ? Math.round((amount / rate) * 100) / 100 : 0;
    }
    if (!Object.keys(update).length) { throw new Error('Nothing to update'); }

    await db.updateRow({ _id: new ObjectId(id) }, update, DB_NAME, DONATIONS);
    const fresh = await db.readRow({ _id: new ObjectId(id) }, DB_NAME, DONATIONS);
    return fresh.listing;
}

async function deleteDonation(id) {
    if (!ObjectId.isValid(id)) { throw new Error('Invalid donation ID'); }
    await db.deleteRow({ _id: new ObjectId(id) }, DB_NAME, DONATIONS);
}

module.exports = {
    METHODS,
    STATUSES,
    getSettings,
    saveSettings,
    getSummary,
    addDonation,
    listDonations,
    updateDonation,
    deleteDonation,
    createNardopaySession,
    confirmNardopaySession,
    handleNardopayWebhook
};
