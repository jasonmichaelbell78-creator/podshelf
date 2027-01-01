# Podshelf setup

Podshelf is a small web app (PWA) that pulls your YouTube subscriptions, shows every episode in one clean list you can sort and filter, plays them in the embedded YouTube player, remembers where you stopped, and keeps suggestions in their own panel.

Everything runs in your browser. Your watched list, saved list, resume spots, show picks and interests sync across your devices through a small hidden file in your own Google Drive (an app-only folder you won't see in Drive, and Podshelf can't see your other Drive files).

Setup takes about 20 minutes, once. Two parts: put the app online, then let it talk to Google.

---

## Part 1: Put it on GitHub Pages (about 5 min)

1. Go to github.com and sign in. Click **+** (top right), then **New repository**.
2. Name it `podshelf`. Set it to **Public** (free GitHub Pages needs public). Click **Create repository**.
3. On the new repo page, click **uploading an existing file**. Drag in **everything inside** the unzipped Podshelf folder (index.html, app.js, styles.css, sw.js, manifest.webmanifest, README.md, and the `icons` folder). Click **Commit changes**.
4. Go to the repo's **Settings → Pages**. Under **Build and deployment**, set Source to **Deploy from a branch**, branch **main**, folder **/ (root)**. Click **Save**.
5. Wait a minute or two, refresh that page, and it will show your link, like:
   `https://YOUR-GITHUB-NAME.github.io/podshelf/`

Write down two things:
- **App link:** `https://YOUR-GITHUB-NAME.github.io/podshelf/`
- **Origin** (same thing with no `/podshelf/` on the end): `https://YOUR-GITHUB-NAME.github.io`

> Public repo note: only the app's code is public. Your Client ID ends up in your browser, not in the repo, and nothing about your account is stored on GitHub.

---

## Part 2: Google Cloud setup (about 15 min)

Google renames these menus now and then, so the labels may differ slightly.

### A. Make a project and turn on the YouTube API
1. Go to **console.cloud.google.com** and sign in with the Google account that has your YouTube subscriptions.
2. Top bar project picker → **New project**. Name it `Podshelf`. Create, then make sure it's selected.
3. Search bar → **YouTube Data API v3** → **Enable**.
4. Search bar → **Google Drive API** → **Enable**. (This is what keeps your phone, tablet and laptop in step.)

### B. Set up the sign-in screen
1. Left menu → **APIs & Services → OAuth consent screen** (may be called **Google Auth Platform**). Click **Get started** if asked.
2. App name: `Podshelf`. Support email: your email. Audience: **External**. Contact email: your email. Agree and **Create**.
3. Go to **Audience** (or "Test users") → **Add users** → add your own Gmail address → Save.
   Leave the app in **Testing**. That's fine for personal use; you don't need Google to verify it.

### C. Make the Client ID
1. Go to **Clients** (or **Credentials → Create credentials → OAuth client ID**).
2. Application type: **Web application**. Name: `Podshelf web`.
3. Under **Authorized JavaScript origins**, click **Add URI** and paste your **origin** from Part 1, for example `https://YOUR-GITHUB-NAME.github.io`
   (no trailing slash, no `/podshelf`). The app's setup card also shows the exact origin to use.
4. Leave **Authorized redirect URIs** empty. Click **Create**.
5. Copy the **Client ID** (ends in `.apps.googleusercontent.com`). You do not need the client secret.

New origins can take a few minutes to start working.

---

## Part 3: First run

1. Open your app link.
2. Paste the Client ID into the setup card → **Save** → **Sync**.
3. A Google window opens. You'll see **"Google hasn't verified this app."** That's expected for your own testing app: click **Continue**, then allow read-only YouTube access and the Podshelf app-data folder in Drive.
4. Your subscriptions load. Open **Shows** and untick any channels that aren't podcasts.

### Install it as an app
- **Android (Chrome):** menu ⋮ → **Install app** (or Add to Home screen).
- **iPhone (Safari):** Share → **Add to Home Screen**.
- **Windows/Mac (Chrome or Edge):** the install icon at the right end of the address bar.

---

## How it works day to day

- **Sync** pulls your current subscription list and each show's newest episodes. Sign-in lasts about an hour; after that, Sync asks Google again (usually one quick tap, no password). If you open the app while still signed in and it's been 30+ minutes, it syncs on its own.
- **Filters:** Show (all, unwatched, in progress, saved, watched), Creator, Length (hide Shorts, 10/20/45/90 min +), Posted, and Sort (newest, oldest, by creator with group headers, longest, shortest). Search covers titles, show names and descriptions.
- **Episodes and Clips:** pick one show under Creator and its list splits in two: Episodes, and Clips for anything under 10 minutes. Shows that are normally short keep one list.
- **Resume:** the player keeps the furthest spot you really played to, on any device, and picks up there next time. Rewinding keeps it, a skip counts after 30 seconds of playing, and "Start over" resets it. Past 95% counts as watched; playing a finished one again keeps its own spot.
- **For you panel:** suggestions come from YouTube search, built from the shows you actually watch plus any interests you type in Settings. Channels you already follow are left out. "Not for me" hides a channel from suggestions. YouTube does not let outside apps see your real YouTube recommendations, so this is the replacement.
- **Ads:** embedded videos can still show YouTube ads.

### Podcast feeds (non-YouTube shows)
Open **Shows → Add a podcast**. Type a show's name and tap Find, or paste a feed link or an Apple Podcasts link. You can also import an OPML list exported from another podcast app.
- Every feed is checked before it's added. If it doesn't load, you'll see why and nothing is added.
- If the same episode is also on your YouTube list, only the YouTube video shows.
- A YouTube show's own podcast (the one Podshelf matched for the car) joins its list on its own: episodes that are only a podcast show there with an Audio tag.
- Audio-only shows play as audio, with speed control and lock-screen controls.
- A few hosts (Spotify-hosted shows, Acast, Buzzsprout) block web apps from reading their feeds. Those need a small free "feed helper" (a Cloudflare Worker); paste its link in Settings.

## API limits
Google gives each project 10,000 free units a day (resets at midnight Pacific).
- A sync costs about 1 unit per show, plus a little extra. 100 shows ≈ 105 units.
- A suggestions refresh costs 100 units per topic (up to 4 topics, so up to 400). They auto-refresh at most every 12 hours.
Settings shows a rough count for the day.

---

## Troubleshooting

| What you see | Fix |
|---|---|
| "Error 400: redirect_uri_mismatch" or "origin not allowed" | The origin in Google Cloud doesn't exactly match. It must be `https://YOUR-NAME.github.io` with no path or trailing slash. Wait 5 minutes after changing it. |
| "Access blocked: app has not completed verification" | Your Gmail isn't on the Test users list (Part 2B step 3). |
| "YouTube Data API v3 is not enabled" | Part 2A step 3. |
| "Google Drive API is not enabled" | Part 2A step 4. Then tap Sync again. |
| Watched/saved not matching on another device | Open the app on that device and tap Sync. Changes go up a few seconds after you make them, and when you pause or leave the app. |
| Sign-in window doesn't open | Allow pop-ups for the site. On iPhone, if the home-screen app won't open it, sign in once from Safari. |
| "Daily YouTube API limit reached" | Wait until midnight Pacific, or lower "Episodes to check per show" and refresh suggestions less. |

## Updating the app
Upload changed files to the same GitHub repo (they replace the old ones). The app picks up the new version the next time it's opened online.

## Preview without signing in
Add `?demo` to the end of the app link to see it with made-up shows.
