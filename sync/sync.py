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

from r2_mirror import mirror_videos, r2_config_from_env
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
    is_due = now - state.get("lastFullSync", 0) >= FULL_REBUILD_SECONDS
    needs_backfill = bool(r2_cfg and state.get("mirroredCount", 0) < r2_cfg["R2_MAX_VIDEOS"])
    if latest == state.get("latestUpload") and not is_due and not needs_backfill:
        return "unchanged"

    model = client.fetch_model(CHANNEL_ID)
    if not (model["videos"] or model["live"] or model["shorts"]):
        raise RuntimeError("YouTube returned no videos; keeping the existing data")

    streams = None
    mirrored_count = state.get("mirroredCount", 0)
    if r2_cfg:
        streams, uploaded = mirror_videos(model, r2_cfg)
        mirrored_count = len(streams)
        if not streams:
            raise RuntimeError("No mirrored videos found in R2; keeping the existing data")

    version = write_site(model, out, streams=streams)
    state_path.write_text(
        json.dumps({
            "latestUpload": latest,
            "lastFullSync": now,
            "mirroredCount": mirrored_count,
        })
    )
    return f"rebuilt {version}"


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
