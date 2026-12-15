#!/usr/bin/env bash
# Disposable hosted CI only. Run a separate engine with fresh mutual TLS credentials so the
# CLI, BuildKit and Dockerode all talk directly to the same authenticated loopback endpoint.
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" == true && "${RUNNER_ENVIRONMENT:-}" == github-hosted ]]
[[ "$PWD" == "$GITHUB_WORKSPACE" && "$(uname -s)" == Linux ]]
[[ "${HAPPY_TEST_SCRATCH:-}" == "$PWD/.local/tests-"* ]]
umask 077
work="$(mktemp -d "$HAPPY_TEST_SCRATCH/docker.XXXXXX")"
export DOCKER_CERT_PATH="$work/client" DOCKER_TLS_VERIFY=1
mkdir -p "$DOCKER_CERT_PATH" "$work/scratch"
unset DOCKER_CONTEXT BUILDX_BUILDER BUILDKIT_HOST
port="$(node --input-type=module -e 'import {loopbackTestPort} from "./scripts/loopbackTestPort.ts"; console.log(await loopbackTestPort())')"
export DOCKER_HOST="tcp://127.0.0.1:$port"
openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=happy-test-ca \
    -keyout "$work/ca.key" -out "$DOCKER_CERT_PATH/ca.pem" 2>"$work/openssl.log"
for side in server client; do
    printf 'extendedKeyUsage=%sAuth\n' "$side" >"$work/extensions"
    if [[ "$side" == server ]]; then printf 'subjectAltName=IP:127.0.0.1\n' >>"$work/extensions"; fi
    openssl req -newkey rsa:2048 -nodes -subj "/CN=$side" -keyout "$work/$side.key" \
        -out "$work/$side.csr" 2>>"$work/openssl.log"
    openssl x509 -req -days 1 -CA "$DOCKER_CERT_PATH/ca.pem" -CAkey "$work/ca.key" \
        -CAcreateserial -extfile "$work/extensions" -in "$work/$side.csr" -out "$work/$side.pem"
done
mv "$work/client.pem" "$DOCKER_CERT_PATH/cert.pem"
mv "$work/client.key" "$DOCKER_CERT_PATH/key.pem"
# Let the disposable runner's service manager own the engine, including its runtime and teardown.
unit="happy-docker-${work##*.}"
cleanup() {
    sudo systemctl stop "$unit" || true
    sudo rm -rf -- "$work/data" "$work/exec" "$work/scratch"
}
trap cleanup EXIT
sudo systemd-run --unit="$unit" --collect --property=Type=exec \
    --setenv="TMPDIR=$work/scratch" --setenv="TEMP=$work/scratch" --setenv="TMP=$work/scratch" \
    "$(command -v dockerd)" --host="$DOCKER_HOST" --tlsverify \
    --tlscacert="$DOCKER_CERT_PATH/ca.pem" --tlscert="$work/server.pem" --tlskey="$work/server.key" \
    --data-root="$work/data" --exec-root="$work/exec" --pidfile="$work/engine.pid" \
    --bridge=none --iptables=false --ip6tables=false --ip-forward=false --ip-masq=false
for attempt in {1..100}; do
    if docker info >/dev/null 2>&1; then break; fi
    if ! systemctl is-active --quiet "$unit"; then sudo journalctl -u "$unit"; exit 1; fi
    sleep 0.2
done
docker info >/dev/null
docker build --tag happy-agent-compute-test:local packages/happy-agent-compute/tests/fixtures
bash packages/happy-agent-supervisor/scripts/test-container-namespaces.sh
pnpm --filter @slopus/happy-agent-compute test:live:docker
