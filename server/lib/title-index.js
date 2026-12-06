const fs = require('fs/promises');
const path = require('path');
const { ROOT } = require('./paths');
const { readArticles } = require('./store');
const { readProductIndex } = require('./product-store');

const TITLE_SCAN_BYTES = 24 * 1024;
const SCAN_BATCH_SIZE = 64;
const SKIP_FILES = new Set(['index.html']);

let scannedIndex = null;
let scanPromise = null;
let metadataIndex = null;
let metadataPromise = null;

function decodeEntities(value) {
  return String(value)
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;/g, "'")
    .replace(/&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)));
}

function normalizeTitle(title) {
  return decodeEntities(String(title || '').replace(/<[^>]*>/g, ' '))
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function cleanTitle(value) {
  return decodeEntities(String(value || '')
    .replace(/<[^>]*>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim())
    .replace(/\s+[–—-]\s+PRAMANA\s*Baja.*$/i, '')
    .replace(/\s+[–—-]\s+Pramana\s+Dwi\s+Jaya.*$/i, '')
    .trim();
}

function extractTitle(html) {
  const entryTitle = html.match(/<h1[^>]*class=["'][^"']*entry-title[^"']*["'][^>]*>([\s\S]*?)<\/h1>/i);
  if (entryTitle?.[1]) {
    const title = cleanTitle(entryTitle[1]);
    if (title) return title;
  }

  const heading = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  if (heading?.[1]) {
    const title = cleanTitle(heading[1]);
    if (title) return title;
  }

  const documentTitle = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  return documentTitle?.[1] ? cleanTitle(documentTitle[1]) : '';
}

async function readHtmlTitle(filePath) {
  let handle;
  try {
    handle = await fs.open(filePath, 'r');
    const buffer = Buffer.alloc(TITLE_SCAN_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, TITLE_SCAN_BYTES, 0);
    return extractTitle(buffer.toString('utf8', 0, bytesRead));
  } catch {
    return '';
  } finally {
    if (handle) await handle.close();
  }
}

function addToIndex(index, entry) {
  const key = normalizeTitle(entry.title);
  if (!key) return;

  const list = index.get(key) || [];
  if (!list.some((item) => item.slug === entry.slug)) {
    list.push(entry);
  }
  index.set(key, list);
}

async function scanWebsiteTitles() {
  const index = new Map();
  let files = [];

  try {
    const entries = await fs.readdir(ROOT, { withFileTypes: true });
    files = entries
      .filter((entry) => entry.isFile() && /\.html$/i.test(entry.name) && !SKIP_FILES.has(entry.name.toLowerCase()))
      .map((entry) => entry.name);
  } catch {
    return index;
  }

  for (let offset = 0; offset < files.length; offset += SCAN_BATCH_SIZE) {
    const batch = files.slice(offset, offset + SCAN_BATCH_SIZE);
    const results = await Promise.all(batch.map(async (name) => {
      const slug = name.replace(/\.html$/i, '');
      const title = await readHtmlTitle(path.join(ROOT, name));
      return title ? { slug, title } : null;
    }));

    for (const item of results) {
      if (item) addToIndex(index, item);
    }
  }

  return index;
}

async function getScannedIndex() {
  if (scannedIndex) return scannedIndex;
  if (!scanPromise) {
    scanPromise = scanWebsiteTitles()
      .then((index) => {
        scannedIndex = index;
        return index;
      })
      .finally(() => {
        scanPromise = null;
      });
  }
  return scanPromise;
}

async function buildMetadataIndex() {
  const index = new Map();

  try {
    const articles = await readArticles();
    for (const article of articles) {
      addToIndex(index, { ...article, source: article.source || 'admin' });
    }
  } catch {
    /* metadata belum tersedia */
  }

  try {
    const productIndex = await readProductIndex();
    for (const article of productIndex.articles) {
      addToIndex(index, { ...article, source: 'product' });
    }
  } catch {
    /* index produk belum tersedia */
  }

  return index;
}

async function getMetadataIndex() {
  if (metadataIndex) return metadataIndex;
  if (!metadataPromise) {
    metadataPromise = buildMetadataIndex()
      .then((index) => {
        metadataIndex = index;
        return index;
      })
      .finally(() => {
        metadataPromise = null;
      });
  }
  return metadataPromise;
}

/**
 * Remove a page from the cached scan. Used after rename/update/delete so a
 * stale title does not keep triggering duplicate warnings until restart.
 */
function forgetScannedSlug(slug) {
  metadataIndex = null;
  if (!scannedIndex || !slug) return;
  for (const [key, list] of scannedIndex.entries()) {
    const next = list.filter((item) => item.slug !== slug);
    if (next.length) scannedIndex.set(key, next);
    else scannedIndex.delete(key);
  }
}

async function findDuplicateTitles(title, { excludeSlug = '' } = {}) {
  const key = normalizeTitle(title);
  if (!key) return [];

  const matches = new Map();
  const addMatch = (entry, source) => {
    if (!entry || !entry.slug) return;
    if (excludeSlug && entry.slug === excludeSlug) return;
    const current = matches.get(entry.slug) || {};
    matches.set(entry.slug, {
      slug: entry.slug,
      title: entry.title || current.title || '',
      source: current.source || source,
    });
  };

  const [scanned, metadata] = await Promise.all([getScannedIndex(), getMetadataIndex()]);
  for (const item of scanned.get(key) || []) addMatch(item, 'website');
  for (const item of metadata.get(key) || []) addMatch(item, item.source || 'admin');

  return [...matches.values()]
    .sort((a, b) => String(a.title).localeCompare(String(b.title), 'id'))
    .slice(0, 5);
}

module.exports = {
  normalizeTitle,
  findDuplicateTitles,
  forgetScannedSlug,
  getScannedIndex,
};
