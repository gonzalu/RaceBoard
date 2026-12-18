#!/usr/bin/env bash
#
# Bring raceboard.env up to date with raceboard.env.example after an update.
#
# Takes the new example, puts every setting you have switched on in its place,
# shows what it found and asks before changing anything. The old file is kept
# as raceboard.env.bak_<date>_<time>. It doesn't restart RaceBoard.
#
#   bash update-env.sh         show the result, then ask
#   bash update-env.sh --yes   don't ask

set -euo pipefail
export LC_ALL=C   # sort and comm must agree on the order
cd "$(dirname "${BASH_SOURCE[0]}")"

env=raceboard.env
example=raceboard.env.example
yes=0

case "${1:-}" in
  "") ;;
  -y|--yes) yes=1 ;;
  -h|--help) sed -n '3,10s/^# \{0,1\}//p' "$0"; exit 0 ;;
  *) echo "Unknown option: $1 (try --help)" >&2; exit 2 ;;
esac

if [ ! -f "$example" ]; then
  echo "$example is missing; run this from a full copy of RaceBoard." >&2
  exit 1
fi
if [ ! -f "$env" ]; then
  echo "There's no $env yet. Start from the example:"
  echo "    cp $example $env"
  exit 1
fi

new=$(mktemp)
trap 'rm -f "$new"' EXIT

# the example, with the settings switched on in raceboard.env in their places;
# any the example no longer has go at the end
awk -F= '
  { sub(/\r$/, "") }
  FILENAME == ARGV[1] { if (/^[A-Z0-9_]+=/) mine[$1] = $0; next }
  { key = $1; sub(/^#/, "", key) }
  /^#?[A-Z0-9_]+=/ && key in mine { print mine[key]; delete mine[key]; next }
  { print }
  END { for (key in mine) print mine[key] }
' "$env" "$example" > "$new"

if cmp -s "$new" "$env"; then
  echo "$env is already up to date."
  exit 0
fi

names() { { grep -oE "$1" "$2" || true; } | tr -d '#=' | sort -u; }

echo "Your settings, kept as they are:"
{ grep -E '^[A-Z0-9_]+=' "$new" || echo "(none: everything is at its default)"; } | sed 's/^/    /'

added=$(comm -13 <(names '^#?[A-Z0-9_]+=' "$env") <(names '^#?[A-Z0-9_]+=' "$example"))
if [ -n "$added" ]; then
  echo "New since your file, all at their defaults until you set them:"
  echo "$added" | sed 's/^/    /'
fi

gone=$(comm -23 <(names '^[A-Z0-9_]+=' "$env") <(names '^#?[A-Z0-9_]+=' "$example"))
if [ -n "$gone" ]; then
  echo "Not in the example any more, kept at the end of the file:"
  echo "$gone" | sed 's/^/    /'
fi

if [ "$yes" = 0 ]; then
  read -r -p "Update $env? [y/N] " answer || answer=
  case "$answer" in
    y|Y|yes|Yes|YES) ;;
    *) echo "Nothing changed."; exit 0 ;;
  esac
fi

backup="$env.bak_$(date +%Y%m%d_%H%M%S)"
cp -p "$env" "$backup"
cat "$new" > "$env"   # keeps the file's owner and permissions
echo "Updated $env. The old one is $backup."
echo "Edit it if you want to set something new, then restart:"
echo "    sudo systemctl restart raceboard"
