#!/usr/bin/env bash
# Postgres backup for the production stack (docker-compose.prod.yml).
#
# Writes one custom-format pg_dump (-Fc, compressed) per run into BACKUP_DIR as
# project-pilot-<YYYYMMDD_HHMMSS>.dump. The dump goes through
# `docker compose exec -T db pg_dump`, so no Postgres client is needed on the host and
# the database stays on its private network. BACKUP_DIR defaults to a directory
# OUTSIDE the checkout: agent-relay refuses to deploy a tree with untracked files, the
# Docker build context is the repository root, and the dump holds user, session and
# credential rows. A BACKUP_DIR inside the checkout is refused.
#
# Safe against partial files: the dump is written to a hidden temp file in BACKUP_DIR
# and validated by reading it completely with `pg_restore` inside the db container (a
# truncated or corrupt custom-format archive makes pg_restore fail; `pg_restore --list`
# alone reads only the table of contents and would accept a file cut off after it).
# Only a validated file is renamed to its final name, so a failed run never leaves a
# truncated or empty project-pilot-*.dump behind.
#
# Usage:   scripts/backup.sh                        (run a backup)
#          scripts/backup.sh --check-fresh [hours]  (freshness check only, see below)
#          Any other argument is a usage error (exit 2).
# Cron:    17 3 * * * cd /path/to/project-pilot && scripts/backup.sh >> "$HOME/project-pilot-backup.log" 2>&1
#          17 4 * * * cd /path/to/project-pilot && scripts/backup.sh --check-fresh 2 >> "$HOME/project-pilot-backup.log"
#          (no 2>&1 on the check: its failure message goes to stderr, which cron mails
#          when MAILTO or a local mail setup is configured; a log nobody reads is no alert)
#          (the log lives under $HOME: /var/log is not writable for the docker-group
#          user that runs the job, and a redirect that cannot open its file means the
#          script never runs at all)
#
# Environment (all optional; an empty value counts as unset and the default applies):
#   BACKUP_COMPOSE_FILE  compose file of the stack (default: <repo>/docker-compose.prod.yml).
#                        The dev stack file docker-compose.yml of this checkout is refused.
#   BACKUP_DB_SERVICE    compose service that runs Postgres (default: db)
#   BACKUP_DIR           target directory (default: $HOME/project-pilot-backups); created
#                        with mode 700 when missing. Refused (exit 2) inside the checkout.
#   PG_USER / PG_DB      database user and name (default: project_pilot / project_pilot)
#   KEEP_FILES           keep at most this many dumps (default: 14)
#   KEEP_DAYS            delete dumps older than this many days (default: 14)
#   BACKUP_SKIP_ROTATION set to a non-empty value to skip the rotation (scripts/restore.sh
#                        does this for its pre-restore dump, so that dump can never age
#                        out the file that is being restored)
#   BACKUP_OFFHOST_HOOK  executable that copies the finished dump off this host; called
#                        with the dump path as its only argument. The dump holds user,
#                        session and encrypted credential rows: encrypt it in the hook
#                        before it leaves the host.
#
# Freshness: after a fully successful run (published dump; if a hook is set, it must
# have succeeded too - an exit 3 run does NOT refresh the stamp) the file
# $BACKUP_DIR/.last-success is replaced atomically (a temp file in BACKUP_DIR, then
# mv) with one line: the UTC time and the dump's file name. Mode 600, like the dumps.
# It is never written on a failing run. scripts/backup.sh --check-fresh [hours] reads
# that stamp and takes no backup: no docker and no compose file are needed, and the
# BACKUP_DIR default and the inside-the-checkout refusal apply, so the check reads
# exactly the directory the backup writes. Exit 0 with one ok: line when the stamp
# is a regular file (not a symlink, not a directory or a special file), is non-empty
# and its modification time lies between 5 minutes ahead of and hours ago (default
# 26: a nightly run plus slack, for ad-hoc and monitoring use; a 26-hour threshold
# checked one hour after the backup cannot flag the first missed night); exit 1 when
# the stamp is missing, empty, a symlink, some other non-regular object, older than
# hours, or dated more than 5 minutes into the future (a future mtime is younger
# than any threshold, so the stamp is compared against a reference file touched to
# now plus 5 minutes in UTC; the file is created in BACKUP_DIR, or in the system
# temp directory when BACKUP_DIR is not writable, and removed on exit, so the check
# needs one writable temp location; the refusal says clock skew or a manual touch),
# or BACKUP_DIR cannot be resolved. hours must be a positive integer without a
# leading zero and at most 6 digits; anything else, or extra arguments, is a usage
# error (exit 2). Known limit: a stamp that is a hard link to another file is not
# refused (a successful run always writes a fresh file, so a hard link can only be
# made by hand).
#
# Exit codes (backup run; for --check-fresh see Freshness):
#   0  dump written and validated (hook, if set, succeeded; rotation done; stamp written)
#   1  pg_dump failed or the dump failed validation (nothing published, no stamp), or
#      the dump is published but the last-success stamp could not be written (the
#      message says so; --check-fresh will then report the stamp as stale)
#   2  refused before dumping: bad configuration, BACKUP_DIR inside the checkout, compose
#      file missing or the dev stack file, the db service is not running, or a usage
#      error (unknown argument, bad --check-fresh hours)
#   3  dump is published and valid, but the off-host hook failed (rotation is skipped so
#      a broken off-host copy never pushes older dumps out; the stamp is not refreshed)
set -euo pipefail
umask 077

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${BACKUP_COMPOSE_FILE:-$REPO_ROOT/docker-compose.prod.yml}"
DB_SERVICE="${BACKUP_DB_SERVICE:-db}"
PG_USER="${PG_USER:-project_pilot}"
PG_DB="${PG_DB:-project_pilot}"
KEEP_FILES="${KEEP_FILES:-14}"
KEEP_DAYS="${KEEP_DAYS:-14}"
OFFHOST_HOOK="${BACKUP_OFFHOST_HOOK:-}"
SKIP_ROTATION="${BACKUP_SKIP_ROTATION:-}"

refuse() { echo "backup: $*" >&2; exit 2; }

# No argument runs a backup; --check-fresh [hours] only reads the freshness stamp.
# Any other argument is a usage error instead of silently running a backup.
MODE=backup
CHECK_HOURS=26
if [ "$#" -gt 0 ] && [ "$1" = "--check-fresh" ]; then
  MODE=check
  shift
  if [ "$#" -gt 0 ]; then
    CHECK_HOURS="$1"
    shift
  fi
fi
if [ "$#" -gt 0 ]; then
  refuse "usage: scripts/backup.sh [--check-fresh [hours]]; unexpected argument: '$1'"
fi
if [ "$MODE" = check ]; then
  case "$CHECK_HOURS" in
    ''|*[!0-9]*) refuse "--check-fresh: hours must be a positive integer without a leading zero and at most 6 digits, got '$CHECK_HOURS'" ;;
    0|0[0-9]*) refuse "--check-fresh: hours must be at least 1, got '$CHECK_HOURS'" ;;
    [1-9][0-9][0-9][0-9][0-9][0-9][0-9]*) refuse "--check-fresh: hours must be at most 6 digits, got '$CHECK_HOURS'" ;;
  esac
fi

phys_repo="$(cd "$REPO_ROOT" && pwd -P)"

# The default needs HOME; an explicit BACKUP_DIR does not. A --check-fresh run that
# cannot resolve BACKUP_DIR has no stamp to read: that is the check failing (exit 1),
# not a refusal.
if [ -z "${BACKUP_DIR:-}" ]; then
  if [ "$MODE" = check ] && [ -z "${HOME:-}" ]; then
    echo "backup: --check-fresh: cannot resolve BACKUP_DIR: HOME is not set and BACKUP_DIR is not given" >&2
    exit 1
  fi
  [ -n "${HOME:-}" ] || refuse "HOME is not set and BACKUP_DIR is not given"
  BACKUP_DIR="$HOME/project-pilot-backups"
fi

# A dump inside the checkout would block the next relay deploy (untracked file) and enter
# every docker build context. Resolve through the nearest existing ancestor so symlinks
# and a not yet created directory are judged by where they really are. The check reads
# the stamp the backup writes, so the same refusal applies to it.
case "$BACKUP_DIR" in /*) abs_dir="$BACKUP_DIR" ;; *) abs_dir="$PWD/$BACKUP_DIR" ;; esac
anc="$abs_dir"
while [ ! -d "$anc" ]; do anc="$(dirname "$anc")"; done
missing="${abs_dir#"$anc"}"
case "$missing/" in
  */../*) refuse "BACKUP_DIR $BACKUP_DIR has a '..' in a part that does not exist yet; give a plain path" ;;
esac
phys_dir="$(cd "$anc" && pwd -P)$missing"
case "$phys_dir/" in
  "$phys_repo/"*) refuse "BACKUP_DIR $BACKUP_DIR is inside the checkout; use a directory outside it (default: \$HOME/project-pilot-backups)" ;;
esac

# The check reads the stamp a successful run wrote, from exactly the BACKUP_DIR above:
# no docker, no compose file, no dump, no rotation. A stamp can only prove a recent
# success if a real run could have written it: a regular file the run replaced itself
# (atomically, a temp file in BACKUP_DIR then mv), never a symlink to some other file
# and no other object, with a modification time the clock could have produced.
if [ "$MODE" = check ]; then
  stamp="$BACKUP_DIR/.last-success"
  if [ -L "$stamp" ]; then
    echo "backup: --check-fresh: the stamp $stamp is a symlink; a successful run replaces the stamp itself, so a symlink cannot prove a recent backup" >&2
    exit 1
  fi
  if [ ! -e "$stamp" ]; then
    echo "backup: --check-fresh: no last-success stamp at $stamp (no successful backup has written one, or BACKUP_DIR points elsewhere)" >&2
    exit 1
  fi
  if [ ! -f "$stamp" ]; then
    echo "backup: --check-fresh: the stamp $stamp is not a regular file (a directory or a special file cannot be a backup stamp)" >&2
    exit 1
  fi
  if [ ! -s "$stamp" ]; then
    echo "backup: --check-fresh: the stamp $stamp exists but is empty" >&2
    exit 1
  fi
  # -mmin "-N" is true when the file's age is under N minutes (portable BSD and GNU).
  if find "$stamp" -mmin "-$((CHECK_HOURS * 60))" | grep -q .; then
    # A stamp dated ahead of the clock is younger than every threshold, so a future
    # mtime must not pass. The margin absorbs the seconds between reading the clock
    # and touching the reference file. find -newer with a reference file is POSIX;
    # the touch -t stamp comes from BSD or GNU date, so neither stat nor date -r is
    # needed and the check behaves the same on both. date and touch run under
    # TZ=UTC0: a zone offset would move the reference away from now plus the skew,
    # and in the repeated hour of a fall-back transition a local wall time is not
    # even a single instant. The reference file goes into BACKUP_DIR; when that
    # directory is not writable the fallback is the temp directory mktemp chooses.
    skew_minutes=5
    if ! future_ref="$(mktemp "$BACKUP_DIR/.check-fresh-ref.XXXXXX" 2>/dev/null || mktemp 2>/dev/null)"; then
      echo "backup: --check-fresh: cannot create the reference file for the clock check; refusing to pass the stamp" >&2
      exit 1
    fi
    trap 'rm -f "$future_ref"' EXIT
    if TZ=UTC0 date -v+1M +%Y%m%d%H%M.%S >/dev/null 2>&1; then
      skew_touch="$(TZ=UTC0 date -v+"$skew_minutes"M +%Y%m%d%H%M.%S)"
    else
      skew_touch="$(TZ=UTC0 date -d "+$skew_minutes minutes" +%Y%m%d%H%M.%S)"
    fi
    if ! TZ=UTC0 touch -t "$skew_touch" "$future_ref" 2>/dev/null; then
      echo "backup: --check-fresh: cannot date the reference file for the clock check; refusing to pass the stamp" >&2
      exit 1
    fi
    if find "$stamp" -newer "$future_ref" | grep -q .; then
      echo "backup: --check-fresh: the stamp $stamp is dated in the future (clock skew or a manual touch); check the host clock" >&2
      exit 1
    fi
    echo "ok: $(cat "$stamp")"
    exit 0
  fi
  echo "backup: --check-fresh: the last success is older than $CHECK_HOURS hour(s): $(cat "$stamp")" >&2
  exit 1
fi

case "$KEEP_FILES" in ''|*[!0-9]*) refuse "KEEP_FILES must be a positive integer, got '$KEEP_FILES'" ;; esac
case "$KEEP_DAYS" in ''|*[!0-9]*) refuse "KEEP_DAYS must be a positive integer, got '$KEEP_DAYS'" ;; esac
[ "$KEEP_FILES" -ge 1 ] || refuse "KEEP_FILES must be at least 1"
[ "$KEEP_DAYS" -ge 1 ] || refuse "KEEP_DAYS must be at least 1"
[ -f "$COMPOSE_FILE" ] || refuse "compose file not found: $COMPOSE_FILE"
if [ -n "$OFFHOST_HOOK" ] && { [ ! -f "$OFFHOST_HOOK" ] || [ ! -x "$OFFHOST_HOOK" ]; }; then
  refuse "BACKUP_OFFHOST_HOOK is not an executable file: $OFFHOST_HOOK"
fi

# The dev stack (docker-compose.yml) has its own throwaway database; backing it up
# (or, in restore.sh, replacing it) from a production script is always a mistake.
# The -ef test also catches a file symlink or hardlink to it; a copy is not caught.
phys_compose="$(cd "$(dirname "$COMPOSE_FILE")" && pwd -P)/$(basename "$COMPOSE_FILE")"
if [ "$phys_compose" = "$phys_repo/docker-compose.yml" ] || [ "$COMPOSE_FILE" -ef "$REPO_ROOT/docker-compose.yml" ]; then
  refuse "$COMPOSE_FILE is the development stack; this script only handles docker-compose.prod.yml"
fi

DC=(docker compose -f "$COMPOSE_FILE")

# The db service must be running: a stack that is down, or another stack than the one in
# COMPOSE_FILE, has no such container, and a cron job must not report success for it.
running="$("${DC[@]}" ps --status running --services)" \
  || refuse "docker compose could not list the services of $COMPOSE_FILE"
grep -qx "$DB_SERVICE" <<< "$running" \
  || refuse "service '$DB_SERVICE' is not running in $COMPOSE_FILE; start the production stack first"

ts="$(date +%Y%m%d_%H%M%S)"
mkdir -p "$BACKUP_DIR"
# Reap temp files left behind by a SIGKILL'd run or a reboot mid-dump.
find "$BACKUP_DIR" -maxdepth 1 -name '.project-pilot-*.dump.tmp' -mtime +1 -delete
tmp="$BACKUP_DIR/.project-pilot-$ts.$$.dump.tmp"
out="$BACKUP_DIR/project-pilot-$ts.dump"
# Two runs in the same second (a cron job and a pre-restore dump) must not overwrite
# each other.
if [ -e "$out" ]; then out="$BACKUP_DIR/project-pilot-$ts-$$.dump"; fi

cleanup() { rm -f "$tmp" "${stamp_tmp:-}"; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

# Straight redirect into the temp file, no pipe: the exit status of pg_dump is the one
# tested here, and nothing is published before the validation below.
"${DC[@]}" exec -T "$DB_SERVICE" pg_dump -Fc -U "$PG_USER" "$PG_DB" > "$tmp" \
  || { echo "backup: pg_dump failed, nothing published" >&2; exit 1; }

# Validate before publishing: non-trivial size, then a complete read of the archive.
size="$(wc -c < "$tmp" | tr -d ' ')"
if [ "$size" -lt 1024 ]; then
  echo "backup: dump too small ($size bytes), refusing to keep it" >&2
  exit 1
fi
if ! "${DC[@]}" exec -T "$DB_SERVICE" pg_restore -f /dev/null < "$tmp"; then
  echo "backup: pg_restore could not read the whole dump (truncated or corrupt), refusing to keep it" >&2
  exit 1
fi

mv "$tmp" "$out"
echo "backup: wrote $out ($size bytes)"

if [ -n "$OFFHOST_HOOK" ]; then
  if "$OFFHOST_HOOK" "$out"; then
    echo "backup: off-host hook done"
  else
    echo "backup: off-host hook failed; the local dump is kept, rotation skipped" >&2
    exit 3
  fi
fi

# Freshness stamp: one line (UTC time, dump file name), mode 600 through the umask,
# replaced atomically (a temp file in BACKUP_DIR, then mv). Only a fully successful
# run reaches this: a failed dump exited before it, and exit 3 (hook failure) returns
# above it, so a failed night never refreshes the stamp --check-fresh reads.
stamp="$BACKUP_DIR/.last-success"
stamp_tmp="$stamp.$$.tmp"
# A directory in place of the stamp would swallow the temp file (mv moves it inside
# and returns 0), so it counts as a failed stamp write too.
if [ -d "$stamp" ] || ! { printf '%s %s\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$(basename "$out")" > "$stamp_tmp" \
  && mv -f "$stamp_tmp" "$stamp"; }; then
  echo "backup: dump $out is published, but the last-success stamp $stamp could not be written; --check-fresh will report it as stale" >&2
  exit 1
fi
echo "backup: last-success stamp updated ($stamp)"

if [ -n "$SKIP_ROTATION" ]; then
  echo "backup: rotation skipped (BACKUP_SKIP_ROTATION)"
  exit 0
fi

# Rotation: keep at most KEEP_FILES dumps and nothing older than KEEP_DAYS days.
# Names are machine-generated (project-pilot-<timestamp>.dump), so ls -t is safe here.
n=0
# shellcheck disable=SC2012
while IFS= read -r f; do
  n=$((n + 1))
  if [ "$n" -gt "$KEEP_FILES" ]; then rm -f "$f"; fi
done < <(ls -t "$BACKUP_DIR"/project-pilot-*.dump 2>/dev/null || true)
# The dump just written is never aged out, even with a skewed clock.
find "$BACKUP_DIR" -maxdepth 1 -name 'project-pilot-*.dump' ! -path "$out" -mtime +"$KEEP_DAYS" -delete
kept="$(find "$BACKUP_DIR" -maxdepth 1 -name 'project-pilot-*.dump' | wc -l | tr -d ' ')"
echo "backup: rotation done ($kept dumps kept)"
