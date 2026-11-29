# bookorbit-libgen-plugin

A [BookOrbit](https://github.com/bookorbit/bookorbit) indexer plugin for Library Genesis mirrors - please support authors you read.

**This plugin indexes a shadow library.** Library Genesis mirrors books without their
rightsholders' permission. Installing it is a decision about where you are and what you are
prepared to defend. It is published here so a self-hosted BookOrbit's owner can choose their own
sources; nothing about that choice is made for you by this repository.

BookOrbit ships the loader; this is a plugin, maintained separately.

## Installing

Copy the plugin's file into BookOrbit's app data and restart:

```text
<APP_DATA_PATH>/plugins/indexers/libgen/index.mjs
```

`APP_DATA_PATH` is `/data` in the container, already mounted as a writable volume. Only `index.mjs`
is needed at runtime; `verify.mjs` and `fixtures/` are development files.

After the restart the plugin appears in the indexer type list under **Settings > System > Requests**
and is configured like any other indexer. Nothing is enabled until you add it there, and a plugin
that fails to load is reported at the top of that page.

## Configuring a mirror

There is no default mirror, on purpose: LibGen mirrors are seized or move regularly, and a stale
default would look like a plugin bug rather than a dead domain. Set one in the plugin's settings.

The mirror must serve all four endpoints this plugin uses:

| Request                         | What it provides                                      |
| ------------------------------- | ----------------------------------------------------- |
| `GET /index.php?req=…&curtab=f` | The HTML results page, which embeds its own JSON link |
| `GET /json.php?object=f&ids=…`  | Batched file records: md5, extension, size, locator   |
| `GET /ads.php?md5=…`            | The HTML page carrying a short-lived download key     |
| `GET /get.php?md5=…&key=…`      | The file itself                                       |

A mirror that serves the first two but not the last is a real possibility — the plugin will
install and search fine and only fail at grab time, with the error pointing at `ads.php`. Test the
plugin after installing it (see below) before pointing real requests at it.

## Trust

**A plugin runs inside the BookOrbit process, with that process's access:** your database, your
library files, your encryption key. This one is a single dependency-free file so you can read it
before installing it.

BookOrbit enforces regardless: network access only through the host (private-address policy and
per-request deadline), no claiming a built-in adapter's name, refusal of a mismatched contract
version, re-validation of resolved URLs before a download client sees them, and plugin errors
surfacing as ordinary per-indexer failures.

This plugin declares **no `update` block**, and that is deliberate. BookOrbit accepts a plugin
without one; the plugin works, but BookOrbit will not offer it automatic updates. Bringing a newer
copy in is a decision to take from wherever you got the file. For a plugin pointing at a source
that moves and is seized, a single canonical manifest would point at a dead host as often as a
live one, and installed copies would have no way to tell the difference between "up to date" and
"the manifest went away."

## How it works

The mirror has no OPDS feed and no keyword JSON search. Search is two requests: the results page,
then the batched record call the page itself advertises in an `<a href="json.php?object=f&ids=…">`
link. The plugin scrapes the first 20 ids out of that link and fetches their records in one call.

The cap at 20 is doing two jobs. It avoids hammering a donated service, and it keeps the
`json.php?ids=…` request under the server's request-line limit — the search page advertises the
_entire_ match set for a query, often several hundred ids, and passing that through verbatim
overflows it.

Downloads are resolved on grab, not on search. `ads.php` mints a short-lived download key per
request, and only `get.php?md5=…&key=…` serves the file, so the key cannot be resolved until the
approver has actually asked for it. Search results therefore carry `downloadUrl: undefined`, and
`resolveFile()` walks the two extra requests when a grab is requested.

`seeders` and `leechers` are `null`, never `0`: no swarm exists, and a zero-seeder hard filter
would drop every release. `primaryFileCount` is `1`, because each record is one file, never a
split set.

## Verifying

```bash
node verify.mjs
```

No network, no BookOrbit; exits non-zero on failure. Fixtures are live responses saved byte for
byte, line endings included, so the parser is tested against the markup it really has to survive.

The fixtures are captured from **one specific mirror**, because the page layout is what the plugin
parses and different LibGen forks differ. The header comment in `verify.mjs` names the mirror and
the date, and says how to recapture them. Re-capturing against a different mirror may require
widening the parser first.

Third-party contact addresses in page footers are replaced with `redacted@example.invalid`.

## Contract

The plugin targets `PLUGIN_API_VERSION` 1. Type definitions live in `@bookorbit/plugin-api` in the
BookOrbit repository; a plugin default-exports one object declaring what it is and how to search
it. The loader refuses a version it does not speak, so a contract bump means updating both
repositories together.
