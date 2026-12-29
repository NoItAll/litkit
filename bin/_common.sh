# Shared POSIX sh helpers loaded by bin/litkit-docker, bin/litkit-sbx, and bin/opencode-litkit right after die().
# Compatible with both `set -eu` and non-`set -e` callers, and with minimal-PATH environments.

home() {
  case "${1:-}" in
    "~") [ -n "${HOME:-}" ] || return 1; printf '%s\n' "$HOME" ;;
    "~/"*) [ -n "${HOME:-}" ] || return 1; printf '%s\n' "$HOME/${1#"~/"}" ;;
    *) printf '%s\n' "${1:-}" ;;
  esac
}

# Resolve a candidate path without creating directories yet (refuses '..' through non-existent parents).
resolve_path() {
  case "${1:-}" in ""|-*|*[[:cntrl:]]*) return 1 ;; esac
  _p="$(home "$1")" || return 1
  case "$_p" in /*) ;; *) _p="$(pwd)/$_p" ;; esac
  while [ "$_p" != / ]; do
    case "$_p" in */) _p="${_p%/}" ;; *) break ;; esac
  done
  _tail=""
  while [ ! -d "$_p" ] && [ "$_p" != / ]; do
    [ ! -L "$_p" ] || { unset _p _tail _base; return 1; }
    _base="$(basename -- "$_p")"
    [ "$_base" != ".." ] || { unset _p _tail _base; return 1; }
    [ "$_base" = "." ] || _tail="/$_base$_tail"
    _p="$(dirname -- "$_p")"
  done
  _p="$(cd -P -- "$_p" 2> /dev/null && pwd)" || { unset _p _tail _base; return 1; }
  [ "$_p" = / ] && printf '%s\n' "${_tail:-/}" || printf '%s%s\n' "$_p" "$_tail"
  unset _p _tail _base
}

lower() { printf '%s' "${1:-}" | tr '[:upper:]' '[:lower:]'; }
sh_quote() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }
IS_DARWIN=0
if [ "$(uname 2>/dev/null || true)" = Darwin ]; then IS_DARWIN=1; fi
norm_case() { if [ "$IS_DARWIN" = 1 ]; then lower "${1:-}"; else printf '%s' "${1:-}"; fi; }

is_opencode_v2() {
  case "$(opencode --version 2>/dev/null | head -n 1)" in
    'opencode v2.'[0-9]*|'opencode 2.'[0-9]*|'2.'[0-9]*|'v2.'[0-9]*) return 0 ;;
    *) return 1 ;;
  esac
}

validate_instance_name() {
  _vin="$1" _vin_lbl="${2:-LITKIT_INSTANCE}"
  case "$_vin" in
    [abcdefghijklmnopqrstuvwxyz0123456789]*)
      case "$_vin" in *[!abcdefghijklmnopqrstuvwxyz0123456789._-]*) die "bad $_vin_lbl name (use lowercase [a-z0-9._-]): $_vin" ;; esac ;;
    *) die "bad $_vin_lbl name (use lowercase [a-z0-9._-]): $_vin" ;;
  esac
  [ "${#_vin}" -le 40 ] || die "$_vin_lbl too long (max 40 chars): $_vin"
  unset _vin _vin_lbl
}

_validate_bridge_secret() {
  _vbs_lbl="$1" _vbs_val="$2" _vbs_kind="${3:-}"
  case "$_vbs_val" in ''|*[[:space:]]*|*[[:cntrl:]]*) die "$_vbs_lbl must be >= 16 non-whitespace characters" ;; esac
  [ "${#_vbs_val}" -ge 16 ] || die "$_vbs_lbl must be >= 16 characters"
  if [ "$_vbs_kind" = password ]; then
    case "$_vbs_val" in *[Rr][Ee][Pp][Ll][Aa][Cc][Ee]*) die "$_vbs_lbl looks like a placeholder; set a real secret (>= 16 chars)" ;; esac
  fi
  unset _vbs_lbl _vbs_val _vbs_kind
}

# Resolve and validate host-side launcher state dir (${XDG_STATE_HOME:-~/.local/state}/litkit).
# Refuses relative XDG_STATE_HOME, symlinks on base or leaf, system dirs, $HOME, sensitive dotdirs, and $ROOT.
resolve_host_state_dir() {
  if [ -n "${XDG_STATE_HOME:-}" ]; then
    case "$XDG_STATE_HOME" in
      /*|"~/"*) _rhsd_base="$XDG_STATE_HOME" ;;
      *) die "XDG_STATE_HOME must be an absolute path or start with ~/ (got $XDG_STATE_HOME)" ;;
    esac
  elif [ -n "${HOME:-}" ]; then
    _rhsd_base="$HOME/.local/state"
  else
    return 1
  fi
  _rhsd_bexp="$(home "$_rhsd_base")" || return 1
  while [ "$_rhsd_bexp" != / ]; do
    case "$_rhsd_bexp" in */) _rhsd_bexp="${_rhsd_bexp%/}" ;; *) break ;; esac
  done
  [ "$_rhsd_bexp" != / ] || die "host state base dir cannot be /"
  [ ! -L "$_rhsd_bexp" ] || die "host state base dir ($_rhsd_bexp) cannot be a symlink"
  _rhsd_raw="$_rhsd_bexp/litkit"
  [ ! -L "$_rhsd_raw" ] || die "host state dir ($_rhsd_raw) cannot be a symlink"
  _rhsd_dir="$(resolve_path "$_rhsd_raw")" || die "cannot resolve host state dir ($_rhsd_raw)"
  [ ! -L "$_rhsd_dir" ] || die "host state dir ($_rhsd_dir) cannot be a symlink"
  check_safe_dir host_state "host state dir" "$_rhsd_dir"
  printf '%s\n' "$_rhsd_dir"
  unset _rhsd_base _rhsd_bexp _rhsd_raw _rhsd_dir
}

# Load or atomically initialize host-side bridge secrets (OPENCODE_SERVER_PASSWORD, LITKIT_AGENT_TOKEN)
# for sandbox $1. Precedence: caller env / .env > ~/.local/state/litkit/bridge-<sb>.env (0600, race-safe ln).
load_bridge_env() {
  _lbe_sb="$1"
  if [ -z "${OPENCODE_SERVER_PASSWORD:-}" ] && [ -n "${LITKIT_AGENT_PASSWORD:-}" ]; then
    OPENCODE_SERVER_PASSWORD="$LITKIT_AGENT_PASSWORD"
  fi
  if [ -n "${OPENCODE_SERVER_PASSWORD:-}" ] && [ -n "${LITKIT_AGENT_TOKEN:-}" ]; then
    _validate_bridge_secret OPENCODE_SERVER_PASSWORD "$OPENCODE_SERVER_PASSWORD" password
    _validate_bridge_secret LITKIT_AGENT_TOKEN "$LITKIT_AGENT_TOKEN"
    export OPENCODE_SERVER_PASSWORD LITKIT_AGENT_TOKEN
    unset _lbe_sb
    return 0
  fi
  _lbe_dir="$(resolve_host_state_dir)" || die "cannot locate host bridge state dir (set HOME/XDG_STATE_HOME or pass OPENCODE_SERVER_PASSWORD and LITKIT_AGENT_TOKEN)"
  _lbe_file="$_lbe_dir/bridge-$_lbe_sb.env"
  [ ! -L "$_lbe_file" ] || die "host bridge secret file ($_lbe_file) cannot be a symlink"
  if [ ! -e "$_lbe_file" ]; then
    _lbe_pw="$(od -An -tx1 -N24 /dev/urandom 2>/dev/null | tr -d ' \n\t' || true)"
    _lbe_tok="$(od -An -tx1 -N32 /dev/urandom 2>/dev/null | tr -d ' \n\t' || true)"
    case "$_lbe_pw" in ''|*[!0-9a-f]*) _lbe_pw="" ;; esac
    case "$_lbe_tok" in ''|*[!0-9a-f]*) _lbe_tok="" ;; esac
    [ "${#_lbe_pw}" -eq 48 ] && [ "${#_lbe_tok}" -eq 64 ] || die "failed to generate random bridge secrets from /dev/urandom"
    (
      umask 077
      mkdir -p "$_lbe_dir" && chmod 700 "$_lbe_dir" || exit 1
      _lbe_tmp="$(mktemp "$_lbe_dir/.bridge-$_lbe_sb.XXXXXX")" || exit 1
      printf 'OPENCODE_SERVER_PASSWORD=%s\nLITKIT_AGENT_TOKEN=%s\n' "$_lbe_pw" "$_lbe_tok" > "$_lbe_tmp" &&
        chmod 600 "$_lbe_tmp" || { rm -f "$_lbe_tmp"; exit 1; }
      if ! ln "$_lbe_tmp" "$_lbe_file" 2>/dev/null; then
        rm -f "$_lbe_tmp"
        [ -e "$_lbe_file" ] || exit 1
      else
        rm -f "$_lbe_tmp"
      fi
    ) || die "cannot initialize host bridge secret file $_lbe_file"
    unset _lbe_pw _lbe_tok
  fi
  [ -f "$_lbe_file" ] && [ ! -L "$_lbe_file" ] || die "host bridge secret file ($_lbe_file) must be a regular file"
  _lbe_cr="$(printf '\r')"
  while IFS= read -r _lbe_ln || [ -n "$_lbe_ln" ]; do
    _lbe_ln="${_lbe_ln%"$_lbe_cr"}"
    _lbe_ln="${_lbe_ln#"${_lbe_ln%%[! 	]*}"}"
    case "$_lbe_ln" in ''|\#*) continue ;; *=*) ;; *) continue ;; esac
    _lbe_k="${_lbe_ln%%=*}"; _lbe_v="${_lbe_ln#*=}"
    _lbe_k="${_lbe_k%"${_lbe_k##*[! 	]}"}"; _lbe_v="${_lbe_v#"${_lbe_v%%[! 	]*}"}"
    _lbe_v="${_lbe_v%"${_lbe_v##*[! 	]}"}"
    case "$_lbe_k" in
      OPENCODE_SERVER_PASSWORD) [ -n "${OPENCODE_SERVER_PASSWORD:-}" ] || OPENCODE_SERVER_PASSWORD="$_lbe_v" ;;
      LITKIT_AGENT_TOKEN) [ -n "${LITKIT_AGENT_TOKEN:-}" ] || LITKIT_AGENT_TOKEN="$_lbe_v" ;;
    esac
  done < "$_lbe_file"
  unset _lbe_sb _lbe_base _lbe_dir _lbe_file _lbe_cr _lbe_ln _lbe_k _lbe_v
  _validate_bridge_secret OPENCODE_SERVER_PASSWORD "${OPENCODE_SERVER_PASSWORD:-}" password
  _validate_bridge_secret LITKIT_AGENT_TOKEN "${LITKIT_AGENT_TOKEN:-}"
  export OPENCODE_SERVER_PASSWORD LITKIT_AGENT_TOKEN
}

warn_cloud_sync_workspace() {
  _wc="$(lower "$1")" _wp="${2:-litkit}"
  case "$_wc" in
    *"/library/cloudstorage/"*|*"/library/mobile documents/com~apple~clouddocs"|*"/library/mobile documents/com~apple~clouddocs/"*|\
    *"/dropbox"|*"/dropbox/"*|*"/onedrive"|*"/onedrive/"*|*"/onedrive -"*|*"/google drive"|*"/google drive/"*|*"/icloud drive"|*"/icloud drive/"*)
      printf '%s: warning: workspace (%s) is inside a cloud-synced folder; sync can damage the database — move the workspace, or pause sync while litkit runs\n' "$_wp" "$1" >&2 ;;
  esac
  unset _wc _wp
}

validate_sandbox_name() {
  _vsn="$1" _vsn_lbl="${2:-LITDESK_SANDBOX}"
  case "$_vsn" in
    [A-Za-z0-9]*)
      case "$_vsn" in *[!A-Za-z0-9._-]*) die "bad $_vsn_lbl name: $_vsn" ;; esac ;;
    *) die "bad $_vsn_lbl name: $_vsn" ;;
  esac
  case "$_vsn" in
    [Ll][Ii][Tt][Dd][Ee][Ss][Kk]) die "$_vsn_lbl cannot be named litdesk (the container's host name)" ;;
  esac
  unset _vsn _vsn_lbl
}

# Validate workspace/state/vault directory BEFORE mkdir: refuse /, system dirs, $HOME & parents,
# sensitive dotdirs, $ROOT overlaps, and (for mounts) ':'.
# Usage: check_safe_dir <vault|state|host_state|opencode> <label> <dir> [vault_for_state_overlap]
check_safe_dir() {
  _csd_kind="$1" _csd_lbl="$2" _csd_dir="$3" _csd_vault="${4:-}"
  if [ "$_csd_kind" != opencode ]; then
    case "$_csd_dir" in
      ""|-*|*:*|*[[:cntrl:]]*) die "$_csd_lbl ($_csd_dir) has an unsafe path (must not contain ':', control chars, or start with '-')" ;;
    esac
  fi
  _csd_dc="$(norm_case "$_csd_dir")"
  if [ "$_csd_kind" != opencode ]; then
    case "$_csd_dc" in
      /volumes|/volumes/*|/Volumes|/Volumes/*)
        die "$_csd_lbl ($_csd_dir) is on an external volume (/Volumes), which is not supported (detachable disks can damage the database)" ;;
    esac
  fi
  case "$_csd_dc" in
    /|/etc|/etc/*|/private/etc|/private/etc/*|/run|/run/*|/var/run|/var/run/*|/private/var/run|/private/var/run/*|\
    /var|/var/lib|/var/lib/*|/var/log|/var/log/*|/var/db|/var/db/*|/var/root|/var/root/*|\
    /private/var|/private/var/lib|/private/var/lib/*|/private/var/log|/private/var/log/*|\
    /private/var/db|/private/var/db/*|/private/var/root|/private/var/root/*|\
    /usr|/usr/*|/opt|/opt/*|/proc|/proc/*|/sys|/sys/*|/dev|/dev/*|/bin|/bin/*|/sbin|/sbin/*|/boot|/boot/*|/root|/root/*|\
    /system|/system/*|/library|/library/*|\
    /System|/System/*|/Library|/Library/*|/Volumes|/Volumes/*|/volumes|/volumes/*|/tmp|/private/tmp|/var/tmp|/private/var/tmp)
      die "$_csd_lbl ($_csd_dir) cannot be a system directory" ;;
  esac
  if [ "$_csd_kind" = vault ]; then
    case "$_csd_dc" in
      /app|/app/*|/home|/home/litkit|/home/litkit/*) die "$_csd_lbl ($_csd_dir) overlaps the container runtime" ;;
    esac
  fi
  if [ -n "${HOME:-}" ]; then
    _csd_h="$(cd -P -- "$HOME" 2> /dev/null && pwd || printf '%s' "$HOME")"
    _csd_hh="$(norm_case "$_csd_h")"
    case "$_csd_hh/" in "$_csd_dc"/*) die "$_csd_lbl ($_csd_dir) cannot be or contain your home folder ($_csd_h)" ;; esac
    if [ -e "$_csd_dir" ] && [ "$_csd_dir" -ef "$_csd_h" ]; then die "$_csd_lbl ($_csd_dir) cannot be your home folder ($_csd_h)"; fi
    if [ "$_csd_kind" != opencode ] && [ "$IS_DARWIN" = 1 ]; then
      case "$_csd_dc" in
        "$_csd_hh"/library|"$_csd_hh"/library/*)
          if [ "$_csd_kind" = state ] || [ "$_csd_kind" = host_state ]; then
            die "$_csd_lbl ($_csd_dir) cannot be inside ~/Library"
          fi
          case "$_csd_dc" in
            "$_csd_hh"/library/cloudstorage/*/*|"$_csd_hh"/library/"mobile documents"/com~apple~clouddocs/*) ;;
            *) die "$_csd_lbl ($_csd_dir) cannot be inside ~/Library" ;;
          esac ;;
      esac
    fi
    case "$_csd_dc" in
      "$_csd_hh"/.*)
        if [ "$_csd_kind" != state ] && [ "$_csd_kind" != host_state ]; then
          die "$_csd_lbl ($_csd_dir) cannot be a hidden folder inside your home directory"
        fi
        case "$_csd_dc" in
          "$_csd_hh"/.local|"$_csd_hh"/.local/share|"$_csd_hh"/.local/config|"$_csd_hh"/.local/cache|"$_csd_hh"/.local/state|"$_csd_hh"/.cache)
            die "$_csd_lbl must be a dedicated state folder" ;;
          "$_csd_hh"/.local/bin|"$_csd_hh"/.local/bin/*|"$_csd_hh"/.local/share/keyrings|"$_csd_hh"/.local/share/keyrings/*|\
          "$_csd_hh"/.local/share/opencode|"$_csd_hh"/.local/share/opencode/*|"$_csd_hh"/.local/share/gnupg|"$_csd_hh"/.local/share/gnupg/*|\
          "$_csd_hh"/.local/share/containers|"$_csd_hh"/.local/share/containers/*|"$_csd_hh"/.local/share/docker|"$_csd_hh"/.local/share/docker/*|\
          "$_csd_hh"/.local/share/trash|"$_csd_hh"/.local/share/trash/*|"$_csd_hh"/.local/share/Trash|"$_csd_hh"/.local/share/Trash/*|\
          "$_csd_hh"/.local/share/flatpak|"$_csd_hh"/.local/share/flatpak/*|"$_csd_hh"/.cache/pip|"$_csd_hh"/.cache/pip/*|\
          "$_csd_hh"/.cache/npm|"$_csd_hh"/.cache/npm/*)
            die "$_csd_lbl ($_csd_dir) cannot be a sensitive folder inside your home directory" ;;
          "$_csd_hh"/.local/*|"$_csd_hh"/.cache/*) ;;
          *) die "$_csd_lbl ($_csd_dir) cannot be a sensitive dot-folder inside your home directory" ;;
        esac ;;
    esac
    unset _csd_h _csd_hh
  fi
  if [ "$_csd_kind" != opencode ] && [ "$_csd_kind" != host_state ]; then
    for _csd_sidx in 1 2; do
      if [ "$_csd_sidx" = 1 ]; then
        _csd_sraw="${HOME:+$HOME/.local/state/litkit}"
      else
        _csd_sraw="${XDG_STATE_HOME:+$XDG_STATE_HOME/litkit}"
      fi
      [ -n "$_csd_sraw" ] || continue
      _csd_sd="$(resolve_path "$_csd_sraw" 2> /dev/null || home "$_csd_sraw" 2> /dev/null || printf '%s' "$_csd_sraw")"
      _csd_sd="$(norm_case "$_csd_sd")"
      case "$_csd_dc/" in "$_csd_sd"/*) die "$_csd_lbl ($_csd_dir) cannot overlap litkit's host state folder ($_csd_sraw)" ;; esac
      case "$_csd_sd/" in "$_csd_dc"/*) die "$_csd_lbl ($_csd_dir) cannot overlap litkit's host state folder ($_csd_sraw)" ;; esac
    done
    unset _csd_sidx _csd_sraw _csd_sd
  fi
  if [ -n "${ROOT:-}" ]; then
    _csd_rr="$(norm_case "$ROOT")"
    case "$_csd_rr/" in "$_csd_dc"/*) die "$_csd_lbl ($_csd_dir) cannot be or contain litkit's own folder ($ROOT)" ;; esac
    if [ "$_csd_kind" = vault ] || [ "$_csd_kind" = opencode ]; then
      case "$_csd_dc" in
        "$_csd_rr"/*) die "$_csd_lbl ($_csd_dir) cannot be inside litkit's folder $ROOT (git clean would delete it)" ;;
      esac
    elif [ "$_csd_kind" = state ] || [ "$_csd_kind" = host_state ]; then
      case "$_csd_dc/" in "$_csd_rr"/*) die "$_csd_lbl ($_csd_dir) cannot be inside litkit's folder ($ROOT)" ;; esac
    fi
    unset _csd_rr
  fi
  if [ "$_csd_kind" = state ] && [ -n "$_csd_vault" ]; then
    _csd_dv="$(norm_case "$_csd_vault")"
    case "$_csd_dc/" in "$_csd_dv"/*) die "$_csd_lbl ($_csd_dir) cannot be inside the vault ($_csd_vault)" ;; esac
    case "$_csd_dv/" in "$_csd_dc"/*) die "$_csd_lbl ($_csd_dir) cannot contain the vault ($_csd_vault)" ;; esac
    unset _csd_dv
  fi
  unset _csd_kind _csd_lbl _csd_dir _csd_vault _csd_dc
}

# Refuse a non-empty directory that does not look like a litkit workspace.
# Usage: check_workspace_contents <dir> <label> [allow_legacy_git=0|1]
check_workspace_contents() {
  _cwc_dir="$1" _cwc_lbl="$2" _cwc_git="${3:-0}"
  if [ -d "$_cwc_dir" ] && [ -n "$(ls -A "$_cwc_dir" 2> /dev/null)" ]; then
    _cwc_ok=""
    if [ -d "$_cwc_dir/.litkit" ]; then
      _cwc_ok=1
    else
      for _cwc_mf in "$_cwc_dir"/papers/*/manifest.json; do
        [ -f "$_cwc_mf" ] && { _cwc_ok=1; break; }
      done
    fi
    if [ -z "$_cwc_ok" ]; then
      _cwc_only=1
      for _cwc_e in "$_cwc_dir"/* "$_cwc_dir"/.*; do
        [ -e "$_cwc_e" ] || [ -L "$_cwc_e" ] || continue
        _cwc_bn="$(basename -- "$_cwc_e")"
        case "$_cwc_bn" in
          .|..|inbox|sources|exports|.litkit|.DS_Store) ;;
          papers|.git) [ "$_cwc_git" = 1 ] || { _cwc_only=""; break; } ;;
          *) _cwc_only=""; break ;;
        esac
      done
      [ -z "$_cwc_only" ] || _cwc_ok=1
    fi
    [ -n "$_cwc_ok" ] || die "$_cwc_lbl ($_cwc_dir) is non-empty and does not look like a litkit workspace; use an empty or dedicated folder with .litkit/"
    unset _cwc_ok _cwc_mf _cwc_only _cwc_e _cwc_bn
  fi
  unset _cwc_dir _cwc_lbl _cwc_git
}

WORKSPACE_VAR_NAME="LITKIT_WORKSPACE"
WORKSPACE_RAW=""
select_workspace_var() {
  _ws="${LITKIT_WORKSPACE:-}" _vl="${LITKIT_VAULT:-}"
  if [ -n "$_ws" ] && [ -n "$_vl" ]; then
    _ws_r="$(resolve_path "$_ws" 2> /dev/null || printf '%s' "$_ws")"
    _vl_r="$(resolve_path "$_vl" 2> /dev/null || printf '%s' "$_vl")"
    if [ "$(norm_case "$_ws_r")" != "$(norm_case "$_vl_r")" ]; then
      die "LITKIT_WORKSPACE ($_ws) and LITKIT_VAULT ($_vl) point to different folders; unset LITKIT_VAULT or set both to the same workspace"
    fi
    WORKSPACE_VAR_NAME="LITKIT_WORKSPACE"
    WORKSPACE_RAW="$_ws"
  elif [ -n "$_ws" ]; then
    WORKSPACE_VAR_NAME="LITKIT_WORKSPACE"
    WORKSPACE_RAW="$_ws"
  elif [ -n "$_vl" ]; then
    WORKSPACE_VAR_NAME="LITKIT_VAULT"
    WORKSPACE_RAW="$_vl"
  else
    WORKSPACE_VAR_NAME="LITKIT_WORKSPACE"
    WORKSPACE_RAW=""
  fi
  unset _ws _vl _ws_r _vl_r
}

require_abs_or_tilde() {
  _var="$1" _val="$2"
  case "$_val" in
    /*|"~/"*) ;;
    *) die "$_var must be a full path or start with ~/ (got $_val; \$HOME is not expanded)" ;;
  esac
  unset _var _val
}

parse_port() {
  _pp_lbl="$1" _pp_raw="${2:-}" _pp_min="${3:-1}"
  case "$_pp_raw" in ""|*[!0-9]*) die "$_pp_lbl must be a numeric port $_pp_min..65535" ;; esac
  _pp_val="$(printf '%s' "$_pp_raw" | sed 's/^0*//')"
  [ -n "$_pp_val" ] && [ "${#_pp_val}" -le 5 ] && [ "$_pp_val" -ge "$_pp_min" ] && [ "$_pp_val" -le 65535 ] ||
    die "$_pp_lbl must be $_pp_min..65535 (got $_pp_raw)"
  printf '%s\n' "$_pp_val"
  unset _pp_lbl _pp_raw _pp_min _pp_val
}

# The gate and sandbox speak plain HTTP on fixed local ports. Never echo the raw URL (may contain credentials).
local_http_port() {
  _lhp_u="${1:-}" _lhp_def="$2" _lhp_lbl="$3" _lhp_min="${4:-1024}"
  [ -n "$_lhp_u" ] || { printf '%s\n' "$_lhp_def"; unset _lhp_u _lhp_def _lhp_lbl _lhp_min; return 0; }
  case "$_lhp_u" in http://*) ;; *) die "$_lhp_lbl must be a local http:// URL" ;; esac
  _lhp_hp="${_lhp_u#http://}"; _lhp_hp="${_lhp_hp%/}"
  case "$_lhp_hp" in
    localhost | 127.0.0.1 | "[::1]" | host.docker.internal) _lhp_p="$_lhp_def" ;;
    *) case "${_lhp_hp%:*}" in
         localhost | 127.0.0.1 | "[::1]" | host.docker.internal) _lhp_p="${_lhp_hp##*:}" ;;
         *) die "$_lhp_lbl must use a local HTTP host without credentials, path or query" ;;
       esac ;;
  esac
  parse_port "$_lhp_lbl" "$_lhp_p" "$_lhp_min" || return 1
  unset _lhp_u _lhp_def _lhp_lbl _lhp_min _lhp_hp _lhp_p
}

# Parse `sbx port ls` output on stdin for loopback publications of sandbox port 4096.
# Modes: default (status only), --single-port (print unique host port), --targets (print `IP PORT` lines).
# Exit 0: loopback 4096 found; Exit 1: none;
# Exit 2: non-loopback or unrecognized bind; Exit 3 (--single-port): multiple distinct host ports.
parse_sbx_port_4096() {
  case "${1:-}" in
    --single-port) set -- 1 ;;
    --targets) set -- 2 ;;
    *) set -- 0 ;;
  esac
  LC_ALL=C awk -v mode="$1" '
    BEGIN { lo["127.0.0.1"] = lo["localhost"] = lo["::1"] = lo["[::1]"] = 1 }
    {
      sub(/\r$/, "")
      line = $0
      if (line ~ /^[[:space:]]*$/) next
      if (tolower(line) ~ /^[[:space:]]*(host|local|port|address|ip|proto)/ && line !~ /[0-9]/) next
      gsub(/,/, " ", line)
      rem = line; matched_any = 0
      while (match(rem, /(^|[[:space:]])(\[[^]]+\]|[^[:space:]:]+):[0-9]+(\/[A-Za-z0-9]+)?[[:space:]]*(->|:)[[:space:]]*[0-9]+(\/[A-Za-z0-9]+)?([[:space:]]|$)/)) {
        s = substr(rem, RSTART, RLENGTH)
        rem = substr(rem, 1, RSTART - 1) " " substr(rem, RSTART + RLENGTH)
        matched_any = 1
        sub(/^[[:space:]]+/, "", s); sub(/[[:space:]]+$/, "", s)
        ip = s; sub(/:[0-9]+(\/[A-Za-z0-9]+)?[[:space:]]*(->|:).*$/, "", ip)
        hp = s; sub(/^(\[[^]]+\]|[^[:space:]:]+):/, "", hp); sub(/[^0-9].*$/, "", hp)
        gp = s; sub(/^.*(->|:)[[:space:]]*/, "", gp); sub(/\/.*$/, "", gp)
        if (!(ip in lo)) bad = 1
        else if (gp == "4096") {
          ports[hp] = 1; good = 1
          if (mode == 2 && hp ~ /^[0-9]+$/) {
            if (ip == "127.0.0.1") print "127.0.0.1 " hp
            else if (ip == "::1" || ip == "[::1]") print "::1 " hp
            else if (ip == "localhost") { print "127.0.0.1 " hp; print "::1 " hp }
          }
        }
      }
      if (matched_any) {
        if (match(rem, /(^|[[:space:]])[0-9]+(\/[A-Za-z0-9]+)?[[:space:]]*(->|:)[[:space:]]*[0-9]+(\/[A-Za-z0-9]+)?([[:space:]]|$)/) ||
            rem ~ /(^|[^0-9])4096([^0-9]|$)/ || rem ~ /0\.0\.0\.0|\[::\]|\*:|->/) {
          bad = 1
        }
        next
      }
      if (match(line, /(^|[[:space:]])[0-9]+(\/[A-Za-z0-9]+)?[[:space:]]*(->|:)[[:space:]]*[0-9]+(\/[A-Za-z0-9]+)?([[:space:]]|$)/)) {
        bad = 1; next
      }
      if ($2 ~ /^[0-9]+(\/[A-Za-z0-9]+)?$/ && $3 ~ /^[0-9]+(\/[A-Za-z0-9]+)?$/) {
        hp = $2; sub(/\/.*$/, "", hp)
        gp = $3; sub(/\/.*$/, "", gp)
        if (!($1 in lo)) { bad = 1; next }
        if (gp == "4096") {
          ports[hp] = 1; good = 1
          if (mode == 2 && hp ~ /^[0-9]+$/) {
            if ($1 == "127.0.0.1") print "127.0.0.1 " hp
            else if ($1 == "::1" || $1 == "[::1]") print "::1 " hp
            else if ($1 == "localhost") { print "127.0.0.1 " hp; print "::1 " hp }
          }
        }
        next
      }
      if (line ~ /(^|[^0-9])4096([^0-9]|$)/ || line ~ /0\.0\.0\.0|\[::\]|\*:|->/) {
        bad = 1
      }
    }
    END {
      if (mode == 2) exit (good ? 0 : 1)
      if (bad) exit 2
      if (!good) exit 1
      if (mode == 1) {
        n = 0
        for (p in ports) { n++; out = p }
        if (n != 1) exit 3
        print out
      }
      exit 0
    }
  '
}

