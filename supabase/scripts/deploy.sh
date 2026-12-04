#!/usr/bin/env bash
# Deploy edge functions + migrations to a target Supabase environment.
#
# Usage:
#   ./supabase/scripts/deploy.sh test
#   ./supabase/scripts/deploy.sh production
#
# Optional flags (set before the env name):
#   SKIP_LINK=1        skip `supabase link`
#   SKIP_MIGRATIONS=1  skip `supabase db push`
#   SKIP_FUNCTIONS=1   skip `supabase functions deploy`
#   DRY_RUN=1          print what would happen without executing

set -euo pipefail

ENV_NAME="${1:-}"
if [[ -z "$ENV_NAME" || ( "$ENV_NAME" != "test" && "$ENV_NAME" != "production" ) ]]; then
  echo "Usage: $0 <test|production> [-IUnderstandThisDeploysToProduction]" >&2
  exit 1
fi

# Fail closed on production. The unsuffixed edge function names serve live
# customers, so a bad deploy is a payments outage. Agents and CI must use
# "test" only; a human doing a deliberate release passes the acknowledgement
# flag.
if [[ "$ENV_NAME" == "production" ]]; then
  if ! echo "$@" | grep -q -- "-IUnderstandThisDeploysToProduction"; then
    cat >&2 <<'EOF'
REFUSING TO DEPLOY TO PRODUCTION.

  "production" deploys the UNSUFFIXED edge function names, which are the ones
  real customers call, and can also apply database migrations.

Use the test variants instead:
  ./supabase/scripts/deploy.sh test

If you genuinely mean to release to production, re-run with:
  ./supabase/scripts/deploy.sh production -IUnderstandThisDeploysToProduction
EOF
    exit 1
  fi
fi

ENV_UPPER=$(echo "$ENV_NAME" | tr '[:lower:]' '[:upper:]')
SHORT_SUFFIX=$([ "$ENV_UPPER" = "PRODUCTION" ] && echo "PROD" || echo "$ENV_UPPER")
SCRIPT_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" && pwd )"
REPO_ROOT="$( cd "$SCRIPT_DIR/../.." && pwd )"
ENV_FILE="$REPO_ROOT/supabase/.env.$ENV_NAME"

if [[ ! -f "$ENV_FILE" ]]; then
  echo "Missing $ENV_FILE. Copy $ENV_FILE.template and fill in your values first." >&2
  exit 1
fi

# THE ENV FILE IS SOURCED, NOT PARSED.
#
# `source` is used so that the values become shell variables, and the
# `set -a` above exports them for the `supabase` child processes.
#
# The env file is edited on Windows and therefore has CRLF line endings, and
# a CRLF in a sourced file leaves a trailing `\r` on the last variable of each
# line. That `\r` is then part of the VALUE - so a project id ends up as
# "sffgznknlmqxtikkyhwu\r" and every API call fails with an error that names
# the wrong thing entirely.
#
# `tr -d '\r'` strips them. This is done to a temp copy rather than in place
# so the real env file on disk is never modified.
#
# The same applies to THIS SCRIPT: the `.ps1` sibling was written on Windows
# and the `.sh` alongside it inherited CRLF endings, so bash reported
# "invalid option name" and "$'\r': command not found" before running a
# single line of it.
set -a
# shellcheck disable=SC1090
source <(tr -d '\r' < "$ENV_FILE")
set +a

PROJECT_ID=""
for name in "SUPABASE_PROJECT_ID_$ENV_UPPER" "SUPABASE_PROJECT_ID_$SHORT_SUFFIX"; do
  candidate="${!name:-}"
  if [[ -n "$candidate" ]]; then
    PROJECT_ID="$candidate"
    break
  fi
done
DB_URL=""
for name in "SUPABASE_DB_URL_$ENV_UPPER" "SUPABASE_DB_URL_$SHORT_SUFFIX"; do
  candidate="${!name:-}"
  if [[ -n "$candidate" ]]; then
    DB_URL="$candidate"
    break
  fi
done

if [[ -z "$PROJECT_ID" ]]; then
  echo "Missing SUPABASE_PROJECT_ID_$ENV_UPPER (or SUPABASE_PROJECT_ID_$SHORT_SUFFIX) in $ENV_FILE" >&2
  exit 1
fi

run_step() {
  local title="$1"; shift
  echo ""
  echo "==> $title"
  if [[ "${DRY_RUN:-0}" == "1" ]]; then
    echo "    [dry-run] $*"
    return 0
  fi
  "$@"
}

cd "$REPO_ROOT"

if [[ "${SKIP_LINK:-0}" != "1" ]]; then
  run_step "Linking to $ENV_NAME project ($PROJECT_ID)" \
    supabase link --project-ref "$PROJECT_ID"
fi

if [[ "${SKIP_MIGRATIONS:-0}" != "1" ]]; then
  if [[ -n "$DB_URL" ]]; then
    run_step "Applying migrations to $ENV_NAME database" \
      supabase db push --db-url "$DB_URL" --include-all
  else
    echo ""
    echo "Skipping db push: SUPABASE_DB_URL_$ENV_UPPER (or _${SHORT_SUFFIX}) not set in $ENV_FILE"
  fi
fi

SUFFIX=""
if [[ "$ENV_UPPER" == "TEST" ]]; then
  SUFFIX="-test"
fi

if [[ "${SKIP_FUNCTIONS:-0}" != "1" ]]; then
  # Discovered from the filesystem, matching deploy.ps1. The previous
  # hardcoded list had drifted: it named "get-order-status" (not a real
  # folder - it is "check-order-status") and omitted admin-users,
  # bulk-update-orders and dispatch-order, so those never deployed from
  # bash.
  FUNCTIONS_DIR="$REPO_ROOT/supabase/functions"
  FUNCTIONS=()
  while IFS= read -r dir; do
    name="$(basename "$dir")"
    # Skip helper directories such as _shared.
    [[ "$name" == _* ]] && continue
    if [[ -f "$dir/index.ts" || -f "$dir/index.js" ]]; then
      FUNCTIONS+=("$name")
    fi
  done < <(find "$FUNCTIONS_DIR" -mindepth 1 -maxdepth 1 -type d | sort)

  # Optional narrowing to specific functions, named WITHOUT the -test suffix
  # (the suffix is appended below). Mirrors deploy.ps1's -OnlyFunctions.
  # ONLY_FUNCTIONS is a space-separated list of function names.
  if [[ -n "${ONLY_FUNCTIONS:-}" ]]; then
    read -r -a _requested <<< "$ONLY_FUNCTIONS"
    _filtered=()
    for fn in "${FUNCTIONS[@]}"; do
      for want in "${_requested[@]}"; do
        if [[ "$fn" == "$want" ]]; then
          _filtered+=("$fn")
          break
        fi
      done
    done
    for want in "${_requested[@]}"; do
      _known=0
      for fn in "${FUNCTIONS[@]}"; do
        [[ "$fn" == "$want" ]] && _known=1 && break
      done
      if [[ "$_known" -eq 0 ]]; then
        echo "Unknown function: $want" >&2
        echo "Available: ${FUNCTIONS[*]}" >&2
        exit 1
      fi
    done
    FUNCTIONS=("${_filtered[@]}")
  fi

  if [[ ${#FUNCTIONS[@]} -eq 0 ]]; then
    echo "No edge functions found in $FUNCTIONS_DIR" >&2
    exit 1
  fi

  echo ""
  echo "Deploying ${#FUNCTIONS[@]} edge function(s) with suffix '${SUFFIX}':"
  for fn in "${FUNCTIONS[@]}"; do
    echo "  - ${fn}${SUFFIX}"
  done

  # `supabase functions deploy <name>` uploads supabase/functions/<name>/, so
  # the deployed name IS the folder name. `deploy health-test` looks for a
  # health-test folder that does not exist and fails with:
  #   Entrypoint path does not exist - .../supabase/functions/health-test/index.ts
  # For production (empty suffix) the folder already matches. For test we
  # stage each function into <root>/supabase/functions/<name>-test and deploy
  # with --workdir, then clean up. --workdir is the directory that CONTAINS
  # the supabase/ folder. --use-api bundles server-side because Docker is
  # often not available.
  STAGING_ROOT=""
  if [[ -n "$SUFFIX" ]]; then
    STAGING_ROOT="$(mktemp -d)"
    mkdir -p "$STAGING_ROOT/supabase/functions"
    echo "Staging suffixed functions under $STAGING_ROOT"
  fi

  cleanup() {
    if [[ -n "$STAGING_ROOT" && -d "$STAGING_ROOT" ]]; then
      rm -rf "$STAGING_ROOT"
    fi
  }
  trap cleanup EXIT

  for fn in "${FUNCTIONS[@]}"; do
    deploy_name="${fn}${SUFFIX}"
    auth_flags=()
    # These handlers verify their own credentials.
    if [[ "$fn" == "partner-api" || "$fn" == "edge-monitor" ]]; then
      auth_flags+=(--no-verify-jwt)
    fi
    if [[ -n "$STAGING_ROOT" ]]; then
      cp -R "$FUNCTIONS_DIR/$fn" "$STAGING_ROOT/supabase/functions/$deploy_name"
      for shared in import_map.json deno.json; do
        [[ -f "$FUNCTIONS_DIR/$shared" ]] && \
          cp "$FUNCTIONS_DIR/$shared" "$STAGING_ROOT/supabase/functions/$shared"
      done
      run_step "Deploying edge function: $deploy_name" \
        supabase functions deploy "$deploy_name" --project-ref "$PROJECT_ID" \
        --workdir "$STAGING_ROOT" --use-api "${auth_flags[@]}"
    else
      run_step "Deploying edge function: $deploy_name" \
        supabase functions deploy "$deploy_name" --project-ref "$PROJECT_ID" --use-api "${auth_flags[@]}"
    fi
  done
fi

echo ""
echo "Deployment to $ENV_NAME complete."
echo "Run the health check: $SCRIPT_DIR/test-functions.sh $ENV_NAME"
