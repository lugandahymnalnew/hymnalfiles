// Read-only language API. Existing hymn endpoints and collections remain intact.
const express = require('express');
const db = require('../modules/mongoDBApi');
const router = express.Router();
const DB = 'lugandaHymnal';
const defaults = [
  { code: 'lg', name: 'Luganda', collection: 'luganda', childrenCollection: 'children', lyricsField: 'lyrics', titleField: 'song', numberField: 'number', required: true },
  { code: 'en', name: 'English', collection: 'english', lyricsField: 'english', titleField: 'title', numberField: 'number', required: false }
];

async function catalog() {
  const result = await db.readRows({ enabled: true }, DB, 'languages');
  if (!result || result.err) throw new Error('Language catalog unavailable');
  // The built-in mappings preserve compatibility with the current collections.
  const byCode = new Map(defaults.map(language => [language.code, language]));
  for (const language of result.listings) {
    if (typeof language.code !== 'string' || !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(language.code)) continue;
    const code = language.code.toLowerCase();
    const childrenCollection = typeof language.childrenCollection === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(language.childrenCollection) ? language.childrenCollection : null;
    if (byCode.has(code)) {
      // Preserve the existing Luganda mapping; English can be registered later.
      if (code === 'en' && childrenCollection) byCode.get(code).childrenCollection = childrenCollection;
      continue;
    }
    if (typeof language.name !== 'string' || !language.name.trim() || typeof language.collection !== 'string' || !/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(language.collection)) continue;
    byCode.set(code, { code, name: language.name, collection: language.collection, childrenCollection, lyricsField: 'lyrics', titleField: 'title', numberField: 'number', required: false });
  }
  return [...byCode.values()];
}

router.get('/languages', async (_req, res) => {
  try {
    const languages = await catalog();
    res.json({ data: languages.map(({ code, name, required, childrenCollection }) => ({ code, name, required, collections: childrenCollection ? ['main', 'children'] : ['main'] })) });
  } catch (_) { res.status(503).json({ error: 'Language catalog unavailable' }); }
});

function resolveCollection(req, res, language) {
  const category = req.query.collection === undefined ? 'main' : req.query.collection;
  if (category !== 'main' && category !== 'children') { res.status(400).json({ error: 'Invalid collection' }); return null; }
  const collection = category === 'children' ? language.childrenCollection : language.collection;
  if (!collection) { res.status(404).json({ error: 'Language unavailable for this collection' }); return null; }
  return { category, collection };
}

router.get('/languages/:code/songs', async (req, res) => {
  try {
    const language = (await catalog()).find(item => item.code === req.params.code.toLowerCase());
    if (!language) return res.status(404).json({ error: 'Language not found' });
    const selection = resolveCollection(req, res, language);
    if (!selection) return;
    const result = await db.readRows({}, DB, selection.collection);
    if (!result || result.err) return res.status(503).json({ error: 'Songs unavailable' });
    let englishTitles = new Map();
    if (language.code === 'en' && selection.category === 'main') {
      const luganda = await db.readRows({}, DB, 'luganda');
      if (!luganda || luganda.err) return res.status(503).json({ error: 'Songs unavailable' });
      englishTitles = new Map(luganda.listings.map(song => [String(song.number), song.EngTit || '']));
    }
    const songs = result.listings.map(song => ({
      number: String(song[language.numberField] ?? ''),
      title: song[selection.category === 'children' && language.code === 'en' ? 'title' : language.titleField] || englishTitles.get(String(song[language.numberField])) || '',
      lyrics: song[selection.category === 'children' && language.code === 'en' ? 'lyrics' : language.lyricsField] || {},
      language: language.code,
      collection: selection.category
    }));
    res.json({ data: songs });
  } catch (_) { res.status(503).json({ error: 'Songs unavailable' }); }
});

// Re-read the boundary timestamp on the next request to avoid missing records
// whose updatedAt values have the same millisecond. Clients should upsert.
router.get('/languages/:code/corrections', async (req, res) => {
  try {
    const syncFrom = new Date().toISOString();
    const language = (await catalog()).find(item => item.code === req.params.code.toLowerCase());
    if (!language) return res.status(404).json({ error: 'Language not found' });
    const selection = resolveCollection(req, res, language);
    if (!selection) return;
    const query = {};
    if (req.query.since !== undefined) {
      if (typeof req.query.since !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(req.query.since) || Number.isNaN(Date.parse(req.query.since))) return res.status(400).json({ error: 'since must be a UTC ISO timestamp' });
      query.updatedAt = { $gte: new Date(req.query.since) };
    }
    if (req.query.number !== undefined) {
      if (typeof req.query.number !== 'string' || !/^\d{1,3}[a-z]?$/i.test(req.query.number)) return res.status(400).json({ error: 'Invalid hymn number' });
      query.number = req.query.number;
    }
    const result = await db.readRows(query, DB, selection.collection);
    if (!result || result.err) return res.status(503).json({ error: 'Corrections unavailable' });
    let englishTitles = new Map();
    let songs = result.listings;
    if (language.code === 'en' && selection.category === 'main') {
      const luganda = await db.readRows({}, DB, 'luganda');
      if (!luganda || luganda.err) return res.status(503).json({ error: 'Corrections unavailable' });
      englishTitles = new Map(luganda.listings.map(song => [String(song.number), song.EngTit || '']));
      // English titles may live in Luganda records, so a change there also
      // requires resending the corresponding English song.
      if (query.updatedAt) {
        const changedTitles = new Set(luganda.listings.filter(song => song.updatedAt && new Date(song.updatedAt) >= query.updatedAt.$gte).map(song => String(song.number)));
        if (changedTitles.size) {
          const allEnglish = await db.readRows(req.query.number ? { number: req.query.number } : {}, DB, language.collection);
          if (!allEnglish || allEnglish.err) return res.status(503).json({ error: 'Corrections unavailable' });
          const byNumber = new Map(songs.map(song => [String(song.number), song]));
          for (const song of allEnglish.listings) if (changedTitles.has(String(song.number))) byNumber.set(String(song.number), song);
          songs = [...byNumber.values()];
        }
      }
    }
    const data = songs.map(song => ({
      number: String(song[language.numberField] ?? ''),
      title: song[selection.category === 'children' && language.code === 'en' ? 'title' : language.titleField] || englishTitles.get(String(song[language.numberField])) || '',
      lyrics: song[selection.category === 'children' && language.code === 'en' ? 'lyrics' : language.lyricsField] || {},
      language: language.code,
      collection: selection.category,
      updatedAt: song.updatedAt || null
    }));
    res.json({ data, count: data.length, syncFrom });
  } catch (_) { res.status(503).json({ error: 'Corrections unavailable' }); }
});

module.exports = router;
