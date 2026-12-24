# Sourced by every bin/ launcher after it sets BIN (their own folder, symlinks resolved); sets ROOT (the project)
# and ENVFILE, and loads optional settings from $LITKIT_ENV or <project>/.env (on the host: the vault for
# bin/litkit-docker and bin/litkit-sbx; in the sandbox: ~/.config/litkit/env with runtime credentials and MCP URL):
# KEY=VALUE lines, `export ` allowed, comments on their own lines or after " #", values taken literally (one pair of
# surrounding quotes removed), Windows line ends tolerated. Variables already set win. POSIX sh.
ROOT="$(cd -P "${BIN:-$(dirname "$0")}/.." && pwd)"
ENVFILE="${LITKIT_ENV:-$ROOT/.env}"
if [ -f "$ENVFILE" ]; then
  _cr="$(printf '\r')"
  while IFS= read -r _line || [ -n "$_line" ]; do
    _line="${_line%"$_cr"}"
    _line="${_line#"${_line%%[! 	]*}"}"
    case "$_line" in ''|\#*) continue ;; *=*) ;; *) continue ;; esac
    _key="${_line%%=*}"; _val="${_line#*=}"
    case "$_key" in export[[:blank:]]*) _key="${_key#export}"; _key="${_key#"${_key%%[! 	]*}"}" ;; esac
    _key="${_key%"${_key##*[! 	]}"}"
    case "$_key" in ''|[0-9]*|*[!A-Za-z0-9_]*) continue ;; esac
    _val="${_val#"${_val%%[! 	]*}"}"
    case "$_val" in
      \"*)
        _q="${_val#\"}"
        case "$_q" in
          *\"*)
            _after="${_q#*\"}"
            _after="${_after#"${_after%%[! 	]*}"}"
            case "$_after" in ''|\#*) _val="${_q%%\"*}" ;; esac ;;
        esac
        unset _q _after ;;
      \'*)
        _q="${_val#\'}"
        case "$_q" in
          *\'*)
            _after="${_q#*\'}"
            _after="${_after#"${_after%%[! 	]*}"}"
            case "$_after" in ''|\#*) _val="${_q%%\'*}" ;; esac ;;
        esac
        unset _q _after ;;
      *)
        _val="${_val%% \#*}"
        _val="${_val%"${_val##*[! 	]}"}" ;;
    esac
    eval "[ -n \"\${$_key+x}\" ]" || export "$_key=$_val"
  done < "$ENVFILE"
  unset _cr _line _key _val
fi
