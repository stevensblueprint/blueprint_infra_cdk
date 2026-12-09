#!/bin/sh
# Downloads AWS DynamoDB Local (needs Java 17+) into .local/dynamodb for tests and the dev server.
set -eu
cd "$(dirname "$0")/.."
dest=.local/dynamodb
[ -f "$dest/DynamoDBLocal.jar" ] && exit 0
mkdir -p "$dest"
base=https://d1ni2b6xgvw0s0.cloudfront.net/v2.x/dynamodb_local_latest.tar.gz
curl -sSfL -o "$dest/ddb.tar.gz" "$base"
want=$(curl -sSfL "$base.sha256" | cut -d' ' -f1)
got=$(shasum -a 256 "$dest/ddb.tar.gz" | cut -d' ' -f1)
[ "$want" = "$got" ] || { echo "DynamoDB Local checksum mismatch" >&2; exit 1; }
tar xzf "$dest/ddb.tar.gz" -C "$dest"
