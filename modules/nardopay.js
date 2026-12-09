/**
 * NardoPay Client
 *
 * The NardoPay side of the donation path: creating a checkout link for a donor,
 * opening a checkout session, and verifying the webhook that NardoPay sends back
 * when a payment settles.
 *
 * Nothing here touches the database. The ledger lives in `donationDb`; this
 * module only speaks to NardoPay and reports what it said.
 *
 * NardoPay facts this is built against (see nardopay.com/openapi.json):
 *   Base        https://mczqwqsvumfsneoknlep.supabase.co/functions/v1
 *   Create link POST /create-payment-link-api
 *               Authorization: Bearer <NARDOPAY_API_KEY>
 *   Session     POST /create-checkout-session
 *   Webhook     POST to our webhook_url, signed with
 *               X-NardoPay-Signature: hex HMAC-SHA256 of the raw request bytes,
 *               keyed with NARDOPAY_WEBHOOK_SECRET.
 *
 * Two rules shape the code here:
 *
 *   The API key never leaves the server. It is read from the environment and
 *   is never sent to the browser. The donate page only ever receives a
 *   checkout address.
 *
 *   The webhook body is verified as bytes, not as parsed JSON. Re-serialising
 *   parsed JSON changes the bytes, and the signature no longer matches.
 */

const fetch = require('node-fetch');
const { createHmac, timingSafeEqual } = require('node:crypto');

const BASE_URL = process.env.NARDOPAY_API_BASE || 'https://mczqwqsvumfsneoknlep.supabase.co/functions/v1';
const CREATE_LINK_PATH = '/create-payment-link-api';
const CREATE_SESSION_PATH = '/create-checkout-session';

// How long we wait for NardoPay to answer. NardoPay times *our* webhook out
// after 10 seconds, so our own calls must not be slower than that or the
// donor is left waiting on a request that will be cut off.
const REQUEST_TIMEOUT_MS = 8000;

/**
 * Whether the integration can be used at all.
 *
 * The donate page asks this before it offers NardoPay, so a deployment that
 * has no key yet shows the other rails instead of a button that cannot work.
 */
function isConfigured() {
    return Boolean(apiKey() && webhookSecret());
}

function apiKey() {
    return String(process.env.NARDOPAY_API_KEY || '').trim();
}

function webhookSecret() {
    return String(process.env.NARDOPAY_WEBHOOK_SECRET || '').trim();
}

/**
 * The currency NardoPay charges in.
 *
 * The account currency wins over any currency the request asks for, so the
 * currency is read from the created link rather than guessed. Until a link
 * exists we report the account's own currency, which NardoPay returns as
 * "UGX" for this account.
 */
function accountCurrency() {
    return String(process.env.NARDOPAY_CURRENCY || 'UGX').toUpperCase();
}

/**
 * The address NardoPay posts the signed payment event to.
 *
 * This one must be right, because a link created without it produces a
 * checkout that takes money and never confirms: the gift would be paid and
 * nothing would record it. So it falls back to the site's own address rather
 * than to nothing.
 */
function webhookUrl() {
    const explicit = String(process.env.NARDOPAY_WEBHOOK_URL || '').trim();
    if (explicit) { return explicit; }

    const site = String(process.env.SITE_URL || process.env.APP_URL || '').trim().replace(/\/+$/, '');
    if (!site) { return ''; }
    return `${site}/api/donations/nardopay/webhook`;
}

/**
 * The address the donor is returned to after paying.
 *
 * The page reads "thanks=1" from the address and then asks the server what
 * it knows about the gift, so a donor who comes straight back is thanked
 * rather than left wondering.
 */
function redirectUrl() {
    const explicit = String(process.env.NARDOPAY_REDIRECT_URL || '').trim();
    if (explicit) { return explicit; }

    const site = String(process.env.SITE_URL || process.env.APP_URL || '').trim().replace(/\/+$/, '');
    if (!site) { return ''; }
    return `${site}/src/pages/mpagila.html?thanks=1`;
}

/**
 * Turns a NardoPay failure into an error whose message can be shown to a
 * donor. The raw body may contain the account's own details, so only the
 * error code and message are kept.
 */
function nardoError(status, body) {
    const code = (body && body.error) || 'NARDOPAY_ERROR';
    const message = (body && body.message) || `NardoPay request failed (${status})`;
    const error = new Error(message);
    error.code = code;
    error.status = status;
    return error;
}

/**
 * Posts JSON to NardoPay with the API key attached.
 */
async function post(path, body) {
    const key = apiKey();
    if (!key) {
        const error = new Error('NardoPay is not configured on this server.');
        error.code = 'NOT_CONFIGURED';
        throw error;
    }

    let response;
    try {
        response = await fetch(`${BASE_URL}${path}`, {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${key}`,
                'Content-Type': 'application/json'
            },
            body: JSON.stringify(body),
            timeout: REQUEST_TIMEOUT_MS
        });
    } catch (error) {
        const wrapped = new Error('We could not reach NardoPay just now. Please try again in a moment.');
        wrapped.code = 'NETWORK_ERROR';
        wrapped.cause = error;
        throw wrapped;
    }

    let payload = null;
    try {
        payload = await response.json();
    } catch (_error) {
        payload = null;
    }

    if (!response.ok) {
        throw nardoError(response.status, payload);
    }
    return payload || {};
}

/**
 * Creates a donation link for one donor.
 *
 * A link is created per gift because the donor's own details travel in
 * `metadata`, and NardoPay echoes that metadata back in the webhook. That is
 * what lets the webhook attach the gift to the right donor record.
 *
 * NardoPay has no idempotency key: a request that times out may still have
 * created a link, so the caller must not simply retry a failure blindly. The
 * caller in `donationDb` checks for an existing session first.
 *
 * @param {Object} options
 * @param {number} options.amount          The amount the donor is giving.
 * @param {string} [options.currency]      Defaults to the account currency.
 * @param {string} [options.title]          The link title. Required by NardoPay.
 * @param {string} [options.description]
 * @param {Object} [options.metadata]       Echoed back in the webhook.
 * @param {string} [options.webhookUrl]     Where NardoPay posts the event.
 * @param {string} [options.redirectUrl]    Where the donor returns afterwards.
 * @param {string} [options.thankYouMessage]
 * @returns {Promise<{linkId: string, linkCode: string, url: string, currency: string}>}
 */
async function createDonationLink(options) {
    const amount = Number(options.amount);
    if (!(amount > 0)) {
        throw new Error('Amount must be greater than zero');
    }

    const body = {
        link_type: 'donation',
        title: String(options.title || 'Donation').slice(0, 120),
        description: options.description ? String(options.description).slice(0, 500) : undefined,
        goal_amount: amount,
        // The currency is only a fallback: NardoPay charges in the account
        // currency. It is sent so the link is still readable if the account
        // ever changes.
        currency: String(options.currency || accountCurrency()).toUpperCase(),
        metadata: options.metadata || {},
        webhook_url: options.webhookUrl || undefined,
        redirect_url: options.redirectUrl || undefined,
        thank_you_message: options.thankYouMessage || undefined
    };

    // NardoPay rejects undefined members rather than ignoring them.
    Object.keys(body).forEach((key) => { if (body[key] === undefined) { delete body[key]; } });

    const result = await post(CREATE_LINK_PATH, body);
    if (!result.url) {
        const error = new Error('NardoPay did not return a checkout address.');
        error.code = 'NO_URL';
        throw error;
    }

    return {
        linkId: result.link_id || null,
        linkCode: result.link_code || null,
        url: result.url,
        currency: String(result.currency || body.currency || accountCurrency()).toUpperCase()
    };
}

/**
 * Opens a checkout session for one donor on an existing link.
 *
 * A session is single-use and expires (24 hours by default). It carries the
 * donor's name and email into the checkout and gives NardoPay a reference to
 * put in the webhook.
 *
 * @param {Object} options
 * @param {string} options.linkCode
 * @param {string} options.email            Required by NardoPay.
 * @param {string} [options.name]
 * @param {string} [options.phone]          E.164, e.g. +256700000000.
 * @param {string} [options.clientReferenceId]  Our id for this gift.
 * @param {Object} [options.metadata]
 * @param {string} [options.successUrl]
 * @param {string} [options.cancelUrl]
 * @returns {Promise<{id: string, url: string, status: string, expiresAt: string}>}
 */
async function createCheckoutSession(options) {
    const linkCode = String(options.linkCode || '').trim();
    if (!linkCode) {
        throw new Error('A NardoPay link code is required');
    }
    const email = String(options.email || '').trim();
    if (!email) {
        throw new Error('An email address is required to open the checkout');
    }

    const body = {
        link_code: linkCode,
        customer: {
            email,
            name: options.name ? String(options.name).slice(0, 80) : undefined,
            phone: options.phone ? String(options.phone).slice(0, 20) : undefined
        },
        client_reference_id: options.clientReferenceId ? String(options.clientReferenceId).slice(0, 200) : undefined,
        metadata: options.metadata || {},
        success_url: options.successUrl || undefined,
        cancel_url: options.cancelUrl || undefined
    };

    Object.keys(body).forEach((key) => { if (body[key] === undefined) { delete body[key]; } });
    if (body.customer) {
        Object.keys(body.customer).forEach((key) => { if (body.customer[key] === undefined) { delete body.customer[key]; } });
    }

    const result = await post(CREATE_SESSION_PATH, body);
    if (!result.url) {
        const error = new Error('NardoPay did not return a checkout address.');
        error.code = 'NO_URL';
        throw error;
    }

    return {
        id: result.id || null,
        url: result.url,
        status: result.status || 'open',
        expiresAt: result.expires_at || null
    };
}

/**
 * Reads a checkout session back from NardoPay.
 *
 * This is how the donate page learns that a gift was paid for when the
 * webhook has not arrived yet. It is a status check, not a source of truth:
 * the gift is only marked approved once the signed webhook confirms it.
 *
 * @param {string} sessionId
 * @returns {Promise<Object|null>} the session, or null when it is not found.
 */
async function readCheckoutSession(sessionId) {
    const id = String(sessionId || '').trim();
    if (!id) { return null; }

    const key = apiKey();
    if (!key) { return null; }

    let response;
    try {
        response = await fetch(`${BASE_URL}${CREATE_SESSION_PATH}?id=${encodeURIComponent(id)}`, {
            method: 'GET',
            headers: { Authorization: `Bearer ${key}` },
            timeout: REQUEST_TIMEOUT_MS
        });
    } catch (_error) {
        return null;
    }

    if (!response.ok) { return null; }
    try {
        return await response.json();
    } catch (_error) {
        return null;
    }
}

/**
 * Verifies the signature NardoPay puts on a webhook.
 *
 * The signature is a hexadecimal HMAC-SHA256 of the *exact* request bytes,
 * keyed with the account's webhook secret. The comparison is constant-time,
 * so a wrong signature cannot be discovered one character at a time.
 *
 * @param {Buffer} rawBody    The unchanged request body.
 * @param {string} signature  The X-NardoPay-Signature header.
 * @param {string} [secret]   Defaults to the configured webhook secret.
 * @returns {boolean}
 */
function verifyWebhookSignature(rawBody, signature, secret) {
    const key = String(secret || webhookSecret() || '').trim();
    if (!key) { return false; }
    if (!Buffer.isBuffer(rawBody)) { return false; }
    if (typeof signature !== 'string' || !/^[a-f0-9]{64}$/i.test(signature.trim())) { return false; }

    const expected = createHmac('sha256', key).update(rawBody).digest();
    const received = Buffer.from(signature.trim(), 'hex');
    if (received.length !== expected.length) { return false; }
    return timingSafeEqual(received, expected);
}

/**
 * Turns the raw webhook body into the fields the ledger needs.
 *
 * The body is parsed only after the signature has been checked, and the
 * result is a plain object with a fixed shape. Anything unexpected is left
 * out rather than passed through, so a change on NardoPay's side cannot make
 * an unexpected field reach the database.
 *
 * @param {Buffer|string} rawBody
 * @returns {{event: string, transactionId: string, reference: string, amount: number,
 *            currency: string, status: string, payerEmail: string, payerName: string,
 *            metadata: Object}}
 */
function parseWebhookEvent(rawBody) {
    let payload;
    try {
        payload = JSON.parse(Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || ''));
    } catch (_error) {
        return null;
    }
    if (!payload || typeof payload !== 'object') { return null; }

    const metadata = (payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata))
        ? payload.metadata
        : {};

    const amount = Number(payload.amount);

    return {
        event: String(payload.event || '').slice(0, 60),
        transactionId: String(payload.transaction_id || '').slice(0, 80),
        reference: String(payload.reference || '').slice(0, 80),
        amount: Number.isFinite(amount) ? amount : 0,
        currency: String(payload.currency || '').toUpperCase().slice(0, 3),
        status: String(payload.status || '').slice(0, 40),
        payerEmail: String(payload.payer_email || '').slice(0, 120),
        payerName: String(payload.payer_name || '').slice(0, 80),
        metadata
    };
}

module.exports = {
    BASE_URL,
    accountCurrency,
    webhookUrl,
    redirectUrl,
    isConfigured,
    createDonationLink,
    createCheckoutSession,
    readCheckoutSession,
    verifyWebhookSignature,
    parseWebhookEvent
};
