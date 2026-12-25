"""Maps channel videos to MP4 files hosted in Cloudflare R2.

Roku's native Video player requires direct MP4 or HLS URLs. This module lists
every `videos/<videoId>.mp4` object stored in the configured Cloudflare R2
bucket and returns a `{videoId: public_https_url}` map for `site_writer.py`.
"""

import argparse
import os
import sys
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


def get_r2_streams(cfg):
    """Returns `{videoId: public_mp4_url}` for every MP4 currently in R2."""
    client = _s3_client(cfg)
    existing = list_existing_videos(client, cfg["R2_BUCKET"])
    public_url = cfg["R2_PUBLIC_URL"]
    return {vid: f"{public_url}/videos/{vid}.mp4" for vid in existing}


def upload_video(video_id, mp4_path, cfg):
    """Uploads a local Roku-compatible MP4 to `videos/<videoId>.mp4` in R2."""
    path = Path(mp4_path)
    if not path.is_file():
        raise FileNotFoundError(f"Video file not found: {path}")
    client = _s3_client(cfg)
    key = f"videos/{video_id}.mp4"
    client.upload_file(
        str(path),
        cfg["R2_BUCKET"],
        key,
        ExtraArgs={
            "ContentType": "video/mp4",
            "CacheControl": "public, max-age=31536000, immutable",
        },
    )
    return f"{cfg['R2_PUBLIC_URL']}/{key}"


def main():
    parser = argparse.ArgumentParser(description="Upload a local MP4 to Cloudflare R2 for MohabbatTV.")
    parser.add_argument("video_id", help="11-character YouTube video ID")
    parser.add_argument("mp4_path", help="Path to local H.264/AAC MP4 file")
    args = parser.parse_args()

    cfg = r2_config_from_env()
    if not cfg:
        sys.exit("Set R2_ACCOUNT_ID, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, R2_BUCKET, and R2_PUBLIC_URL")
    url = upload_video(args.video_id, args.mp4_path, cfg)
    print(f"Uploaded: {url}")


if __name__ == "__main__":
    main()
