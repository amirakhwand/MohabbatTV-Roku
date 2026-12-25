"""Scheduled job: rebuilds the app's data when the channel changes.

A new upload triggers a full rebuild right away. Edits that a new-upload check
can't see (renamed videos, changed playlists) are picked up by a daily rebuild.
"""

import argparse
import json
import os
import sys
import time
from pathlib import Path

from r2_mirror import get_r2_streams, r2_config_from_env
from site_writer import write_site
from youtube_api import YouTubeClient

CHANNEL_ID = "UCPscc-OAnGpsvNAbHhLhkGA"
FULL_REBUILD_SECONDS = 24 * 60 * 60


def run(client, out, now=None, r2_cfg=None):
    now = time.time() if now is None else now
    out = Path(out)
    state_path = out / "state.json"
    state = json.loads(state_path.read_text()) if state_path.exists() else {}

    latest = client.latest_upload_id(CHANNEL_ID)
    streams = get_r2_streams(r2_cfg) if r2_cfg else None
    r2_count = len(streams) if streams is not None else state.get("mirroredCount", 0)
    is_due = now - state.get("lastFullSync", 0) >= FULL_REBUILD_SECONDS
    r2_changed = streams is not None and r2_count != state.get("mirroredCount", 0)
    if latest == state.get("latestUpload") and not is_due and not r2_changed:
        return "unchanged"

    model = client.fetch_model(CHANNEL_ID)
    if not (model["videos"] or model["live"] or model["shorts"]):
        raise RuntimeError("YouTube returned no videos; keeping the existing data")

    # Only filter feed items to R2 once at least one MP4 has been uploaded to R2.
    active_streams = streams if streams else None
    version = write_site(model, out, streams=active_streams)
    state_path.write_text(
        json.dumps({
            "latestUpload": latest,
            "lastFullSync": now,
            "mirroredCount": r2_count,
        })
    )
    return f"rebuilt {version} (r2={r2_count})"


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--out", default="docs")
    args = parser.parse_args()

    api_key = os.environ.get("YOUTUBE_API_KEY")
    if not api_key:
        sys.exit("YOUTUBE_API_KEY is not set")
    print(run(YouTubeClient(api_key), args.out, r2_cfg=r2_config_from_env()))


if __name__ == "__main__":
    main()
