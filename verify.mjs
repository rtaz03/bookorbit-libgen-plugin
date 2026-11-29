/**
 * Exercises the LibGen plugin against responses saved from a live mirror, so the mapping is
 * tested on the shapes the mirror actually serves rather than on fixtures written to match it.
 *
 * Fixtures in ./fixtures/, captured from libgen.li:
 *   search.html   - GET /index.php?req=frankenstein&curtab=f
 *                   (note: the page advertises the full id list for a query, several hundred
 *                    ids; the plugin's MAX_RESULTS cap is what keeps the json.php request
 *                    under the server's request-line limit)
 *   records.json  - GET /json.php?object=f&ids=<first 20 ids from search.html>
 *                   (the plugin sends exactly these 20; a capture with the whole list 414s)
 *   ads.html      - GET /ads.php?md5=<first usable md5 in records.json>
 *
 * To recapture: run the search URL with the plugin's UA and Accept: text/html; take the
 * first 20 ids out of the json.php?object=f&ids=… link it embeds; fetch records from
 * json.php?object=f&ids=<those 20>; pick the first record with a well-formed md5 and a
 * mapped extension; fetch ads.php?md5=<that md5>. The ads fixture must belong to the same
 * md5 as the search, which the resolveFile() block below checks before asserting anything.
 *
 * Run with: node verify.mjs
 */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import plugin from './index.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const fixture = name => {
  try {
    return readFileSync(join(here, 'fixtures', name), 'utf8');
  } catch {
    console.error(
      `Missing fixture: fixtures/${name}. See the header comment for how to capture it.`,
    );
    process.exit(1);
  }
};

const SEARCH_HTML = fixture('search.html');
const RECORDS_JSON = fixture('records.json');
const ADS_HTML = fixture('ads.html');

const RECORDS = JSON.parse(RECORDS_JSON);
const SEARCHED_IDS = (() => {
  const m =
    /(?:\/)?json\.php\?object=f(?:&amp;|&)ids=([0-9]+(?:,[0-9]+)*)/.exec(
      SEARCH_HTML,
    );
  return m ? m[1].split(',') : [];
})();
const USABLE_FORMATS = new Set([
  'epub',
  'pdf',
  'mobi',
  'azw3',
  'fb2',
  'djvu',
  'cbr',
  'cbz',
  'txt',
  'rtf',
  'doc',
  'docx',
]);
const isUsable = rec =>
  /^[a-f0-9]{32}$/i.test(String(rec?.md5 ?? '')) &&
  USABLE_FORMATS.has(String(rec?.extension ?? '').toLowerCase());

const FIRST_USABLE_MD5 = (() => {
  for (const id of SEARCHED_IDS)
    if (isUsable(RECORDS[id])) return String(RECORDS[id].md5).toLowerCase();
  return null;
})();

// The md5 the ads fixture was captured for. If it does not match the first usable md5 in
// records.json, the fixtures are incoherent and the resolveFile tests cannot be trusted.
const ADS_MD5 = (() => {
  const m = /get\.php\?md5=([a-f0-9]{32})/i.exec(ADS_HTML);
  return m ? m[1].toLowerCase() : null;
})();

let pass = 0;
let fail = 0;
const ok = (name, condition, extra) => {
  if (condition) {
    pass++;
    console.log(`  ok  ${name}`);
  } else {
    fail++;
    console.log(`  FAIL ${name}`, extra ?? '');
  }
};

function makeHost(responder) {
  const reqs = [];
  return {
    reqs,
    get calls() {
      return reqs.map(r => r.url);
    },
    fetch: async (url, init) => {
      reqs.push({ url, init });
      return responder(new URL(url), init);
    },
    logger: { log: () => {}, warn: () => {} },
    // Mirrors server/src/modules/book-request/indexers/search-text.ts
    buildSearchText: q => [q.title, q.author].filter(Boolean).join(' '),
    saveCredential: async () => {},
    fail: (code, message) => Object.assign(new Error(message), { code }),
  };
}

const res = (body, init = {}) =>
  new Response(body, {
    status: init.status ?? 200,
    headers: init.headers ?? {},
  });
const cfg = (over = {}) => ({
  id: 5,
  name: 'Library Genesis',
  priority: 1,
  baseUrl: 'https://libgen.li',
  credential: null,
  allowPrivateAddress: false,
  categories: { ebook: [], audiobook: [] },
  seedRatioGoal: null,
  seedTimeMinutes: null,
  settings: null,
  ...over,
});
const query = (over = {}) => ({
  title: 'Frankenstein',
  author: 'Mary Shelley',
  isbn13: null,
  mediaKind: 'ebook',
  language: null,
  limit: 30,
  ...over,
});

/** Routes each URL to the fixture (or synthetic body) the test wants that phase to see. */
const routes = (over = {}) => {
  const page = over.page ?? SEARCH_HTML;
  const records = over.records ?? RECORDS_JSON;
  const ads = over.ads ?? ADS_HTML;
  return url => {
    if (url.pathname.endsWith('/index.php'))
      return over.pageResponse ? over.pageResponse() : res(page);
    if (url.pathname.endsWith('/json.php'))
      return over.recordsResponse ? over.recordsResponse() : res(records);
    if (url.pathname.endsWith('/ads.php'))
      return over.adsResponse ? over.adsResponse() : res(ads);
    return res('', { status: 404 });
  };
};
const search = (host, over = {}) =>
  plugin.search(query(over), cfg(over.cfg), host, AbortSignal.timeout(5000));

console.log('declaration');
ok(
  'needs no credential',
  plugin.requiresCredential === false && plugin.credentialKind === null,
);
ok(
  'carries ebooks and nothing else',
  JSON.stringify(plugin.mediaKinds) === '["ebook"]',
);
ok(
  'joins no swarm and uses no categories',
  plugin.seedsBack === false && plugin.usesCategories === false,
);
ok('targets the contract this build speaks', plugin.apiVersion === 1);
ok('plugin version', plugin.version === '0.1.1');
// A single manifest would point at a dead host as often as a live one.
ok('declares no signed update channel', plugin.update === undefined);
// A stale default would look like a plugin bug rather than a dead domain.
ok(
  'ships no default base URL and says what to put there',
  plugin.defaultBaseUrl === '' && /ads\.php|get\.php/i.test(plugin.baseUrlHint),
);

console.log('search requests');
{
  const host = makeHost(routes());
  await search(host);
  ok(
    'makes two requests: the search page, then the batched records',
    host.calls.length === 2 &&
      new URL(host.calls[0]).pathname === '/index.php' &&
      new URL(host.calls[1]).pathname === '/json.php',
  );

  const page = new URL(host.calls[0]);
  ok('searches the files tab', page.searchParams.get('curtab') === 'f');
  ok(
    'asks for the search text',
    page.searchParams.get('req') === 'Frankenstein Mary Shelley',
  );
  ok(
    'states a browser Accept and a browser User-Agent',
    host.reqs[0].init.headers.Accept === 'text/html' &&
      /^Mozilla\//.test(host.reqs[0].init.headers['User-Agent']),
  );

  const json = new URL(host.calls[1]);
  ok(
    'asks for files and not editions',
    json.searchParams.get('object') === 'f',
  );
  ok(
    'uses the first 20 ids the page advertised, in page order',
    json.searchParams.get('ids') === SEARCHED_IDS.slice(0, 20).join(','),
  );
  ok(
    'states a JSON Accept',
    host.reqs[1].init.headers.Accept === 'application/json',
  );
}
{
  // A mirror under a sub-path has to link to itself, not to the domain root.
  const host = makeHost(routes());
  await plugin.search(
    query(),
    cfg({ baseUrl: 'https://example.com/mirror' }),
    host,
  );
  ok(
    "keeps a mirror's sub-path",
    new URL(host.calls[0]).pathname === '/mirror/index.php' &&
      new URL(host.calls[1]).pathname === '/mirror/json.php',
  );
}
{
  // Nothing to search for means no request to the mirror.
  const host = makeHost(routes());
  const out = await plugin.search(
    query({ title: '', author: '' }),
    cfg(),
    host,
  );
  ok(
    'returns empty and asks nothing without a title or author',
    out.length === 0 && host.calls.length === 0,
  );
}

console.log('ids parsing');
{
  const page = '<a href="json.php?object=f&amp;ids=100,200,100,300">JSON</a>';
  const records = {
    100: {
      md5: 'a'.repeat(32),
      extension: 'epub',
      filesize: 1,
      locator: 'A - One.epub',
    },
    200: {
      md5: 'b'.repeat(32),
      extension: 'pdf',
      filesize: 2,
      locator: 'B - Two.pdf',
    },
    300: {
      md5: 'c'.repeat(32),
      extension: 'txt',
      filesize: 3,
      locator: 'C - Three.txt',
    },
  };
  const host = makeHost(routes({ page, records: JSON.stringify(records) }));
  await search(host);
  const ids = new URL(host.calls[1]).searchParams.get('ids');
  ok(
    'accepts escaped ampersands and relative hrefs, and dedupes',
    ids === '100,200,300',
    ids,
  );
}
{
  // A page with no ids= link is not an empty catalogue, it is a page this plugin cannot read.
  const host = makeHost(() => res('<html>blocked</html>'));
  const out = await search(host);
  ok(
    'makes no second request when the page advertises no ids',
    host.calls.length === 1 && out.length === 0,
  );
}

console.log('releases');
{
  const host = makeHost(routes());
  const releases = await search(host);
  ok('returns at least one release from the real fixture', releases.length > 0);

  for (const r of releases) {
    ok(
      `"${r.title}" carries an md5 guid, a format and a real size`,
      /^[a-f0-9]{32}$/.test(r.guid) &&
        typeof r.format === 'string' &&
        r.sizeBytes > 0,
    );
    ok(
      `"${r.title}" reports no swarm rather than zero`,
      r.seeders === null && r.leechers === null,
    );
    ok(
      `"${r.title}" defers the download until grab time`,
      r.downloadUrl === undefined,
    );
    ok(
      `"${r.title}" is free and single-file`,
      r.freeleech === true && r.primaryFileCount === 1,
    );
    ok(
      `"${r.title}" links the detail page on the mirror`,
      typeof r.infoUrl === 'string' &&
        r.infoUrl.endsWith(`/book/index.php?md5=${r.guid}`),
    );
  }

  // Release order must follow the page, not whatever json.php happened to key its object with.
  const first = releases[0];
  const firstRecordId = SEARCHED_IDS.find(id => isUsable(RECORDS[id]));
  ok(
    'orders releases by the page order',
    first.guid === String(RECORDS[firstRecordId].md5).toLowerCase(),
  );
}
{
  // The locator carries both author and title, and the plugin splits them once.
  const records = {
    1: {
      md5: 'a'.repeat(32),
      extension: 'epub',
      filesize: 100,
      locator:
        'Mary Shelley [Shelley, Mary] - Frankenstein (1818, Lackington).epub',
    },
  };
  const page = '<a href="/json.php?object=f&ids=1">JSON</a>';
  const host = makeHost(routes({ page, records: JSON.stringify(records) }));
  const [rel] = await search(host);
  ok('reads the author out of the locator', rel.author === 'Mary Shelley');
  ok(
    'reads the title out of the locator, without the publication bracket',
    rel.bookTitle === 'Frankenstein',
  );
}

console.log('backfill and limits');
{
  // Two unusable records ahead of three good ones. The good ones must fill the limit.
  const records = {
    1: { md5: '', extension: 'epub', filesize: 1, locator: 'X - Bad md5.epub' },
    2: {
      md5: 'a'.repeat(32),
      extension: 'xyz',
      filesize: 2,
      locator: 'X - Bad ext.xyz',
    },
    3: {
      md5: 'b'.repeat(32),
      extension: 'epub',
      filesize: 3,
      locator: 'A - One.epub',
    },
    4: {
      md5: 'c'.repeat(32),
      extension: 'pdf',
      filesize: 4,
      locator: 'B - Two.pdf',
    },
    5: {
      md5: 'd'.repeat(32),
      extension: 'txt',
      filesize: 5,
      locator: 'C - Three.txt',
    },
  };
  const page = '<a href="/json.php?object=f&ids=1,2,3,4,5">JSON</a>';
  const host = makeHost(routes({ page, records: JSON.stringify(records) }));
  const out = await search(host, { limit: 3 });
  ok(
    'backfills over unusable records to fill the requested limit',
    out.length === 3 &&
      out.every(r =>
        ['b'.repeat(32), 'c'.repeat(32), 'd'.repeat(32)].includes(r.guid),
      ),
    out.map(r => r.guid),
  );
}
{
  const host = makeHost(routes());
  await search(host, { limit: 300 });
  const asked = new URL(host.calls[1]).searchParams.get('ids').split(',');
  ok('caps what it asks the mirror for', asked.length === 20);
}
{
  const host = makeHost(routes());
  const out = await search(host, { limit: undefined });
  ok(
    'survives an omitted limit rather than returning NaN results',
    Array.isArray(out) && out.length > 0 && out.length <= 20,
  );
}

console.log('abort');
{
  // If the host aborts after the search page but before the records call, the second request must
  // not be sent. This is the case a hung mirror plus a picker refresh would trigger.
  const ac = new AbortController();
  const host = makeHost(url => {
    if (url.pathname.endsWith('/index.php')) {
      ac.abort();
      return res(SEARCH_HTML);
    }
    return res(RECORDS_JSON);
  });
  const out = await plugin.search(query(), cfg(), host, ac.signal);
  ok(
    'skips the records call when aborted after the search page',
    host.calls.length === 1 && out.length === 0,
  );
}
{
  const host = makeHost(routes());
  await search(host);
  ok(
    'threads the abort signal to the records call',
    host.reqs[1].init.signal instanceof AbortSignal,
  );
}

console.log('failures');
{
  const err = await search(makeHost(() => res('', { status: 429 }))).catch(
    e => e,
  );
  ok(
    'reports rate limiting as its own failure',
    err.code === 'throttled',
    err.message,
  );
}
{
  const err = await search(makeHost(() => res('', { status: 403 }))).catch(
    e => e,
  );
  ok(
    'reports a block as unauthorized',
    err.code === 'unauthorized',
    err.message,
  );
}
{
  const err = await search(makeHost(() => res('', { status: 503 }))).catch(
    e => e,
  );
  ok(
    'reports any other refusal as an error',
    err.code === 'error',
    err.message,
  );
}
{
  // A mirror that answers its own JSON endpoint with HTML is broken, not empty. Treating it as
  // "no results" would make every book look uncatalogued behind a block page.
  const err = await search(
    makeHost(url =>
      url.pathname.endsWith('/index.php')
        ? res(SEARCH_HTML)
        : res('<html>blocked</html>'),
    ),
  ).catch(e => e);
  ok(
    'reports a JSON endpoint answering with HTML as an error',
    err.code === 'error' && /not a LibGen record set/.test(err.message),
    err.message,
  );
}
{
  const err = await search(
    makeHost(() =>
      Promise.reject(
        Object.assign(new Error('aborted'), { name: 'TimeoutError' }),
      ),
    ),
  ).catch(e => e);
  ok('reports a timeout as a timeout', err.code === 'timeout', err.message);
}
{
  const err = await search(
    makeHost(() => Promise.reject(new Error('getaddrinfo ENOTFOUND'))),
  ).catch(e => e);
  ok(
    'reports an unreachable mirror as unreachable',
    err.code === 'unreachable',
    err.message,
  );
}
{
  // A malformed base URL is a configuration problem, and it must not escape as a raw TypeError.
  const err = await plugin
    .search(query(), cfg({ baseUrl: 'not a url' }), makeHost(routes()))
    .catch(e => e);
  ok(
    'reports a malformed base URL as a configuration error',
    err.code === 'error' && /invalid base URL/.test(err.message),
    err.message,
  );
}
{
  // A mirror that answers but nothing parses out of it is not a broken indexer.
  ok(
    'returns empty rather than failing when records are absent',
    (await search(makeHost(routes({ records: '{}' })))).length === 0,
  );
}

console.log('resolveFile()');
if (ADS_MD5 === null || !FIRST_USABLE_MD5 || ADS_MD5 !== FIRST_USABLE_MD5) {
  console.log(
    '  FAIL fixtures/ads.html does not match the first usable md5 in records.json',
  );
  console.log(`       ads.html:     ${ADS_MD5}`);
  console.log(`       records.json: ${FIRST_USABLE_MD5}`);
  console.log(
    '       Recapture ads.html for the first usable record, per the header comment.',
  );
  fail += 1;
} else {
  // Find the release the ads fixture was captured for.
  const host = makeHost(routes());
  const releases = await search(host);
  const release = releases.find(r => r.guid === ADS_MD5);
  ok('search produced a release matching the ads fixture', Boolean(release));

  const adsHost = makeHost(routes());
  const file = await plugin.resolveFile(release, cfg(), adsHost);
  ok(
    'makes one extra request for the key, and does not fetch the file',
    adsHost.calls.length === 1,
  );
  ok(
    'asks ads.php for that specific hash',
    new URL(adsHost.calls[0]).pathname === '/ads.php' &&
      new URL(adsHost.calls[0]).searchParams.get('md5') === ADS_MD5,
  );

  const fileUrl = new URL(file.url);
  ok(
    'builds the final URL on get.php with the md5 and a key',
    fileUrl.pathname === '/get.php' &&
      fileUrl.searchParams.get('md5') === ADS_MD5 &&
      /^[A-Za-z0-9]+$/.test(fileUrl.searchParams.get('key') ?? ''),
  );

  // The plugin builds the filename from sanitizeName(release.title), which strips characters a
  // filename cannot hold. Assert the shape rather than the exact string: right extension, derived
  // from the title, sanitized, and legal on every filesystem.
  ok(
    'names the file after the title and the release format',
    file.fileName.endsWith(`.${release.format}`) &&
      file.fileName.includes('Frankenstein') &&
      !file.fileName.includes(',') &&
      /^[\p{L}\p{N}\s.-]+$/u.test(file.fileName),
    file.fileName,
  );
  ok('carries the release size forward', file.sizeBytes === release.sizeBytes);
  ok('passes the release format forward', file.format === release.format);
  ok(
    'hands back a real URL',
    fileUrl.protocol === 'https:' || fileUrl.protocol === 'http:',
  );

  // Uppercase md5 in the ads link is normalised in the returned URL.
  const upperAds = ADS_HTML.replace(
    /(get\.php\?md5=)([a-f0-9]{32})/gi,
    (_, p, m) => p + m.toUpperCase(),
  );
  const upperHost = makeHost(routes({ ads: upperAds }));
  const upperFile = await plugin.resolveFile(release, cfg(), upperHost);
  ok(
    'normalises an uppercase hash in the ads link to lowercase in the result',
    new URL(upperFile.url).searchParams.get('md5') === ADS_MD5,
  );

  // Missing hash, missing key, key for the wrong hash — all refuse without pretending to have a URL.
  const noHashErr = await plugin
    .resolveFile({ ...release, guid: 'nope' }, cfg(), makeHost(routes()))
    .catch(e => e);
  ok(
    'refuses a release with an unusable hash',
    noHashErr.code === 'error',
    noHashErr.message,
  );

  const noKeyHost = makeHost(routes({ ads: '<html>no key here</html>' }));
  const noKeyErr = await plugin
    .resolveFile(release, cfg(), noKeyHost)
    .catch(e => e);
  ok(
    'refuses when the ads page carries no key',
    noKeyErr.code === 'error',
    noKeyErr.message,
  );

  // Rewrite the md5 inside the get.php link the plugin actually reads. A bare /md5=/ replace
  // would miss it: the ads page carries md5= in form fields and meta tags first.
  const otherMd5 = 'f'.repeat(32);
  const wrongMd5Ads = ADS_HTML.replace(
    /(get\.php\?md5=)([a-f0-9]{32})/gi,
    (_, p) => p + otherMd5,
  );
  ok(
    'the wrong-hash fixture rewrites the get.php link',
    wrongMd5Ads !== ADS_HTML,
    'ads.html has no get.php?md5=… link; the fixture no longer matches what the plugin parses',
  );
  const wrongHost = makeHost(routes({ ads: wrongMd5Ads }));
  const wrongErr = await plugin
    .resolveFile(release, cfg(), wrongHost)
    .catch(e => e);
  ok(
    'refuses when the ads page carries a key for a different hash',
    wrongErr.code === 'error',
    wrongErr.message,
  );

  const blockedHost = makeHost(() => res('', { status: 403 }));
  const blockedErr = await plugin
    .resolveFile(release, cfg(), blockedHost)
    .catch(e => e);
  ok(
    'reports a blocked ads page as unauthorized',
    blockedErr.code === 'unauthorized',
  );
}

console.log('test()');
{
  const host = makeHost(routes());
  const out = await plugin.test(cfg(), host);
  const page = new URL(host.calls[0]);
  // 'a' is chosen so the probe measures the transport, not the catalogue.
  ok(
    'probes the search page with a broad keyword',
    page.pathname === '/index.php' &&
      page.searchParams.get('req') === 'a' &&
      page.searchParams.get('curtab') === 'f',
  );
  ok('follows up with one JSON call', host.calls.length === 2);
  ok(
    'reports the mirror it reached',
    out.success === true && /libgen\.li/.test(out.indexerName),
    out.indexerName,
  );
}
{
  const host = makeHost(() => res('<html>no ids link</html>'));
  const out = await plugin.test(cfg(), host);
  ok(
    'fails when the search page advertises no ids',
    out.success === false && /no result ids/.test(out.error),
    out.error,
  );
}
{
  const host = makeHost(routes({ records: '{}' }));
  const out = await plugin.test(cfg(), host);
  ok(
    'fails when the records endpoint returns nothing usable',
    out.success === false && /no usable record/.test(out.error),
    out.error,
  );
}
{
  const out = await plugin.test(
    cfg(),
    makeHost(() => Promise.reject(new Error('ENOTFOUND'))),
  );
  ok(
    'fails rather than throwing when the mirror is unreachable',
    out.success === false,
    out.error,
  );
}
{
  // A block page in place of JSON is a broken mirror, and test() must say so.
  const host = makeHost(url =>
    url.pathname.endsWith('/index.php')
      ? res(SEARCH_HTML)
      : res('<html>blocked</html>'),
  );
  const out = await plugin.test(cfg(), host);
  ok(
    'fails when the records endpoint answers with HTML',
    out.success === false && /not a LibGen record set/.test(out.error),
    out.error,
  );
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail === 0 ? 0 : 1);
