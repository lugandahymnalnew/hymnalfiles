/**
 * Donation Routes
 *
 * Public:
 *   GET  /api/donations/summary      goal, raised, percent, donor wall
 *   POST /api/donations/report       a donor says "I gave" (pending until approved)
 *   GET  /api/donations/nardopay/config   whether NardoPay is available
 *   POST /api/donations/nardopay/donate   create a NardoPay checkout for a donor
 *   POST /api/donations/nardopay/confirm  the donor's own status check
 *   WEBHOOK /api/donations/nardopay/webhook  NardoPay calls this to confirm a payment
 *    
 *
 * Admin (JWT, approved admin):
 *   GET    /api/admin/donations            list (?status=pending|approved|rejected&page=)
 *   POST   /api/admin/donations            record a donation (created approved)
 *   PATCH  /api/admin/donations/:id        approve / reject / edit
 *   DELETE /api/admin/donations/:id        remove
 *   GET    /api/admin/donations/settings   goal + already-raised + FX rates
 *   PUT    /api/admin/donations/settings   update the progress numbers
 *
 * Mounted at "/api" in app.js.
 */

const express = require('express');
const cors = require('cors');
const donationDb = require('../modules/donationDb');
const nardopay = require('../modules/nardopay');
const auth = require('../middleWares/auth');
const { PERMISSIONS } = require('../modules/roleAccess');

const donationRoute = express.Router();
// Parsed per route (not router-wide) so this router, mounted at /api, never
// touches the body of anyone else's requests.
const jsonBody = express.json({ limit: '20kb' });

// The webhook needs the request body as bytes, because NardoPay signs the
// exact bytes it sent. Parsing the JSON first and re-serialising it can
// change those bytes, and the signature then no longer matches. So this one
// route reads the raw body, and the signature is checked before the body is
// parsed.
//
// The type is "*/*" rather than "application/json" on purpose: the signature
// covers whatever bytes arrived, so the body must be captured whatever the
// content type says. A body that is not JSON is simply rejected later, when
// it fails to parse.
const rawJsonBody = express.raw({ type: () => true, limit: '100kb' });

// The Android app loads its pages from file:///android_asset, so its requests
// arrive with a null origin. Only the two public donor endpoints are opened to
// it; the admin endpoints stay same-origin.
const publicCors = cors({ origin: '*', methods: ['GET', 'POST', 'OPTIONS'], allowedHeaders: ['Content-Type'] });

// The preflight is opened for the donor endpoints only. The webhook is not
// one of them: it is called by NardoPay's own servers, so a browser has no
// business reaching it, and a preflight that answered for it would invite
// one.
donationRoute.options('/donations/summary', publicCors);
donationRoute.options('/donations/report', publicCors);
donationRoute.options('/donations/nardopay/config', publicCors);
donationRoute.options('/donations/nardopay/donate', publicCors);
donationRoute.options('/donations/nardopay/confirm', publicCors);

// --- tiny in-memory throttle for the public "I donated" form ---------------
// A gift is never dropped because of this: the donor has already paid, and a
// rejected report reads as "my money vanished". The limit only decides how
// much of a burst we acknowledge briefly, so it sits well above what one
// shared mobile-network address can produce.
// Resets on restart.
const REPORT_LIMIT = 20;
const REPORT_WINDOW_MS = 60 * 60 * 1000;
const reportHits = new Map();

function throttled(ip) {
    const now = Date.now();
    const hits = (reportHits.get(ip) || []).filter((t) => now - t < REPORT_WINDOW_MS);
    if (hits.length >= REPORT_LIMIT) {
        reportHits.set(ip, hits);
        return true;
    }
    hits.push(now);
    reportHits.set(ip, hits);
    if (reportHits.size > 5000) { reportHits.clear(); }
    return false;
}

function adminName(req) {
    return (req.user && (req.user.userName || req.user.email)) || 'admin';
}

// ---------------------------------------------------------------- public ----

donationRoute.get('/donations/summary', publicCors, async (_req, res) => {
    try {
        res.set('Cache-Control', 'public, max-age=60');
        res.json({ success: true, data: await donationDb.getSummary() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

donationRoute.post('/donations/report', publicCors, jsonBody, async (req, res) => {
    try {
        const body = req.body || {};
        // Honeypot: real people never fill this hidden field.
        if (body.website) {
            return res.json({ success: true, message: 'Thank you!' });
        }
        // The gift is recorded before the throttle is consulted. A donor who
        // has already paid must never be told the gift was lost, and mobile
        // networks share one public address between many donors, so a
        // throttle that drops reports punishes innocent people.
        await donationDb.addDonation(body, { source: 'self', approved: false });
        if (throttled(req.ip)) {
            return res.status(202).json({
                success: true,
                message: 'Thank you! We have recorded your gift. Confirming it against our payment records may take a little longer than usual.'
            });
        }
        res.status(201).json({
            success: true,
            message: 'Thank you! Your gift will show in the progress bar once it has been confirmed.'
        });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

// ----------------------------------------------------------------- admin ----

const adminOnly = [auth.requireAuth, (req, res, next) => {
    if (req.user.role !== 'admin') {
        return res.status(403).json({ success: false, message: 'Administrator access required' });
    }
    next();
}, auth.requirePermission(PERMISSIONS.DONATIONS_MANAGE)];

donationRoute.get('/admin/donations/settings', adminOnly, async (_req, res) => {
    try {
        res.json({ success: true, data: await donationDb.getSettings() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

donationRoute.put('/admin/donations/settings', adminOnly, jsonBody, async (req, res) => {
    try {
        const saved = await donationDb.saveSettings(req.body || {}, adminName(req));
        res.json({ success: true, data: saved, summary: await donationDb.getSummary() });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

donationRoute.get('/admin/donations', adminOnly, async (req, res) => {
    try {
        const data = await donationDb.listDonations({
            status: req.query.status,
            page: req.query.page,
            pageSize: 25
        });
        res.json({ success: true, data, summary: await donationDb.getSummary() });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

donationRoute.post('/admin/donations', adminOnly, jsonBody, async (req, res) => {
    try {
        const doc = await donationDb.addDonation(req.body || {}, {
            source: 'admin',
            approved: true,
            adminName: adminName(req)
        });
        res.status(201).json({ success: true, data: doc, summary: await donationDb.getSummary() });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

donationRoute.patch('/admin/donations/:id', adminOnly, jsonBody, async (req, res) => {
    try {
        const updated = await donationDb.updateDonation(req.params.id, req.body || {}, adminName(req));
        if (!updated) {
            return res.status(404).json({ success: false, message: 'Donation not found' });
        }
        res.json({ success: true, data: updated, summary: await donationDb.getSummary() });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

donationRoute.delete('/admin/donations/:id', adminOnly, async (req, res) => {
    try {
        await donationDb.deleteDonation(req.params.id);
        res.json({ success: true, summary: await donationDb.getSummary() });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

donationRoute.get('/donations/nardopay/config', publicCors, (_req, res) => {
    // The donate page asks this before it offers NardoPay, so a deployment
    // without a key shows the other rails rather than a button that cannot
    // work. The currency is the account currency, because that is what
    // NardoPay charges in whatever the donor chooses at checkout.
    res.json({
        success: true,
        data: {
            enabled: nardopay.isConfigured(),
            currency: nardopay.accountCurrency()
        }
    });
});

donationRoute.post('/donations/nardopay/donate', publicCors, jsonBody, async (req, res) => {
    try {
        if (!nardopay.isConfigured()) {
            return res.status(503).json({
                success: false,
                message: 'NardoPay is not available on this server at the moment.'
            });
        }
        const session = await donationDb.createNardopaySession(req.body || {});
        res.json({ success: true, data: session });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

donationRoute.post('/donations/nardopay/confirm', publicCors, jsonBody, async (req, res) => {
    try {
        const confirmed = await donationDb.confirmNardopaySession(req.body || {});
        if (!confirmed) {
            return res.status(404).json({ success: false, message: 'That payment was not found.' });
        }
        res.json({ success: true, data: confirmed });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

// The webhook is called by NardoPay's own servers, not by a browser, so it
// is not opened to CORS. The signature check is what makes it safe: a
// request without a valid signature changes nothing.
donationRoute.post('/donations/nardopay/webhook', rawJsonBody, async (req, res) => {
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    const signature = req.get('X-NardoPay-Signature') || '';

    if (!nardopay.verifyWebhookSignature(raw, signature)) {
        // 401 stops NardoPay's delivery worker from treating this as success,
        // and it tells the operator that a request arrived unverified.
        return res.status(401).json({ success: false, message: 'Invalid signature' });
    }

    // The body is parsed only now, after the bytes have been verified.
    const event = nardopay.parseWebhookEvent(raw);
    if (!event) {
        return res.status(400).json({ success: false, message: 'The webhook body could not be read' });
    }

    try {
        const result = await donationDb.handleNardopayWebhook(event);
        // 200 for everything the handler understood, including a repeat of an
        // event that was already recorded: a retry must not look like a
        // failure, or NardoPay would keep delivering it.
        res.json({ success: true, data: result });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

module.exports = donationRoute;
