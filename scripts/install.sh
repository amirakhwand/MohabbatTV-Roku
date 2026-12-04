#!/bin/sh
# Installs the app on a Roku in Developer Mode.
# Usage: ROKU_IP=<address> scripts/install.sh
# Asks for the developer password unless ROKU_PASSWORD is set.
set -e
if [ -z "$ROKU_IP" ]; then
  echo "Set ROKU_IP to the address under Settings > Network > About on the Roku." >&2
  exit 1
fi
if [ -z "$ROKU_PASSWORD" ]; then
  if [ ! -t 0 ]; then
    echo "Run this in a Terminal window so it can ask for the developer password." >&2
    exit 1
  fi
  trap 'stty echo' EXIT
  trap 'exit 130' INT TERM
  printf "Roku developer password: "
  stty -echo
  IFS= read -r ROKU_PASSWORD
  stty echo
  trap - EXIT INT TERM
  echo
fi

cd "$(dirname "$0")/.."
scripts/package.sh

response=$(mktemp)
trap 'rm -f "$response"' EXIT
status=$(curl --silent --show-error --connect-timeout 10 --max-time 120 \
  --digest -u "rokudev:$ROKU_PASSWORD" \
  -F "mysubmit=Install" -F "archive=@build/MohabbatTV.zip" \
  -o "$response" -w "%{http_code}" "http://$ROKU_IP/plugin_install") || {
  echo "The upload to $ROKU_IP did not finish. Check the address, that Developer Mode is on, and that this Mac is on the same network." >&2
  exit 1
}

if [ "$status" = 401 ]; then
  echo "The Roku rejected the developer password." >&2
  exit 1
fi
if [ "$status" = 200 ] && grep -qi "Install Success" "$response"; then
  echo "Installed on $ROKU_IP"
elif [ "$status" = 200 ] && grep -qi "Identical to previous version" "$response"; then
  echo "This version is already installed on $ROKU_IP"
else
  echo "The install was not confirmed (HTTP $status)." >&2
  # Keep plain text only, so a reply cannot send control codes to the terminal.
  reason=$(LC_ALL=C sed 's/<[^>]*>//g' "$response" | LC_ALL=C tr -cd '\11\12\40-\176' |
    LC_ALL=C grep -iE "fail|error|invalid|install" | head -5 | LC_ALL=C cut -c1-300) || true
  if [ -n "$reason" ]; then
    printf 'Reply from %s:\n%s\n' "$ROKU_IP" "$reason" >&2
  else
    echo "Check that $ROKU_IP is the Roku and not another device." >&2
  fi
  exit 1
fi
