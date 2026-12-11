#!/usr/bin/env bash
# Monta a pasta site/ que vai ao ar no Firebase Hosting: o HUB na raiz, o planejador em /planejador/.
# Só entra o que está nesta lista. Arquivo novo que precise ir ao ar: acrescentar aqui.
set -euo pipefail
cd "$(dirname "$0")/../.."
rm -rf site && mkdir -p site/planejador site/vendor
cp "hub-ze lo/index.html" "hub-ze lo/logo.png" "hub-ze lo/logo.svg" site/
cp "hub-ze lo/vendor/"* site/vendor/
cp planejador/index.html site/planejador/
find site -type f | sort
