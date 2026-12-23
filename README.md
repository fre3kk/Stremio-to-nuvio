# Stremio ⇄ Nuvio

A static web page that copies your data between a [Stremio](https://www.stremio.com) account and a
[Nuvio](https://nuvio.tv) account, in either direction. There is no server: your browser talks to both services directly.

| | Stremio → Nuvio | Nuvio → Stremio |
| --- | --- | --- |
| Library | ✓ | ✓ |
| Watched movies and episodes | ✓ | ✓ |
| Continue watching | ✓ | ✓ latest episode per series (Stremio keeps only one) |
| Addons | ✓ except those running inside the Stremio desktop app | ✓ if turned on and online |

Not copied: Nuvio collections, catalog layout and app settings, plugins, and linked services such as Trakt.

## Use it

```sh
npm start        # serves the folder on http://localhost:8080 (needs Python 3)
```

To host it, publish the repository as is on any static host, for example GitHub Pages from the root of a branch. There is no
build step and there are no dependencies. It has to be served over HTTP(S); opening `index.html` as a file will not work.

1. Sign in to both accounts, with a code you approve on the service's own site or with email and password.
2. Pick the direction and the Nuvio profile, then **Compare accounts**. Nothing is written yet.
3. Choose what to copy. The page re-reads the receiving account before writing and checks the result afterwards.

## What to expect

- **It only adds.** Existing entries stay, a newer resume point wins over an older one, and running it twice changes nothing.
- **Sign-ins stay in memory** and are gone when the page closes. Episode lists are requested from Cinemeta and from your own
  metadata addons, so those services see which titles are looked up.
- **Dates of watched episodes are approximate** coming from Stremio, which stores one date per series.
- **Some series can be skipped.** Stremio stores watched episodes as positions in an episode list. If no metadata addon returns
  a matching list, the series is reported rather than guessed.
- **The backup file is for reference.** There is no restore button, and it contains addon addresses, which often include
  private keys.

## Code

| File | Role |
| --- | --- |
| `js/migrate.js` | Compares accounts, builds the plan, writes it |
| `js/stremio.js`, `js/nuvio.js` | API clients |
| `js/bitfield.js` | Stremio's watched-episode format |
| `js/meta.js` | Title and episode list lookup |
| `js/app.js` | Interface |

`npm test` runs the unit tests (Node 22). The API formats follow the open-source
[stremio-core](https://github.com/Stremio/stremio-core) and [NuvioMobile](https://github.com/NuvioMedia/NuvioMobile) clients.
Neither service documents these APIs for third parties, so they can change without notice.

Unofficial and not affiliated with Stremio or Nuvio.
