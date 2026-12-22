#!/usr/bin/env bash
set -euo pipefail

TAG="${1:-vxpg-$(date +%s)}"
GUEST_IMG="ttl.sh/${TAG}-guest:24h"
HOST_IMG="ttl.sh/${TAG}-host:24h"

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "Building guest service: ${GUEST_IMG}"
docker build -t "${GUEST_IMG}" "${ROOT}/services/guest"
docker push "${GUEST_IMG}"

echo "Building host service: ${HOST_IMG}"
docker build -t "${HOST_IMG}" "${ROOT}/services/host"
docker push "${HOST_IMG}"

echo "GUEST_IMG=${GUEST_IMG}"
echo "HOST_IMG=${HOST_IMG}"
