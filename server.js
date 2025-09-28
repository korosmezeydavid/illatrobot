// Simple Express backend that fetches a target page and returns matches for query.
// Usage: GET /search?q=bőr&url=https://websim.com/@kdavid/illatorium
const express = require('express');
const fetch = require('node-fetch');
const cheerio = require('cheerio');
const helmet = require('helmet');

const app = express();
app.use(helmet());
app.use(express.json());

const PORT = process.env.PORT || 3000;
const DEFAULT_TARGET = process.env.TARGET_URL || 'https://websim.com/@kdavid/illatorium';

// Simple in-memory cache: { key: {ts, data} }
const cache = new Map();
const CACHE_TTL_MS = 30 * 1000; // 30s cache

// Very small per-IP rate-limit state
const rate = new Map();
const RATE_WINDOW_MS = 10 * 1000; // 10s window
const RATE_MAX = 8;

function ipFromReq(req){
  return req.headers['x-forwarded-for']?.split(',')[0]?.trim() || req.ip || 'anon';
}

app.get('/search', async (req, res) => {
  try {
    const q = (req.query.q || '').trim();
    const target = req.query.url || DEFAULT_TARGET;
    if (!q) return res.status(400).json({ error: 'Add ?q=your_term' });

    // rate limiting per IP
    const ip = ipFromReq(req);
    const now = Date.now();
    const rec = rate.get(ip) || { ts: now, count: 0 };
    if (now - rec.ts > RATE_WINDOW_MS) { rec.ts = now; rec.count = 0; }
    rec.count++;
    rate.set(ip, rec);
    if (rec.count > RATE_MAX) return res.status(429).json({ error: 'Too many requests' });

    const cacheKey = `${target}||${q.toLowerCase()}`;
    const cached = cache.get(cacheKey);
    if (cached && (Date.now() - cached.ts) < CACHE_TTL_MS) {
      return res.json({ fromCache: true, query: q, source: target, results: cached.data });
    }

    // fetch target page
    const resp = await fetch(target, { headers: { 'User-Agent': 'scent-bot/1.0 (+contact)' }, timeout: 15000 });
    if (!resp.ok) {
      return res.status(502).json({ error: 'Failed to fetch target', status: resp.status });
    }
    const html = await resp.text();

    // crude parse with cheerio
    const $ = cheerio.load(html);

    // Collect candidate nodes (text-containing tags)
    const nodes = [];
    $('a, h1, h2, h3, p, li, span, td').each((i, el) => {
      const text = $(el).text().replace(/\s+/g, ' ').trim();
      if (text && text.toLowerCase().includes(q.toLowerCase())) {
        // try to determine a link near this node
        let href = $(el).closest('a').attr('href') || $(el).attr('href') || null;
        if (href) {
          try { href = new URL(href, target).toString(); } catch(e){ /* leave as-is */ }
        }
        nodes.push({ title: text.slice(0,120), url: href || target, snippet: text.slice(0,400) });
      }
    });

    // If none found, fallback: search lines of raw HTML for the query
    if (nodes.length === 0) {
      const lines = html.split('\n').map(l => l.replace(/\s+/g,' ').trim());
      for (let i = 0; i < lines.length; i++) {
        if (lines[i].toLowerCase().includes(q.toLowerCase())) {
          const snippet = lines.slice(Math.max(0,i-2), i+3).join(' ').slice(0,400);
          nodes.push({ title: snippet.slice(0,120), url: target, snippet });
          if (nodes.length >= 10) break;
        }
      }
    }

    const results = nodes.slice(0, 20);
    cache.set(cacheKey, { ts: Date.now(), data: results });
    res.json({ fromCache: false, query: q, source: target, results });
  } catch (err) {
    console.error('Search error:', err);
    res.status(500).json({ error: 'Server error', message: err.message });
  }
});

// Small static frontend
app.use('/', express.static('public'));

app.listen(PORT, () => console.log(`PerfumeSearchBot listening on ${PORT}`));
