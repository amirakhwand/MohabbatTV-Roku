# MohabbatTV for Roku

A Roku Channel Store–ready app laid out like the [@mohabbattv](https://www.youtube.com/@mohabbattv) YouTube channel, with Videos, Live, Short clips and Playlists tabs. Selecting a video plays it directly inside the app using Roku's native `Video` player, and pressing **Back** returns straight to the grid.

## How updates work

```
YouTube API -> scheduled GitHub job -> Cloudflare R2 MP4 mirror + GitHub Pages feed -> Roku app
```

A GitHub job, scheduled every 15 minutes, asks YouTube for the newest upload. When a new video appears (or during daily rebuilds / R2 backfill), it mirrors Roku-compatible H.264/AAC MP4 files to Cloudflare R2 and publishes the updated feed JSON with `streamUrl` links. The app loads fresh data when it starts and checks again every 5 minutes while open.

If the data can't be reached, the app shows its last saved copy, or the list bundled with it.

## Setup

### 1. Get a YouTube API key

1. In the [Google Cloud console](https://console.cloud.google.com/), create a project.
2. Enable **YouTube Data API v3**.
3. Create an **API key** and restrict it to that API.

The channel's normal use should stay well inside the free daily quota of 10,000 units.

### 2. Publish the sync job on GitHub

1. Put this folder in a **public** GitHub repository. Free GitHub Pages needs a public repository, and the key stays private in step 3.
2. Go to **Settings > Secrets and variables > Actions** and add a secret named `YOUTUBE_API_KEY`.
3. Go to **Actions > Sync YouTube channel > Run workflow**. This creates the `docs` folder.
4. Go to **Settings > Pages** and publish from the main branch's `/docs` folder.

Never put the API key in this code or commit it to the repository.

### 3. Point the app at your data

In `components/Config.brs`, set the address from GitHub Pages, including the final `/`:

```
return "https://YOUR-NAME.github.io/YOUR-REPO/"
```

Until this is set, the app only shows its bundled list and never updates.

### 4. Install on your Roku

1. On the Roku remote, press **Home 3 times, Up 2 times, Right, Left, Right, Left, Right**, then enable the developer installer and set a password.
2. Make sure the YouTube app is installed on the Roku.
3. In Terminal, run this with your Roku's own address (**Settings > Network > About**). It asks for the developer password:

```bash
ROKU_IP=192.168.1.50 scripts/install.sh
```

A Roku holds one developer app at a time. This install method is for your own devices, not for other viewers.

## Publishing on the Roku Channel Store

This build uses Roku's native `Video` player (no forbidden `LaunchApp` or port `8060` calls), declares `supports_input_launch=1`, handles cold and warm `roInput` deep links, fires the `AppLaunchComplete` beacon, and monitors low-memory warnings via `roAppMemoryMonitor`.

To connect your Cloudflare R2 bucket for automated MP4 mirroring, add these GitHub repository secrets under **Settings > Secrets and variables > Actions**:

- `R2_ACCOUNT_ID`
- `R2_ACCESS_KEY_ID`
- `R2_SECRET_ACCESS_KEY`
- `R2_BUCKET` (e.g., `mohabbattv-videos`)
- `R2_PUBLIC_URL` (e.g., `https://pub-xxxx.r2.dev` or your custom domain)

Then run **Actions > Sync YouTube channel > Run workflow** to mirror the videos and publish `streamUrl` links.

## Project layout

| Path | Purpose |
| --- | --- |
| `source/`, `components/` | The Roku app |
| `data/`, `images/` | Bundled video list and artwork |
| `sync/` | The scheduled job and image tools |
| `tests/` | Tests for the job: `python -m unittest discover tests` |

To refresh the bundled list, run `python sync/snapshot_public.py data`, then rebuild the app.

To change the Persian labels or icons, edit `sync/make_ui_images.py` and run `python sync/make_ui_images.py images/ui`.

Icons are from Lucide under the ISC License (`sync/icons/LICENSE`). The Vazirmatn font is used under the SIL Open Font License (`sync/fonts/OFL.txt`).
