# WatchFerry

**Use it at <https://fre3kk.github.io/watchferry/>**

A static web page that copies your data between [Stremio](https://www.stremio.com), [Nuvio](https://nuvio.tv) and
[Trakt](https://trakt.tv) accounts: from any of them to any other, or both ways at once. It can also copy from a
[Plex](https://www.plex.tv) account and server to any of them. There is no server of its own: your browser talks to the services directly.

| | To Nuvio | To Stremio | To Trakt |
| --- | --- | --- | --- |
| Library | ✓ | ✓ | ✓ into the watchlist, except titles you already started |
| Watched movies and episodes | ✓ | ✓ | ✓ |
| Continue watching | ✓ | ✓ latest episode per series (Stremio keeps only one) | – Trakt would date it today |
| Addons | ✓ except those running inside the Stremio desktop app | ✓ if turned on and online | – |

From Trakt and Plex, the library is your watchlist, and there are no addons. Nothing is ever written to Plex, because it would date
everything as watched today.

Not copied: Nuvio collections, catalog layout, app settings and plugins, and Trakt collections, personal lists and ratings.

## Steps

1. Pick what to copy from and to, or tick **Copy both ways**.
2. Sign in to both accounts, with a code you approve on the service's own site or, except for Trakt and Plex, with email and password.
   Pick the Nuvio profile, then **Compare accounts**. Nothing is written yet.
3. **Review the changes.** Every title is listed with what happens to it: which episodes get marked, where a resume point moves
   from and to, which addon is added. Search the list and untick anything you do not want.
4. Confirm. The page re-reads both accounts, writes only changes that are still exactly as you reviewed them, and checks the
   result afterwards.

## What to expect

- **It only adds.** Existing entries stay, a newer resume point wins over an older one, and running it twice changes nothing.
  One exception: if you finished something in Nuvio after pausing it in Stremio, its Stremio resume point is cleared.
- **Both ways means both accounts end up with everything.** Removals are not synced: a title you removed on one side comes back
  if the other side still has it. It is a one-time copy, not continuous syncing.
- **Sign-ins last until you close the tab**, so refreshing the page keeps you connected. Tick **Stay signed in on this device** under
  an account to keep it for later visits. Your browser then stores that service's access keys, never your password, and anyone
  who can use that browser profile can use them. Some browsers bring a closed tab back with its sign-ins, so sign out on a shared
  computer. A comparison is not kept: run it again after a refresh.
- **Lookups are visible to metadata services.** Episode lists are requested from Cinemeta and from your own
  metadata addons, so those services see which titles are looked up.
- **Dates of watched episodes are approximate** coming from Stremio, which stores one date per series.
- **Some series can be skipped.** Stremio stores watched episodes as positions in an episode list. If no metadata addon returns
  a matching list, the series is reported rather than guessed.
- **Copying to Trakt cannot be undone here.** Views are added to your Trakt history, and removing them has to be done on Trakt.
  Trakt files a repeated view as another play, so WatchFerry skips what Trakt already has, never repeats a history request by
  itself, and leaves history unticked when it can tell that Trakt's lists may be incomplete or out of date. To notice that after a
  reload, your browser remembers when you last copied to Trakt.
- **Trakt gets only dates that are known.** Stremio stores one per series, so earlier episodes are added without a date.
- **Trakt's watchlist is for things you have not started.** Trakt removes a title from it once you watch any of it.
- **Trakt data can differ slightly.** Trakt stores how far you got as a percentage, so resume points are approximate. It can
  number episodes differently from Stremio; episodes that Stremio's list does not have are reported. Titles without an IMDb ID
  cannot go to Stremio.
- **Nuvio may show Trakt instead of what you copied.** With Trakt connected inside the Nuvio app, Nuvio reads library and progress
  from Trakt by default. Set *Library Source* to Nuvio Library and *Watch Progress* to Nuvio Sync to see its own data.
- **Plex history comes from your Plex server**, so your browser has to reach it. It may ask to contact devices on your local network.
  Pick *Watchlist only* if you have no server. Only your own plays are read, not those of others on your server.
- **Titles you deleted from Plex are found by name.** Plex keeps only the name and dates of those, so WatchFerry looks them up on
  Cinemeta, which therefore sees these names, and shows each match in the review. Rough matches start unticked, and titles without a
  clear match are listed as not copied.
- **Plex does not say when you listed a title**, so titles from its watchlist count as added on the day you copy them.
- **Sign out of Trakt when you are done.** That withdraws WatchFerry's access. Closing the tab only forgets the sign-in.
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

### Trakt

Signing in needs a [Trakt API app](https://developer.trakt.tv/docs/create-an-app). Its client ID, which is public, is in
`js/trakt.js`; there is no client secret. A new Trakt app is limited to its owner and 16 invited people until Trakt grants
it Production access. If you host your own copy, create your own app and put its client ID there.

## Code

| File | Role |
| --- | --- |
| `js/migrate.js` | Compares accounts, builds the plan, writes it |
| `js/trakt-plan.js` | The same for Trakt's side: its data as rows, and what it is missing |
| `js/plex-plan.js` | Plex's data as rows, and finding deleted titles by name |
| `js/plan.js` | The shape of a plan and shared helpers |
| `js/changes.js` | Wording and approval of each change |
| `js/stremio.js`, `js/nuvio.js`, `js/trakt.js`, `js/plex.js` | API clients |
| `js/session.js` | Saves sign-ins and choices in the browser, and renews sign-ins that expire |
| `js/bitfield.js` | Stremio's watched-episode format |
| `js/meta.js` | Title and episode list lookup |
| `js/app.js` | Interface |

`npm test` runs the unit tests (Node 22). The API formats follow the open-source
[stremio-core](https://github.com/Stremio/stremio-core) and [NuvioMobile](https://github.com/NuvioMedia/NuvioMobile) clients.
Neither service documents these APIs for third parties, so they can change without notice. Trakt's API is
[documented](https://developer.trakt.tv).

Plex documents its [server and sign-in](https://developer.plex.tv/pms/), but not the watchlist.

Unofficial and not affiliated with Stremio, Nuvio or Plex. WatchFerry uses Trakt but is not endorsed or certified by Trakt.
