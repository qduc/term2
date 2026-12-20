#!/bin/sh
# Check reviewed examples locally. PRs also verify changes against the accepted build.
set -eu
unset CDPATH
base=${REPLAY_BASE:-}
shared=no
unset REPLAY_BASE

fail() { printf '%s\n' "$1" >&2; exit 2; }

# New probes have no history. Retire cases separately from the code they protect.
if [ -n "$base" ]; then
    base=$(git rev-parse --verify --end-of-options "$base^{commit}") || fail 'Replay base unavailable.'
    if git diff --quiet --no-renames --diff-filter=MDT "$base" -- checks/ ||
       git diff --quiet "$base" -- . ':(exclude)checks/'; then
        base=
    else
        [ "$?" = 1 ] || fail 'Cannot inspect changes.'
        git diff --quiet --no-renames --diff-filter=D "$base" -- ':(glob)checks/*.expected' ||
            fail 'Retire checks separately from the changes they protect.'
        # A helper can change several probes without editing their entry points.
        git diff --quiet "$base" -- checks/ ':(exclude,glob)checks/*.probe' \
            ':(exclude,glob)checks/*.expected' || shared=yes
    fi
fi

[ -e checks ] || [ -L checks ] || exit 0
[ -d checks ] && [ ! -L checks ] && [ -r checks ] && [ -x checks ] ||
    fail 'Expected a readable checks directory, without a symlink.'
tmp=$(mktemp -d "${TMPDIR:-/tmp}/replay.XXXXXXXX")
cleanup() {
    if [ -f "$tmp/base/.git" ]; then git worktree remove --force "$tmp/base"; fi
    rm -rf "$tmp"
}
trap cleanup 0
trap 'exit 2' HUP INT TERM

# Return 1 for changed values, 2 for invalid or missing cases. Allow new inputs.
compare_cases() {
    awk '
        NF < 2 || seen[FILENAME,$1]++ { print "Invalid or duplicate case:", $1; bad=1; exit }
        FILENAME == ARGV[1] { old[$1]=$0; next }
        $1 in old {
            if (!changed && old[$1] != $0) { print "Changed case:", $1; changed=1 }
            delete old[$1]
        }
        END {
            for (id in old) { print "Missing case:", id; bad=1; break }
            if (bad) exit 2
            if (changed) exit 1
        }
    ' "$1" "$2"
}

built=no
for file in checks/*.probe checks/*.expected; do
    [ -e "$file" ] || [ -L "$file" ] || continue
    probe=${file%.*}.probe
    expected=${file%.*}.expected
    [ -f "$expected" ] && [ ! -L "$expected" ] || fail "Missing regular file $expected"
    [ -f "$probe" ] && [ ! -L "$probe" ] || fail "Missing regular file $probe"
    [ "$file" = "$expected" ] || continue

    echo "Check $expected"
    sh scripts/compare.sh observe "$probe" . >"$tmp/current"
    diff -u "$expected" "$tmp/current" || fail "Unexpected behavior. Verify the intended result before editing $expected."
    compare_cases /dev/null "$expected"
    [ -n "$base" ] || continue
    if [ "$shared" = no ] && git --literal-pathspecs diff --quiet "$base" -- "$probe" "$expected"; then
        continue
    fi
    if [ ! -d "$tmp/base" ]; then git worktree add --quiet --detach "$tmp/base" "$base"; fi
    previous=$tmp/base/$expected
    [ -f "$previous" ] || continue

    # An edited probe must still agree with the original inputs on today's build.
    if [ "$shared" = yes ] || ! cmp -s "$tmp/base/$probe" "$probe"; then
        sh scripts/compare.sh observe "$tmp/base/$probe" . original >"$tmp/original"
        compare_cases "$tmp/original" "$expected" || fail "Original probe disagrees with $expected."
    fi
    if compare_cases "$previous" "$expected"; then
        continue
    else
        [ "$?" = 1 ] || fail "Keep existing cases in $expected."
    fi
    if [ "$built" = no ]; then
        make -C "$tmp/base" setup
        REPLAY_SEPARATELY=1 make -C "$tmp/base" check
        built=yes
    fi
    echo "Replay $probe against $base"
    sh scripts/compare.sh observe "$probe" "$tmp/base" baseline >"$tmp/replayed" ||
        fail "Keep inputs compatible with the base build. Give new inputs new case IDs."
    compare_cases "$previous" "$tmp/replayed" ||
        fail "Could not reproduce the accepted results for $probe. Check the inputs for each ID."
done
