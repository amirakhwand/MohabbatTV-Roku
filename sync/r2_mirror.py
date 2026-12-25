"""Mirrors channel videos to Cloudflare R2 as Roku-compatible MP4 files.

Roku's native Video player requires direct MP4 or HLS URLs. This module keeps a
rolling set of channel videos (newest first) mirrored in Cloudflare R2 under
`videos/<videoId>.mp4`, skipping any video already uploaded.
"""

import os
import subprocess
import tempfile
from pathlib import Path

import boto3
from botocore.config import Config


def r2_config_from_env():
    keys = (
        "R2_ACCOUNT_ID",
        "R2_ACCESS_KEY_ID",
        "R2_SECRET_ACCESS_KEY",
        "R2_BUCKET",
        "R2_PUBLIC_URL",
    )
    values = {k: os.environ.get(k, "").strip() for k in keys}
    if not all(values.values()):
        return None
    values["R2_PUBLIC_URL"] = values["R2_PUBLIC_URL"].rstrip("/")
    values["R2_MAX_VIDEOS"] = int(os.environ.get("R2_MAX_VIDEOS", "100"))
    values["R2_MAX_UPLOADS_PER_RUN"] = int(os.environ.get("R2_MAX_UPLOADS_PER_RUN", "10"))
    return values


def _s3_client(cfg):
    return boto3.client(
        "s3",
        endpoint_url=f"https://{cfg['R2_ACCOUNT_ID']}.r2.cloudflarestorage.com",
        aws_access_key_id=cfg["R2_ACCESS_KEY_ID"],
        aws_secret_access_key=cfg["R2_SECRET_ACCESS_KEY"],
        region_name="auto",
        config=Config(
            signature_version="s3v4",
            s3={"addressing_style": "path"},
            request_checksum_calculation="when_required",
            response_checksum_validation="when_required",
        ),
    )


def list_existing_videos(client, bucket):
    existing = set()
    paginator = client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket, Prefix="videos/"):
        for obj in page.get("Contents", []):
            key = obj["Key"]
            if key.startswith("videos/") and key.endswith(".mp4"):
                existing.add(key[len("videos/") : -len(".mp4")])
    return existing


def _collect_target_ids(model, limit):
    ordered, seen = [], set()
    for section in ("videos", "shorts", "live"):
        for item in model.get(section, []):
            vid = item["id"]
            if vid not in seen:
                seen.add(vid)
                ordered.append(vid)
            if len(ordered) >= limit:
                return ordered
    for playlist in model.get("playlists", []):
        for item in playlist.get("items", []):
            vid = item["id"]
            if vid not in seen:
                seen.add(vid)
                ordered.append(vid)
            if len(ordered) >= limit:
                return ordered
    return ordered


def _download_mp4(video_id, dest_dir):
    out_template = str(dest_dir / f"{video_id}.%(ext)s")
    # Roku natively decodes H.264 (avc1) + AAC (mp4a) in an MP4 container.
    fmt = (
        "bestvideo[vcodec^=avc1][height<=720]+bestaudio[acodec^=mp4a]/"
        "best[ext=mp4][vcodec^=avc1][height<=720]/"
        "best[ext=mp4][height<=720]/best[ext=mp4]"
    )
    cmd = [
        "yt-dlp",
        "--no-playlist",
        "--quiet",
        "--no-warnings",
        "-f",
        fmt,
        "--merge-output-format",
        "mp4",
        "--postprocessor-args",
        "ffmpeg:-movflags +faststart",
        "-o",
        out_template,
        f"https://www.youtube.com/watch?v={video_id}",
    ]
    result = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
    mp4 = dest_dir / f"{video_id}.mp4"
    if result.returncode != 0 or not mp4.exists():
        print(f"Skipping {video_id}: yt-dlp failed ({result.stderr.strip()[:200]})")
        return None
    return mp4


def mirror_videos(model, cfg):
    """Mirrors missing target videos to R2 and returns (streams_map, uploaded_count)."""
    client = _s3_client(cfg)
    bucket = cfg["R2_BUCKET"]
    public_url = cfg["R2_PUBLIC_URL"]

    existing = list_existing_videos(client, bucket)
    targets = _collect_target_ids(model, cfg["R2_MAX_VIDEOS"])
    missing = [vid for vid in targets if vid not in existing][: cfg["R2_MAX_UPLOADS_PER_RUN"]]

    uploaded = 0
    with tempfile.TemporaryDirectory() as tmp:
        tmp_path = Path(tmp)
        for vid in missing:
            mp4 = _download_mp4(vid, tmp_path)
            if mp4 is None:
                continue
            try:
                client.upload_file(
                    str(mp4),
                    bucket,
                    f"videos/{vid}.mp4",
                    ExtraArgs={
                        "ContentType": "video/mp4",
                        "CacheControl": "public, max-age=31536000, immutable",
                    },
                )
                existing.add(vid)
                uploaded += 1
                print(f"Mirrored {vid} -> r2://{bucket}/videos/{vid}.mp4")
            finally:
                mp4.unlink(missing_ok=True)

    streams = {vid: f"{public_url}/videos/{vid}.mp4" for vid in existing}
    return streams, uploaded
