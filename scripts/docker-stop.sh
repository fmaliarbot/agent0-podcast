#!/bin/bash
# Stop agent0 Docker services

set -e

cd "$(dirname "$0")/.."

docker-compose down "$@"
