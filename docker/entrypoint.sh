#!/bin/sh
# Container start (Dockerfile ENTRYPOINT, run by bin/litkit-docker): verifies state volume writability,
# points localhost URLs at host.docker.internal, and starts litdesk on 8765. Never prints setting values.
set -eu
umask 022
state_root="${HOME:-}"
[ -n "$state_root" ] && [ "$state_root" != / ] || state_root=/home/litkit
if [ -d "$state_root/.local" ]; then
  if [ ! -w "$state_root/.local" ]; then
    echo "litkit-docker: $state_root/.local is not writable by uid $(id -u) (UID mismatch on the state volume or LITKIT_STATE_DIR? Remove/re-create the Docker volume or fix LITKIT_STATE_DIR ownership)" >&2
    exit 1
  fi
  mkdir -p "$state_root/.local/share" "$state_root/.local/state" "$state_root/.local/cache" "$state_root/.local/config"
fi
unset state_root
changed=""
for v in LITKIT_OLLAMA_URL LITDESK_AGENT_URL LITKIT_OPENCODE_URL; do
  eval "val=\"\${$v-}\""
  new="$(printf '%s' "$val" | sed -E 's#^([A-Za-z][A-Za-z0-9+.-]*://([^/]*@)?)(localhost|127\.0\.0\.1|\[::1\])([:/]|$)#\1host.docker.internal\4#')"
  if [ "$new" != "$val" ]; then export "$v=$new"; changed="$changed $v"; fi
done
[ -z "$changed" ] || echo "litkit-docker:$changed: localhost is the container here, so they point at host.docker.internal (your machine)"
export LITKIT_OLLAMA_URL="${LITKIT_OLLAMA_URL:-http://host.docker.internal:11434}"
unset val new changed v
cd /app
exec bin/litkit serve --host 0.0.0.0 --port 8765 --agent-port 8766
