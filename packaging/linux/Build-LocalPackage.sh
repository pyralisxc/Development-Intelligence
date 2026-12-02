#!/bin/sh
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
out=${1:-"$root/.package-build/local-linux"}
mkdir -p "$out"
stage=$(mktemp -d "${TMPDIR:-/tmp}/di-local-package.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT HUP INT TERM
bundle="$stage/Development-Intelligence-Local"
mkdir -p "$bundle/scripts" "$bundle/runtime"
cd "$root"
npm run build
cp -R dist node_modules "$bundle/"
cp package.json package-lock.json "$bundle/"
cp scripts/install-local.mjs scripts/local-legacy-preflight.mjs scripts/local-legacy-data-check.mjs scripts/local-migration-backup.mjs scripts/local-migration-swap.mjs scripts/local-migration.mjs scripts/local-launcher.mjs scripts/local-home.mjs scripts/local-bootstrap.mjs scripts/local-process-guard.mjs scripts/local-release-state.mjs scripts/local-release-verification.mjs scripts/local-release-download.mjs scripts/local-release-prepare.mjs scripts/local-release-apply.mjs scripts/local-release-probe.mjs scripts/local-release-task.mjs scripts/local-uninstall-helper.mjs scripts/run-oss-understanding.mjs scripts/node-test-events-reporter.mjs "$bundle/scripts/"
cp "$(command -v node)" "$bundle/runtime/node"
revision=$(git rev-parse HEAD)
case "${GITHUB_REF:-}" in refs/heads/main) track=main;; refs/heads/preview) track=preview;; *) track=development;; esac
if [ -n "$(git status --porcelain --untracked-files=normal)" ]; then revision=; track=development; fi
DI_PACKAGE_REVISION="$revision" DI_PACKAGE_TRACK="$track" node --input-type=module -e 'import fs from "node:fs"; const p=JSON.parse(fs.readFileSync("package.json","utf8")); fs.writeFileSync(process.argv[1],JSON.stringify({version:p.version,sourceRevision:process.env.DI_PACKAGE_REVISION||null,track:process.env.DI_PACKAGE_TRACK,sequence:Number(process.env.GITHUB_RUN_NUMBER||0),minimumLauncher:1,launcherVersion:1,minimumBootstrap:1,engineAPI:1,launcherEngineMin:1,launcherEngineMax:1,platform:process.platform,architecture:process.arch,data:{readMin:1,readMax:1,write:1}},null,2)+"\n");' "$bundle/release.json"
cp "$bundle/release.json" "$out/release.json"
if [ -f packaging/release-trust.json ]; then cp packaging/release-trust.json "$bundle/release-trust.json"; fi
cat > "$bundle/Install-Local.sh" <<'EOF'
#!/bin/sh
set -eu
bundle=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
exec "$bundle/runtime/node" "$bundle/scripts/install-local.mjs" "$@"
EOF
chmod +x "$bundle/Install-Local.sh" "$bundle/runtime/node"
tar -C "$stage" -czf "$out/Development-Intelligence-Local-linux-$(uname -m).tar.gz" Development-Intelligence-Local
printf 'Local package: %s\n' "$out/Development-Intelligence-Local-linux-$(uname -m).tar.gz"
