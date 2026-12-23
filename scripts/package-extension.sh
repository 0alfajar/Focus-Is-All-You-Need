#!/usr/bin/env bash
set -euo pipefail

commit=$(git rev-parse --verify "${1:?usage: package-extension.sh COMMIT OUTPUT_DIR}^{commit}")
output_dir=${2:?usage: package-extension.sh COMMIT OUTPUT_DIR}
key_file=${CRX_PRIVATE_KEY_FILE:?Set CRX_PRIVATE_KEY_FILE to the extension signing key}
chrome=${CHROME_BIN:-google-chrome}
build_number=$(git rev-list --first-parent --count "$commit")
name="focus-is-all-you-need-${commit:0:12}"

mkdir -p "$output_dir"
output_dir=$(cd "$output_dir" && pwd)
work_dir=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/focus-package.XXXXXXXX")
trap 'rm -rf "$work_dir"' EXIT

git archive "$commit" extension LICENSE | tar -x -C "$work_dir"
cp "$work_dir/LICENSE" "$work_dir/extension/LICENSE"

# Chrome uses the manifest version to recognize an upgrade. Keep the source
# version and advance its fourth component for each commit on main.
python3 - "$work_dir/extension/manifest.json" "$build_number" <<'PY'
import json
import sys
from pathlib import Path

path = Path(sys.argv[1])
manifest = json.loads(path.read_text())
components = manifest["version"].split(".")
components.extend(["0"] * (4 - len(components)))
revision = int(components[3]) + int(sys.argv[2])
if revision > 65535:
    raise SystemExit("Build version exceeds Chrome's maximum fourth component of 65535")
components[3] = str(revision)
manifest["version"] = ".".join(components)
path.write_text(json.dumps(manifest, indent=2) + "\n")
PY

"$chrome" --headless --no-first-run --user-data-dir="$work_dir/profile" \
  --pack-extension="$work_dir/extension" --pack-extension-key="$key_file"
test -s "$work_dir/extension.crx"
(
  cd "$work_dir/extension"
  zip -qr "$work_dir/extension.zip" .
)
mv "$work_dir/extension.crx" "$output_dir/$name.crx"
mv "$work_dir/extension.zip" "$output_dir/$name.zip"
