#!/bin/sh
# Temporary setup for the v0.3 API preview. Remove with the link: dependencies on release.
set -eu
cd "$(dirname "$0")/.."
revision=a22975ca4af479c20fb7db00571d92a5a5c89fb7
if [ ! -e .sandbox-workers/.git ]; then
  git init -q .sandbox-workers
  git -C .sandbox-workers fetch --depth=1 https://github.com/syumai/sandbox-workers.git "$revision"
  git -C .sandbox-workers checkout -q --detach FETCH_HEAD
fi
cd .sandbox-workers
if [ "$(git rev-parse HEAD)" != "$revision" ]; then
  echo "Expected sandbox-workers at $revision" >&2
  exit 1
fi

# The two binary assets are unchanged since 0.2.3. The engine build verifies
# the metered Wasm against engine-build.json. Verify the archive separately.
assets=packages/workers/perl/dist
mkdir -p "$assets"
archive=$(npm pack --silent --ignore-scripts @sandbox-engines/perl@0.2.3)
tar -xzf "$archive" -C "$assets" --strip-components=2 package/dist/engine.wasm package/dist/stdlib.bin
expected=$(node -p 'require("./scripts/runtime-sources.json").find(s => s.file === "perl.zip").sha256')
echo "$expected  $assets/stdlib.bin" | shasum -a 256 -c -

pnpm install --frozen-lockfile
for package in core cloudflare perl; do
  pnpm --dir "packages/engines/$package" run build
done
