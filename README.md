# WatchFerry

**Use it at <https://fre3kk.github.io/watchferry/>**

A static web page that copies your data between a [Stremio](https://www.stremio.com) account and a
[Nuvio](https://nuvio.tv) account, in either direction or both ways at once. There is no server: your browser talks to both services directly.

| | Stremio → Nuvio | Nuvio → Stremio |
| --- | --- | --- |
| Library | ✓ | ✓ |
| Watched movies and episodes | ✓ | ✓ |
| Continue watching | ✓ | ✓ latest episode per series (Stremio keeps only one) |
| Addons | ✓ except those running inside the Stremio desktop app | ✓ if turned on and online |

Not copied: Nuvio collections, catalog layout and app settings, plugins, and linked services such as Trakt.

## Steps

1. Sign in to both accounts, with a code you approve on the service's own site or with email and password.
2. Pick a direction (Stremio to Nuvio, Nuvio to Stremio, or both ways) and the Nuvio profile, then **Compare accounts**.
   Nothing is written yet.
3. **Review the changes.** Every title is listed with what happens to it: which episodes get marked, where a resume point moves
   from and to, which addon is added. Search the list and untick anything you do not want.
4. Confirm. The page re-reads both accounts, writes only changes that are still exactly as you reviewed them, and checks the
   result afterwards.

## What to expect

- **It only adds.** Existing entries stay, a newer resume point wins over an older one, and running it twice changes nothing.
  One exception: if you finished something in Nuvio after pausing it in Stremio, its Stremio resume point is cleared.
- **Both ways means both accounts end up with everything.** Removals are not synced: a title you removed on one side comes back
  if the other side still has it. It is a one-time copy, not continuous syncing.
- **Sign-ins stay in memory** and are gone when the page closes. Episode lists are requested from Cinemeta and from your own
  metadata addons, so those services see which titles are looked up.
- **Dates of watched episodes are approximate** coming from Stremio, which stores one date per series.
- **Some series can be skipped.** Stremio stores watched episodes as positions in an episode list. If no metadata addon returns
  a matching list, the series is reported rather than guessed.
- **The backup file is for reference.** There is no restore button, and it contains addon addresses, which often include
  private keys.

## Run it yourself

```sh
npm start        # serves the folder on http://localhost:8080 (needs Python 3)
```

It has to be served over HTTP(S); opening `index.html` as a file will not work. There is no build step and there are no
dependencies, so any static host will do.

### GitHub Pages

`.github/workflows/pages.yml` runs the tests and publishes the page on every push to `main`. Turn it on once, under
**Settings → Pages → Source: GitHub Actions**. The page then lives at `https://<owner>.github.io/<repository>/`.

On a free GitHub plan, Pages needs a public repository. The published page is public either way.

## Code

| File | Role |
| --- | --- |
| `js/migrate.js` | Compares accounts, builds the plan, writes it |
| `js/changes.js` | Wording and approval of each change |
| `js/stremio.js`, `js/nuvio.js` | API clients |
| `js/bitfield.js` | Stremio's watched-episode format |
| `js/meta.js` | Title and episode list lookup |
| `js/app.js` | Interface |

`npm test` runs the unit tests (Node 22). The API formats follow the open-source
[stremio-core](https://github.com/Stremio/stremio-core) and [NuvioMobile](https://github.com/NuvioMedia/NuvioMobile) clients.
Neither service documents these APIs for third parties, so they can change without notice.

Unofficial and not affiliated with Stremio or Nuvio.
