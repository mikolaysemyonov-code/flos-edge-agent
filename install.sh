#!/usr/bin/env bash
# Install / upgrade FLOS edge agent on Wiren Board (public repo).
# Docker must already be installed.
#
# One-liner from Integrator UI (после «Выдать код»):
#   curl -fsSL https://raw.githubusercontent.com/mikolaysemyonov-code/flos-edge-agent/main/install.sh \
#     | bash -s -- --fresh --cloud-url https://app.example.com --project-id UUID --device-id wb-SERIAL --token TOKEN
#
set -euo pipefail

# Сразу в консоль — иначе curl|bash молчит, пока висит DNS/docker.
echo "[flos-edge-agent] start $(date -Iseconds 2>/dev/null || date)" >&2

DEFAULT_GITHUB_SLUG="${FLOS_EDGE_AGENT_GITHUB_SLUG:-mikolaysemyonov-code/flos-edge-agent}"
DEFAULT_GIT_REF="${FLOS_GIT_REF:-main}"
DEFAULT_AGENT_DIR="${FLOS_AGENT_DIR:-/opt/flos/flos-edge-agent}"
DEFAULT_DATA_DIR="${FLOS_EDGE_DATA_DIR:-/mnt/data/flos-edge}"

GITHUB_SLUG="$DEFAULT_GITHUB_SLUG"
GIT_REF="$DEFAULT_GIT_REF"
AGENT_DIR="$DEFAULT_AGENT_DIR"
DATA_DIR="$DEFAULT_DATA_DIR"
DO_CLONE=false
UPGRADE_ONLY=false
FETCH_ONLY=false
APPLY_ONLY=false
NO_BUILD=false
DO_FRESH=false
DO_UNINSTALL=false
CLOUD_URL="${FLOS_CLOUD_BASE_URL:-}"
PROJECT_ID="${FLOS_PROJECT_ID:-}"
DEVICE_ID="${FLOS_DEVICE_ID:-}"
TOKEN="${FLOS_ENROLLMENT_TOKEN:-}"
AUTH_TOKEN="${FLOS_RUNTIME_HTTP_AUTH_TOKEN:-}"

raw_base() {
  echo "https://raw.githubusercontent.com/${GITHUB_SLUG}/${GIT_REF}"
}

usage() {
  sed -n '1,12p' "$0" | sed 's/^# \{0,1\}//'
  echo "Options: --clone --fresh --uninstall --upgrade-only --git-ref REF --agent-dir DIR --data-dir DIR --github-slug owner/repo"
  echo "         --cloud-url URL --project-id ID --device-id ID --token TOKEN"
  echo "         --auth-token TOKEN (optional Bearer for /runtime/apply)"
  echo "  --fresh         чистая установка: каталоги + сброс state/agent.state.json"
  echo "  --uninstall     остановить контейнер и удалить данные агента (для установки заново)"
  echo "  --upgrade-only  обновление без нового enrollment token (креды из \$DATA_DIR/.env)"
  echo "  --fetch-only    только скачать файлы, контейнер не трогать"
  echo "  --apply-only    то же, что --upgrade-only (старый flos)"
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --clone) DO_CLONE=true; shift ;;
    --fresh) DO_FRESH=true; shift ;;
    --uninstall) DO_UNINSTALL=true; shift ;;
    --upgrade-only|--apply-only) UPGRADE_ONLY=true; shift ;;
    --no-build) NO_BUILD=true; shift ;;
    --fetch-only) FETCH_ONLY=true; UPGRADE_ONLY=true; shift ;;
    --git-ref) GIT_REF="${2:-}"; shift 2 ;;
    --agent-dir) AGENT_DIR="${2:-}"; shift 2 ;;
    --data-dir) DATA_DIR="${2:-}"; shift 2 ;;
    --github-slug) GITHUB_SLUG="${2:-}"; shift 2 ;;
    --cloud-url) CLOUD_URL="${2:-}"; shift 2 ;;
    --project-id) PROJECT_ID="${2:-}"; shift 2 ;;
    --device-id) DEVICE_ID="${2:-}"; shift 2 ;;
    --token) TOKEN="${2:-}"; shift 2 ;;
    --auth-token) AUTH_TOKEN="${2:-}"; shift 2 ;;
    -h|--help) usage; exit 0 ;;
    *)
      echo "[flos-edge-agent] unknown arg: $1" >&2
      usage >&2
      exit 1
      ;;
  esac
done

if ! command -v curl >/dev/null 2>&1; then
  echo "[flos-edge-agent] нужен curl" >&2
  exit 1
fi
if [[ "$FETCH_ONLY" != "true" ]]; then
  echo "[flos-edge-agent] проверяю docker…" >&2
  if ! command -v docker >/dev/null 2>&1; then
    echo "[flos-edge-agent] docker не найден — установите Docker на WB и повторите." >&2
    exit 1
  fi
  # compose version на WB иногда долго отвечает — таймаут, не вечный hang.
  if ! timeout 20 docker compose version >/dev/null 2>&1; then
    if ! docker compose version >/dev/null 2>&1; then
      echo "[flos-edge-agent] нужен docker compose plugin." >&2
      exit 1
    fi
  fi
  echo "[flos-edge-agent] docker ok" >&2
fi

if [[ "$DO_UNINSTALL" == "true" ]]; then
  echo "[flos-edge-agent] удаляю контейнер и локальные данные агента ($DATA_DIR)…"
  if [[ -f "$DATA_DIR/docker-compose.yml" ]]; then
    (
      cd "$DATA_DIR"
      if [[ -f "$DATA_DIR/.env" ]]; then
        docker compose --env-file "$DATA_DIR/.env" -f "$DATA_DIR/docker-compose.yml" down --remove-orphans 2>/dev/null || true
      else
        docker compose -f "$DATA_DIR/docker-compose.yml" down --remove-orphans 2>/dev/null || true
      fi
    )
  fi
  docker rm -f flos-edge-agent 2>/dev/null || true
  rm -rf "$DATA_DIR/state"
  rm -f "$DATA_DIR/.env" "$DATA_DIR/docker-compose.yml"
  echo "[flos-edge-agent] агент удалён."
  echo "Для установки заново: в сервисе «Выдать код» → install.sh --fresh …"
  exit 0
fi

# CLI flags win. Read previous .env only for missing values — never `set -a; source`
# (that exports stale FLOS_* into the shell; docker compose then prefers shell over --env-file).
CLI_CLOUD_URL="$CLOUD_URL"
CLI_PROJECT_ID="$PROJECT_ID"
CLI_DEVICE_ID="$DEVICE_ID"
CLI_TOKEN="$TOKEN"
CLI_AUTH_TOKEN="$AUTH_TOKEN"

if [[ -f "$DATA_DIR/.env" ]]; then
  # shellcheck disable=SC1090
  # Parse KEY=VALUE lines without exporting into this shell.
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ -z "$line" || "$line" == \#* ]] && continue
    key="${line%%=*}"
    val="${line#*=}"
    case "$key" in
      FLOS_CLOUD_BASE_URL) [[ -z "$CLI_CLOUD_URL" ]] && CLOUD_URL="$val" ;;
      FLOS_PROJECT_ID) [[ -z "$CLI_PROJECT_ID" ]] && PROJECT_ID="$val" ;;
      FLOS_DEVICE_ID) [[ -z "$CLI_DEVICE_ID" ]] && DEVICE_ID="$val" ;;
      FLOS_ENROLLMENT_TOKEN) [[ -z "$CLI_TOKEN" ]] && TOKEN="$val" ;;
      FLOS_RUNTIME_HTTP_AUTH_TOKEN) [[ -z "$CLI_AUTH_TOKEN" ]] && AUTH_TOKEN="$val" ;;
      FLOS_AGENT_DIR) AGENT_DIR="$val" ;;
    esac
  done < "$DATA_DIR/.env"
  [[ -n "$CLI_CLOUD_URL" ]] && CLOUD_URL="$CLI_CLOUD_URL"
  [[ -n "$CLI_PROJECT_ID" ]] && PROJECT_ID="$CLI_PROJECT_ID"
  [[ -n "$CLI_DEVICE_ID" ]] && DEVICE_ID="$CLI_DEVICE_ID"
  [[ -n "$CLI_TOKEN" ]] && TOKEN="$CLI_TOKEN"
  [[ -n "$CLI_AUTH_TOKEN" ]] && AUTH_TOKEN="$CLI_AUTH_TOKEN"
fi

if [[ -z "$CLOUD_URL" || -z "$PROJECT_ID" || -z "$DEVICE_ID" ]]; then
  echo "[flos-edge-agent] задайте --cloud-url --project-id --device-id (или env FLOS_* / $DATA_DIR/.env)." >&2
  exit 1
fi
if [[ "$UPGRADE_ONLY" != "true" && -z "$TOKEN" ]]; then
  echo "[flos-edge-agent] задайте --token (или FLOS_ENROLLMENT_TOKEN в .env)." >&2
  exit 1
fi
if [[ "$UPGRADE_ONLY" == "true" && ! -f "$DATA_DIR/.env" ]]; then
  echo "[flos-edge-agent] --upgrade-only: нет $DATA_DIR/.env" >&2
  exit 1
fi

CLOUD_URL="${CLOUD_URL%/}"
RAW="$(raw_base)"
REPO_URL="https://github.com/${GITHUB_SLUG}.git"
CLOUD_FILES="${CLOUD_URL}/api/edge-agent/files"

echo "[flos-edge-agent] install cloud=$CLOUD_URL project=$PROJECT_ID device=$DEVICE_ID fresh=$DO_FRESH"

curl_get() {
  # IPv4 first: с щита AAAA→Vercel часто «молчит» минутами.
  curl -4 -fsSL --connect-timeout 8 --max-time 25 "$@" \
    || curl -fsSL --connect-timeout 8 --max-time 25 "$@"
}

cloud_tip_reachable() {
  [[ -z "$CLOUD_URL" ]] && return 1
  echo "[flos-edge-agent] проверяю tip (макс. 8с)…" >&2
  # timeout(1): DNS AAAA до Vercel с щита игнорирует curl --max-time.
  timeout 8 curl -4 -fsS --connect-timeout 3 --max-time 7 -o /dev/null "$CLOUD_FILES/reactor-edge-agent.mjs"
}

# --git-ref main — tip если живой. Любой другой ref (sha) — только GitHub.
want_pinned_github() {
  [[ "$GIT_REF" != "main" && "$GIT_REF" != "master" ]]
}

field_dockerfile_ok() {
  [[ -s "$1" ]] && grep -qE '^COPY runtime-rules-inventory\.mjs ' "$1" && grep -qE '^COPY desk\.html ' "$1" && grep -qE '^COPY desk\.css ' "$1" && grep -qE '^COPY desk\.js ' "$1" && grep -qE '^COPY runtime-desk-shelves\.mjs ' "$1" && grep -qE '^COPY runtime-desk-dali\.mjs ' "$1" && grep -qE '^COPY runtime-desk-dali-rpc\.mjs ' "$1" && grep -qE '^COPY runtime-desk-ecler\.mjs ' "$1" && grep -qE '^COPY runtime-desk-ecler-rpc\.mjs ' "$1" && grep -qE '^COPY runtime-desk-ecler-setup\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-thermostat\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-audio\.mjs ' "$1" && grep -qE '^COPY runtime-desk-marking\.mjs ' "$1" && grep -qE '^COPY runtime-desk-groups\.mjs ' "$1" && grep -qE '^COPY runtime-desk-solutions\.mjs ' "$1" && grep -qE '^COPY runtime-desk-rules-marks\.mjs ' "$1" && grep -qE '^COPY runtime-desk-releases\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-core\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-user\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-climate\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-light\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-scenes\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-cron\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-astro\.mjs ' "$1" && grep -qE '^COPY runtime-desk-links-sheet\.mjs ' "$1" && grep -qE '^COPY runtime-desk-actuate\.mjs ' "$1" && grep -qE '^COPY runtime-desk-key-scan\.mjs ' "$1" && grep -qE '^COPY runtime-desk-line-beacon\.mjs ' "$1" && grep -qE '^COPY runtime-desk-health\.mjs ' "$1" && grep -qE '^COPY runtime-desk-audit\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-vav\.mjs ' "$1" && grep -qE '^COPY runtime-desk-field-cert\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-stale\.mjs ' "$1" && grep -qE '^COPY runtime-desk-pour-mqtt\.mjs ' "$1" && grep -qE '^COPY runtime-desk-ha-raw\.mjs ' "$1" && grep -qE '^COPY runtime-desk-serial-devices\.mjs ' "$1" && grep -qE '^COPY runtime-desk-ha-bridge\.mjs ' "$1" && grep -qE '^COPY agent-bundle-files\.txt ' "$1"
}

# Список файлов — agent-bundle-files.txt, не вторая копия в этом скрипте.
fetch_bundle() {
  local base="$1"
  local list="$AGENT_DIR/agent-bundle-files.txt"
  local f
  mkdir -p "$AGENT_DIR/lib"
  curl_get "$base/agent-bundle-files.txt" -o "$list" || return 1
  while IFS= read -r f || [[ -n "${f:-}" ]]; do
    f="${f%%#*}"
    f="$(printf '%s' "$f" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
    [[ -z "$f" || "$f" == "agent-bundle-files.txt" ]] && continue
    mkdir -p "$AGENT_DIR/$(dirname "$f")"
    curl_get "$base/$f" -o "$AGENT_DIR/$f" || return 1
  done < "$list"
  chmod +x "$AGENT_DIR/entrypoint.sh" 2>/dev/null || true
}

ensure_agent_files() {
  if [[ -d "$AGENT_DIR/.git" ]]; then
    echo "[flos-edge-agent] обновляю $AGENT_DIR ($GIT_REF)…"
    git -C "$AGENT_DIR" fetch --depth 1 origin "$GIT_REF"
    git -C "$AGENT_DIR" checkout -q "$GIT_REF" 2>/dev/null || git -C "$AGENT_DIR" checkout -q "origin/$GIT_REF"
    git -C "$AGENT_DIR" reset --hard "origin/$GIT_REF" 2>/dev/null || git -C "$AGENT_DIR" pull --ff-only origin "$GIT_REF"
    return
  fi
  if [[ "$DO_CLONE" == "true" ]]; then
    echo "[flos-edge-agent] git clone $REPO_URL → $AGENT_DIR ($GIT_REF)…"
    mkdir -p "$(dirname "$AGENT_DIR")"
    rm -rf "$AGENT_DIR"
    git clone --depth 1 --branch "$GIT_REF" "$REPO_URL" "$AGENT_DIR"
    return
  fi
  mkdir -p "$AGENT_DIR/lib"
  if want_pinned_github || [[ "$UPGRADE_ONLY" == "true" ]]; then
    echo "[flos-edge-agent] беру GitHub ($GIT_REF), tip облака не жду"
  elif cloud_tip_reachable; then
    echo "[flos-edge-agent] скачиваю файлы с tip/облака ($CLOUD_FILES)…"
    if fetch_bundle "$CLOUD_FILES" \
      && grep -q 'wb_rules_export' "$AGENT_DIR/reactor-edge-agent.mjs" 2>/dev/null \
      && field_dockerfile_ok "$AGENT_DIR/Dockerfile"; then
      return
    fi
    echo "[flos-edge-agent] tip неполный или Dockerfile без field COPY — беру GitHub"
  else
    echo "[flos-edge-agent] tip недоступен с щита (таймаут) — беру GitHub"
  fi
  echo "[flos-edge-agent] скачиваю файлы с GitHub ($RAW)…"
  fetch_bundle "$RAW"
}

# Не поднимать Restarting-контейнер, если GitHub/tip отдал JS без модуля в образе.
assert_field_image_complete() {
  local missing=0
  for f in runtime-rules-inventory.mjs wb-rules-journal-incidents.mjs runtime-control-plane-http.mjs runtime-desk-http.mjs runtime-desk-shelves.mjs runtime-desk-dali.mjs runtime-desk-dali-rpc.mjs runtime-desk-ecler.mjs runtime-desk-ecler-rpc.mjs runtime-desk-ecler-setup.mjs runtime-desk-pour-thermostat.mjs runtime-desk-pour-audio.mjs runtime-desk-ha-raw.mjs runtime-desk-serial-devices.mjs runtime-desk-ha-bridge.mjs runtime-desk-marking.mjs runtime-desk-groups.mjs runtime-desk-solutions.mjs runtime-desk-rules-marks.mjs runtime-desk-releases.mjs runtime-desk-pour.mjs runtime-desk-pour-core.mjs runtime-desk-pour-user.mjs runtime-desk-pour-climate.mjs runtime-desk-pour-climate-loop.mjs runtime-desk-pour-virt-mqtt.mjs runtime-desk-pour-occupancy.mjs runtime-desk-pour-scene-loop.mjs runtime-desk-pour-cron-loop.mjs runtime-desk-pour-audio-loop.mjs runtime-desk-pour-master.mjs runtime-desk-pour-light.mjs runtime-desk-pour-scenes.mjs runtime-desk-pour-cron.mjs runtime-desk-pour-astro.mjs runtime-desk-pour-curtain.mjs runtime-desk-pour-lint.mjs runtime-desk-pour-dali-hold.mjs runtime-desk-pour-flrt.mjs runtime-desk-mqtt-hot.mjs runtime-desk-pour-led-hold.mjs runtime-desk-actuate.mjs runtime-desk-key-scan.mjs runtime-desk-passport.mjs runtime-desk-links-sheet.mjs runtime-desk-line-beacon.mjs runtime-desk-health.mjs runtime-desk-audit.mjs runtime-desk-pour-vav.mjs runtime-desk-field-cert.mjs runtime-desk-pour-stale.mjs runtime-desk-pour-mqtt.mjs desk.html desk.css desk.js reactor-edge-agent.mjs Dockerfile agent-bundle-files.txt; do
    if [[ ! -s "$AGENT_DIR/$f" ]]; then
      echo "[flos-edge-agent] ERROR: нет $AGENT_DIR/$f — не собираю дырявый образ." >&2
      missing=1
    fi
  done
  if ! field_dockerfile_ok "$AGENT_DIR/Dockerfile"; then
    echo "[flos-edge-agent] ERROR: Dockerfile без COPY runtime-rules-inventory.mjs / desk.html — GitHub не догнали." >&2
    missing=1
  fi
  if [[ "$missing" != "0" ]]; then
    exit 1
  fi
}

install_flos_cli() {
  if [[ -s "$AGENT_DIR/flos" ]]; then
    mkdir -p /usr/local/bin
    cp "$AGENT_DIR/flos" /usr/local/bin/flos
    chmod 755 /usr/local/bin/flos
    echo "[flos-edge-agent] команда: flos update · flos upgrade"
  fi
}

ensure_agent_files
assert_field_image_complete
install_flos_cli

if [[ "$FETCH_ONLY" == "true" ]]; then
  echo "[flos-edge-agent] --fetch-only: файлы в $AGENT_DIR, контейнер не трогаю"
  echo "Дальше на щите: flos upgrade"
  exit 0
fi

if [[ ! -f "$AGENT_DIR/docker-compose.yml" ]]; then
  echo "[flos-edge-agent] не найден docker-compose.yml в $AGENT_DIR" >&2
  exit 1
fi

mkdir -p "$DATA_DIR/state" /etc/wb-rules /etc/formlogic
if [[ "$DO_FRESH" == "true" ]]; then
  echo "[flos-edge-agent] --fresh: сброс state/agent.state.json"
  rm -f "$DATA_DIR/state/agent.state.json"
fi
cp "$AGENT_DIR/docker-compose.yml" "$DATA_DIR/docker-compose.yml"

cat > "$DATA_DIR/.env" <<EOF
FLOS_AGENT_DIR=$AGENT_DIR
FLOS_EDGE_DATA_DIR=$DATA_DIR
FLOS_CLOUD_BASE_URL=$CLOUD_URL
FLOS_PROJECT_ID=$PROJECT_ID
FLOS_DEVICE_ID=$DEVICE_ID
FLOS_ENROLLMENT_TOKEN=$TOKEN
FLOS_RUNTIME_HTTP_AUTH_TOKEN=$AUTH_TOKEN
FLOS_CONTROLLER_MQTT_URL=mqtt://127.0.0.1:1883
FLOS_STRICT_SIGNATURES=false
EOF
chmod 600 "$DATA_DIR/.env"

# Compose interpolates ${VAR} from the *shell* before --env-file. Force shell to match the file.
export FLOS_AGENT_DIR="$AGENT_DIR"
export FLOS_EDGE_DATA_DIR="$DATA_DIR"
export FLOS_CLOUD_BASE_URL="$CLOUD_URL"
export FLOS_PROJECT_ID="$PROJECT_ID"
export FLOS_DEVICE_ID="$DEVICE_ID"
export FLOS_ENROLLMENT_TOKEN="$TOKEN"
export FLOS_RUNTIME_HTTP_AUTH_TOKEN="$AUTH_TOKEN"
export FLOS_CONTROLLER_MQTT_URL="mqtt://127.0.0.1:1883"
export FLOS_STRICT_SIGNATURES="false"

repair_docker_buildkit() {
  local root
  root="$(docker info -f '{{.DockerRootDir}}' 2>/dev/null || true)"
  [[ -z "$root" ]] && root="/var/lib/docker"
  local d
  for d in "$root/buildkit" /mnt/data/docker/lib/buildkit /var/lib/docker/buildkit; do
    if [[ -d "$d" ]]; then
      echo "[flos-edge-agent] BuildKit cache сношу ($d) — типичный panic cache.db" >&2
      mv "$d" "$d.bak.$(date +%s)" 2>/dev/null || rm -rf "$d" || true
    fi
  done
}

patch_js_into_container() {
  echo "[flos-edge-agent] копирую JS в живой контейнер (без docker --build)…"
  local f
  while IFS= read -r f; do
    [[ "$f" == \#* || -z "$f" ]] && continue
    [[ -f "$AGENT_DIR/$f" ]] || continue
    case "$f" in
      *.mjs|*.js|*.html|*.css|*.json)
        docker cp "$AGENT_DIR/$f" "flos-edge-agent:/app/$f" || return 1
        ;;
    esac
  done < "$AGENT_DIR/agent-bundle-files.txt"
  if [[ -d "$AGENT_DIR/lib" ]]; then
    docker cp "$AGENT_DIR/lib/." "flos-edge-agent:/app/lib/" || return 1
  fi
  docker restart flos-edge-agent
}

SKIP_COMPOSE=false
MEM_KB="$(awk '/MemTotal/{print $2}' /proc/meminfo 2>/dev/null || echo 9999999)"
if docker ps -a --filter name=flos-edge-agent --format '{{.Names}}' | grep -q '^flos-edge-agent$'; then
  if [[ "$NO_BUILD" == "true" ]] || [[ "$MEM_KB" -lt 1600000 ]] || [[ "$UPGRADE_ONLY" == "true" ]]; then
    if patch_js_into_container; then
      echo "[flos-edge-agent] контейнер перезапущен без сборки (MemTotal=${MEM_KB} kB)"
      SKIP_COMPOSE=true
    else
      echo "[flos-edge-agent] WARN: docker cp не вышел — пробую compose" >&2
    fi
  fi
fi

if [[ "$SKIP_COMPOSE" != "true" ]]; then
echo "[flos-edge-agent] docker compose up --build…"
cd "$DATA_DIR"
set +e
docker compose --env-file "$DATA_DIR/.env" -f "$DATA_DIR/docker-compose.yml" up -d --build
COMPOSE_RC=$?
set -e
if [[ "$COMPOSE_RC" != "0" ]]; then
  echo "[flos-edge-agent] compose --build exit=$COMPOSE_RC — пробую снести BuildKit cache и ещё раз" >&2
  repair_docker_buildkit
  set +e
  docker compose --env-file "$DATA_DIR/.env" -f "$DATA_DIR/docker-compose.yml" up -d --build
  COMPOSE_RC=$?
  set -e
fi
if [[ "$COMPOSE_RC" != "0" ]]; then
  # Не оставляем старый образ «как будто обновились» — иначе на щите залипает lan-desk-164.
  echo "[flos-edge-agent] ERROR: compose --build exit=$COMPOSE_RC — старый контейнер не трогаю. Смотрите лог выше." >&2
  exit "$COMPOSE_RC"
fi
fi
# Never leave the field without a running agent after install/upgrade.
if ! docker ps --filter name=flos-edge-agent --format '{{.Names}}' | grep -q '^flos-edge-agent$'; then
  echo "[flos-edge-agent] WARN: контейнер не Running — docker start / compose up -d…" >&2
  docker start flos-edge-agent 2>/dev/null || true
  docker compose --env-file "$DATA_DIR/.env" -f "$DATA_DIR/docker-compose.yml" up -d || true
fi

if [[ "$UPGRADE_ONLY" == "true" ]]; then
  echo "[flos-edge-agent] --upgrade-only: облако с щита не пингую"
else
  echo "[flos-edge-agent] проверяю облако с контроллера…"
  if timeout 12 curl -4 -fsS --connect-timeout 5 --max-time 10 -o /dev/null "$CLOUD_URL/" \
    || timeout 12 curl -fsS --connect-timeout 5 --max-time 10 -o /dev/null "$CLOUD_URL/"; then
    echo "[flos-edge-agent] облако доступно: $CLOUD_URL"
  else
    echo "[flos-edge-agent] WARN: $CLOUD_URL недоступен с щита (DNS/firewall/Tailscale/IPv6). Enroll не пройдёт." >&2
    echo "[flos-edge-agent] с щита: curl -4 -I --max-time 15 $CLOUD_URL/   и   curl -6 -I --max-time 8 $CLOUD_URL/" >&2
  fi
fi

echo "[flos-edge-agent] жду http://127.0.0.1:18081/runtime/health…"
HEALTH_OK=0
for _ in $(seq 1 90); do
  if curl -fsS --max-time 2 "http://127.0.0.1:18081/runtime/health" 2>/dev/null | grep -q '"ok"'; then
    HEALTH_OK=1
    break
  fi
  sleep 1
done

if [[ "$HEALTH_OK" != "1" ]]; then
  echo "[flos-edge-agent] ERROR: /runtime/health не ответил за 45с." >&2
  echo "--- docker ps ---" >&2
  docker ps -a --filter name=flos-edge-agent >&2 || true
  echo "--- docker logs (tail 100) ---" >&2
  docker logs --tail 100 flos-edge-agent >&2 || true
  echo "---" >&2
  echo "Частые причины: порт 18081 занят, контейнер падает, нет FLOS_* в .env." >&2
  exit 1
fi

echo "---"
echo "Health OK:"
curl -sS --max-time 3 "http://127.0.0.1:18081/runtime/health" || true
echo
echo "Стол пуска: http://127.0.0.1:18081/  (с Mac в той же сети: http://<ip-щита>:18081/)"
echo "Облако шину не снимает — пуск в этом браузере."
echo "Если «агент не зарегистрирован»: docker logs --tail 50 flos-edge-agent | grep -E 'enroll|fetch'"
echo "Обновление агента (не прошивка WB, не wb-rules):"
echo "  flos upgrade"
echo "  или: curl -fsSL $RAW/install.sh | bash -s -- --upgrade-only"
echo "Удаление (переустановка):"
echo "  curl -fsSL $RAW/install.sh | bash -s -- --uninstall"
