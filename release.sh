#!/bin/sh
# Bump the app version everywhere (app.js, version.json, index.html file links, service worker cache) before each push.
set -e
cd "$(dirname "$0")"
N=$(( $(grep -o '"v": *[0-9]*' version.json | grep -o '[0-9]*') + 1 ))
sed -i "s/^const APP_VERSION = [0-9]*;/const APP_VERSION = $N;/" app.js
printf '{"v": %s}\n' "$N" > version.json
sed -i -E "s/v=[0-9]+\"/v=$N\"/g" index.html
sed -i -E "s/podshelf-v[0-9]+/podshelf-v$N/" sw.js
echo "version $N"
