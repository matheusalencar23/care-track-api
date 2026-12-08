#!/usr/bin/env bash
set -euo pipefail

dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$dir"

version="${1:-}"

if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "Uso: $0 <versão>, por exemplo: $0 2.2.0" >&2
  exit 1
fi

if [[ ! -f .env ]]; then
  echo "Arquivo .env não encontrado em $dir (copie o .env.example e preencha)" >&2
  exit 1
fi

exec 9> .deploy.lock
if ! flock --nonblock 9; then
  echo "Outro deploy está em andamento" >&2
  exit 1
fi

set_version() {
  if grep -q '^API_VERSION=' .env; then
    sed -i "s/^API_VERSION=.*/API_VERSION=$1/" .env
  else
    echo "API_VERSION=$1" >> .env
  fi
}

running_version() {
  docker compose exec -T api node -e \
    "fetch('http://localhost:3001/api/v1/health').then(r => r.json()).then(b => console.log(b.version)).catch(() => process.exit(1))"
}

previous="$(sed -n 's/^API_VERSION=//p' .env)"

echo "Deploy da versão $version (anterior: ${previous:-nenhuma})"
set_version "$version"

if ! docker compose pull api caddy postgres; then
  echo "Falha ao baixar as imagens da versão $version" >&2
  set_version "$previous"
  exit 1
fi

docker compose up --detach --wait postgres

if ! docker compose run --rm migrate; then
  echo "Falha nas migrações: a versão anterior continua no ar" >&2
  set_version "$previous"
  exit 1
fi

if docker compose up --detach --wait --wait-timeout 120 --remove-orphans api caddy \
  && [[ "$(running_version)" == "$version" ]]; then
  echo "Versão $version no ar"
  docker image prune --force --filter "until=168h" > /dev/null
  exit 0
fi

echo "A versão $version não ficou saudável" >&2
docker compose logs --tail 50 api >&2 || true
set_version "$previous"

if [[ -z "$previous" ]]; then
  echo "Não há versão anterior para restaurar" >&2
  exit 1
fi

echo "Voltando para a versão $previous" >&2
docker compose up --detach --wait --wait-timeout 120 api
exit 1
