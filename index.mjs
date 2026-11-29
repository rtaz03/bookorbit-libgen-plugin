/**
 * Library Genesis as a BookOrbit indexer plugin, for mirrors like libgen.li.
 *
 * The mirror has no OPDS feed and no keyword JSON search. Search is HTML, but
 * the search page embeds the exact follow-up call for its own results page:
 *
 *   <a href="/json.php?object=f&ids=100460025,100636538,...">JSON</a>
 *
 * So search is two requests: fetch the files tab, scrape the ids= list, then
 * fetch those records from json.php in one batched call. The object=f schema is
 * flat: md5, extension and filesize sit at the top level of each record, and
 * `locator` is the original filename.
 *
 * Downloads are two more: GET /ads.php?md5=<md5> returns HTML carrying a
 * short-lived `key`, and only GET /get.php?md5=<md5>&key=<key> serves the file.
 */

const SEARCH_PAGE = '/index.php';
const JSON_PAGE = '/json.php';
const ADS_PAGE = '/ads.php';
const GET_PAGE = '/get.php';

const MAX_RESULTS = 20;

const USER_AGENT =
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

/**
 * The search page embeds its own results call. Anchoring on the whole href
 * avoids picking up unrelated JSON links (there are several on the page), and
 * the first match is deliberately taken rather than a global one: there is
 * exactly one results link per page.
 *
 * Tolerant of the two shapes an href can take, because a mirror that escapes
 * its ampersands or writes the path relatively would otherwise make the plugin
 * go silent rather than report a failure.
 */
const RESULT_IDS_LINK =
  /(?:\/)?json\.php\?object=f(?:&amp;|&)ids=([0-9]+(?:,[0-9]+)*)/;

/** The download key lives in an href like `get.php?md5=<md5>&key=<key>`. */
const KEYED_GET_LINK =
  /get\.php\?md5=([a-f0-9]{32})&(?:amp;)?key=([A-Za-z0-9]+)/i;

/**
 * Formats a LibGen file record may carry. Anything else is dropped rather than
 * guessed at, so the picker never offers a file whose extension we cannot name.
 */
const FORMAT_BY_EXTENSION = {
  epub: 'epub',
  pdf: 'pdf',
  mobi: 'mobi',
  azw3: 'azw3',
  fb2: 'fb2',
  djvu: 'djvu',
  cbr: 'cbr',
  cbz: 'cbz',
  txt: 'txt',
  rtf: 'rtf',
  doc: 'doc',
  docx: 'docx',
};

export default {
  apiVersion: 1,
  version: '0.1.1',
  /**
   * No `update` block, unlike LibriVox. Mirrors move and are seized; a single
   * canonical manifest would point at a dead host as often as a live one. A
   * released plugin is expected to be re-pinned to a working mirror by hand.
   */
  type: 'libgen',
  label: 'Library Genesis',
  requiresCredential: false,
  credentialKind: null,
  mediaKinds: ['ebook'],
  usesCategories: false,
  seedsBack: false,
  /**
   * No default. Mirrors are seized or move regularly, and a stale default
   * would look like a plugin bug rather than a dead domain.
   */
  defaultBaseUrl: '',
  baseUrlHint:
    'A working LibGen mirror that serves the HTML search at /index.php, JSON at /json.php, and the two-step download at /ads.php then /get.php, e.g. https://libgen.li.',
  settingsFields: [],

  async search(query, config, host, signal) {
    const text = host.buildSearchText(query);
    if (!text) return [];

    // Files tab: the rows map to real downloadable files, not edition records.
    const params = new URLSearchParams({ req: text, curtab: 'f' });
    const html = await fetchText(
      config,
      host,
      `${SEARCH_PAGE}?${params.toString()}`,
      'text/html',
      signal,
    );

    const ids = resultIds(html);
    if (ids.length === 0) return [];

    // Two independent HTTP round trips, so honour an abort between them rather
    // than starting the JSON fetch for a request the host already dropped.
    if (signal?.aborted) return [];

    // Fetch the whole result page rather than just `query.limit` ids: a page
    // with a handful of unusable records can still fill the requester's limit,
    // and json.php is one batched call either way, so there is nothing to save
    // by asking for fewer.
    const wanted = ids.slice(0, MAX_RESULTS);
    const records = await fetchRecords(wanted, config, host, signal);

    const limit = Math.min(query.limit ?? MAX_RESULTS, MAX_RESULTS);
    const releases = [];
    for (const id of wanted) {
      if (releases.length >= limit) break;

      const record = records[id];
      if (!record) continue;

      const md5 = String(record.md5 ?? '').toLowerCase();
      const format =
        FORMAT_BY_EXTENSION[String(record.extension ?? '').toLowerCase()];
      // A record without a hash or a nameable format is not a choice.
      if (!/^[a-f0-9]{32}$/.test(md5) || !format) continue;

      const locator = typeof record.locator === 'string' ? record.locator : '';
      const { title: locatorTitle, author: locatorAuthor } =
        splitLocator(locator);
      const title = locatorTitle || `LibGen file ${id}`;

      releases.push({
        // MD5 is LibGen's stable identity for a file; ids can shift.
        guid: md5,
        title,
        bookTitle: title,
        ...(locatorAuthor ? { author: locatorAuthor } : {}),
        // LibGen publishes a real byte count, so size scoring works.
        sizeBytes: toNumber(record.filesize),
        // No swarm exists. Null, never zero, or the seeder filter drops everything.
        seeders: null,
        leechers: null,
        format,
        // The detail page lists every mirror and file for this MD5.
        infoUrl: bookPageUrl(config, md5),
        // Resolved on grab, because the key is minted per request and expires.
        downloadUrl: undefined,
        // Free in the sense the picker means: it costs the requester nothing.
        freeleech: true,
        // One file per record. Never a split set.
        primaryFileCount: 1,
      });
    }

    return releases;
  },

  async test(config, host) {
    try {
      // 'a' is chosen over a word like 'test' because the test should prove the
      // transport works, not that one particular word is in the catalogue: a
      // mirror with a filtered catalogue would otherwise read as broken.
      // A keyword search proves the HTML page answers and that it embeds a
      // usable ids= list. Both are required for the plugin to work.
      const params = new URLSearchParams({ req: 'a', curtab: 'f' });
      const html = await fetchText(
        config,
        host,
        `${SEARCH_PAGE}?${params.toString()}`,
        'text/html',
      );
      const ids = resultIds(html);
      if (ids.length === 0) {
        return {
          success: false,
          error:
            'The search page answered, but embedded no result ids. The mirror may be blocking us or the page layout may have changed.',
        };
      }

      const records = await fetchRecords(ids.slice(0, 1), config, host);
      const record = records[ids[0]];
      if (!record || !/^[a-f0-9]{32}$/i.test(String(record.md5 ?? ''))) {
        return {
          success: false,
          error:
            'The JSON endpoint answered, but returned no usable record for a known id.',
        };
      }

      return {
        success: true,
        indexerName: `Library Genesis (${new URL(config.baseUrl).hostname})`,
      };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  },

  /**
   * The key is minted against the requesting session and expires, so the
   * download URL cannot be resolved during search. It is resolved here, on the
   * grab the approver actually asked for.
   */
  async resolveFile(release, config, host) {
    const md5 = release.guid;
    if (!/^[a-f0-9]{32}$/i.test(md5)) {
      throw host.fail(
        'error',
        `"${release.title}" has no usable LibGen hash. Pick another release.`,
      );
    }

    const html = await fetchText(
      config,
      host,
      `${ADS_PAGE}?md5=${md5}`,
      'text/html',
    );
    const match = KEYED_GET_LINK.exec(html);
    if (!match || match[1].toLowerCase() !== md5.toLowerCase()) {
      throw host.fail(
        'error',
        `could not obtain a download key for "${release.title}". The mirror may have changed its flow; open the detail page instead.`,
      );
    }

    // Build the URL from the canonical (lowercase) md5 we were handed, not the
    // casing in the href, so the resolved address is identical across mirrors.
    return {
      url: absoluteUrl(config, `${GET_PAGE}?md5=${md5}&key=${match[2]}`),
      fileName: `${sanitizeName(release.title)}.${release.format ?? 'bin'}`,
      sizeBytes: release.sizeBytes ?? null,
      format: release.format ?? undefined,
    };
  },
};

/** The ids the search page embeds for its own JSON follow-up, in page order. */
function resultIds(html) {
  const match = RESULT_IDS_LINK.exec(html);
  if (!match) return [];
  const seen = new Set();
  const ordered = [];
  for (const id of match[1].split(',')) {
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

/** One batched json.php call for a list of ids, keyed by id. */
async function fetchRecords(ids, config, host, signal) {
  if (ids.length === 0) return {};
  const body = await fetchText(
    config,
    host,
    `${JSON_PAGE}?object=f&ids=${ids.join(',')}`,
    'application/json',
    signal,
  );

  let parsed;
  try {
    parsed = JSON.parse(body);
  } catch {
    // A mirror that answers its own JSON endpoint with HTML is a broken mirror,
    // not an empty result set. Surfacing it as an error keeps a block page from
    // looking like "no releases for this book".
    throw host.fail(
      'error',
      'answered its JSON endpoint with something that is not a LibGen record set',
    );
  }
  return parsed && typeof parsed === 'object' ? parsed : {};
}

/**
 * `locator` is LibGen's original filename, conventionally
 * "Author [Author] - Title (Year, Publisher).ext". Split on the last
 * " - " to separate author from title, then strip the trailing parenthesised
 * publication details and extension.
 */
function splitLocator(locator) {
  if (!locator) return {};
  let base = locator.replace(/\.[A-Za-z0-9]{1,5}$/, '');
  base = base.replace(/\s*\([^)]*\)\s*$/, '').trim();

  const dash = base.lastIndexOf(' - ');
  if (dash === -1) return { title: base };

  const author = base.slice(0, dash).trim();
  const title = base.slice(dash + 3).trim();
  // "Dennis Muth [Muth, Dennis]" -> "Dennis Muth"
  const cleanAuthor = author.replace(/\s*\[[^\]]*\]\s*$/, '').trim();
  return {
    author: cleanAuthor.length > 0 ? cleanAuthor : undefined,
    title: title.length > 0 ? title : base,
  };
}

async function fetchText(config, host, pathAndQuery, accept, signal) {
  let url;
  try {
    url = absoluteUrl(config, pathAndQuery);
  } catch (error) {
    // An empty or malformed base URL is a configuration problem, not a
    // transport one; report it as such rather than letting a raw TypeError
    // escape to the caller.
    throw host.fail(
      'error',
      `has an invalid base URL: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let response;
  try {
    response = await host.fetch(url, {
      headers: { Accept: accept, 'User-Agent': USER_AGENT },
      ...(signal ? { signal } : {}),
    });
  } catch (error) {
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError' || name === 'TimeoutError')
      throw host.fail('timeout', 'did not answer in time');
    throw host.fail(
      'unreachable',
      `could not be reached: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  if (response.status === 429)
    throw host.fail('throttled', 'is rate limiting us');
  if (response.status === 403)
    throw host.fail(
      'unauthorized',
      'refused the request, which is what a block looks like',
    );
  if (!response.ok) throw host.fail('error', `answered ${response.status}`);

  return response.text();
}

/** Under the base's own path, so a mirror links to itself. */
function absoluteUrl(config, pathAndQuery) {
  const base = new URL(config.baseUrl);
  return new URL(`${base.pathname.replace(/\/+$/, '')}${pathAndQuery}`, base)
    .href;
}

function bookPageUrl(config, md5) {
  return absoluteUrl(config, `/book/index.php?md5=${md5}`);
}

/** The title reaches a filesystem path, so it is reduced to something a filename can hold. */
function sanitizeName(title) {
  return (
    String(title)
      .replace(/[^\p{L}\p{N}\s.-]/gu, ' ')
      .replace(/\s+/g, ' ')
      .replace(/[.\s]+$/, '')
      .trim()
      .slice(0, 120) || 'book'
  );
}

function toNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const parsed = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}
