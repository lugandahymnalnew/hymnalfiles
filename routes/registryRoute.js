/**
 * Link Registry API
 *
 * A small store for one link and one piece of text, used as the source of
 * truth by an instance that makes a new link on every session.
 *
 *   GET    /api/registry/current      read the stored link and text
 *   POST   /api/registry/current      write a new link and text
 *   GET    /api/registry              list every slot
 *   DELETE /api/registry/current      empty one slot
 *
 * The key names the slot, so more than one thing can be kept side by side:
 *
 *   GET  /api/registry?key=current
 *   POST /api/registry  { "key": "current", "value": "...", "text": "..." }
 *
 * Mounted at "/api/registry" in app.js.
 */

const express = require('express');
const cors = require('cors');
const linkRegistry = require('../modules/linkRegistry');

const registryRoute = express.Router();

// Parsed per route, so this router never touches the body of anyone else's
// requests.
const jsonBody = express.json({ limit: '64kb' });

// The instance that reads and writes this may be a local script or another
// service, so the read and the write are open to anyone. The write only
// stores a link and a piece of text, and it is the owner's own tool, so
// there is nothing here worth protecting. The admin routes of this site are
// a separate matter and stay behind the admin token.
const openCors = cors({ origin: '*', methods: ['GET', 'POST', 'DELETE', 'OPTIONS'], allowedHeaders: ['Content-Type'] });

registryRoute.options('*', openCors);

// GET /api/registry/current - the stored link and text.
registryRoute.get('/current', openCors, async (req, res) => {
    try {
        const entry = await linkRegistry.getEntry(req.query.key);
        res.json({ success: true, data: entry });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// GET /api/registry - every slot that holds something.
registryRoute.get('/', openCors, async (_req, res) => {
    try {
        const entries = await linkRegistry.listEntries();
        res.json({ success: true, data: entries });
    } catch (error) {
        res.status(500).json({ success: false, message: error.message });
    }
});

// POST /api/registry/current - write a new link and text.
registryRoute.post('/current', openCors, jsonBody, async (req, res) => {
    try {
        const body = req.body || {};
        const entry = await linkRegistry.setEntry(body);
        res.json({ success: true, data: entry });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

// POST /api/registry - write to a named slot.
registryRoute.post('/', openCors, jsonBody, async (req, res) => {
    try {
        const body = req.body || {};
        const entry = await linkRegistry.setEntry(body);
        res.json({ success: true, data: entry });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

// DELETE /api/registry/current - empty one slot.
registryRoute.delete('/current', openCors, async (req, res) => {
    try {
        const removed = await linkRegistry.clearEntry(req.query.key);
        res.json({ success: true, data: { removed } });
    } catch (error) {
        res.status(400).json({ success: false, message: error.message });
    }
});

module.exports = registryRoute;
