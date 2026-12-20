#!/bin/sh
# Observe one built tree for replay or compare two. See docs/hardening.md.
set -eu
unset CDPATH

fail() {
    printf '%s\n' "$1" >&2
    exit 2
}

if [ "${1:-}" = observe ]; then
    PROBE=$2
    CANDIDATE=$3
else
    [ -n "${PROBE:-}" ] && [ -n "${BASE:-}" ] ||
        fail 'Usage: make compare BASE=../before PROBE=./probe [CANDIDATE=.]'
fi
case $PROBE in
    /*) probe=$PROBE ;;
    *)  probe=$PWD/$PROBE ;;
esac
[ -f "$probe" ] && [ -x "$probe" ] || fail "Expected an executable probe at $probe"

directory() {
    case $1 in
        /*) cd -P "$1" ;;
        *)  cd -P "./$1" ;;
    esac && pwd -P
}
candidate=$(directory "${CANDIDATE:-.}") || fail "Cannot open candidate: $CANDIDATE"

tmp=$(directory "${TMPDIR:-/tmp}") || fail 'Cannot open the temporary directory.'
scratch=$(mktemp -d "$tmp/compare.XXXXXXXX")
trap 'rm -rf "$scratch"' 0
trap 'exit 2' HUP INT TERM

observe() {
    label=${3:-$1}
    mkdir "$scratch/$1-run"
    (
        cd "$scratch/$1-run" || exit 2
        HOME=$PWD TMPDIR=$PWD "$probe" "$2"
    ) > "$scratch/$1" || fail "$label probe failed. Inspect its diagnostic above."
    grep -q '[^[:space:]]' "$scratch/$1" || fail "$label probe produced no observations."
}

if [ "${1:-}" = observe ]; then
    observe result "$candidate" "${4:-current}"
    cat "$scratch/result"
    exit 0
fi
base=$(directory "$BASE") || fail "Cannot open baseline: $BASE"
[ "$base" != "$candidate" ] || fail 'Use two distinct build directories.'
observe baseline "$base"
observe candidate "$candidate"
(cd "$scratch" && diff -u baseline candidate)
printf '%s\n' 'Observed behavior matched on the supplied cases.'
