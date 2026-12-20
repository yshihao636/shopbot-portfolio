#!/bin/sh
# Run all offline test groups; report every failure and return nonzero if any fail.
set -u

repo_root=$(CDPATH= cd "$(dirname "$0")/../../.." && pwd) || exit 1
cd "$repo_root" || exit 1

# Hooks export repository-specific Git variables; tests use temporary repositories.
git_vars=$(git rev-parse --local-env-vars) || exit 1
for git_var in $git_vars; do
  unset "$git_var"
done

failed=0
summary=
total_started=$(date +%s)
# Keep successful output streaming; only publish a durable log when a group fails.
log_dir=$(mktemp -d "${TMPDIR:-/tmp}/shopbot-check.XXXXXXXX") || exit 1
trap 'rm -f "$log_dir/group.log" "$log_dir/group.exit"; rmdir "$log_dir"' EXIT
failure_log=${TMPDIR:-/tmp}/shopbot-check-last-fail.log

run_group() {
  group_name=$1
  shift
  printf '\n=== %s ===\n' "$group_name"
  group_started=$(date +%s)
  group_exit=0
  (
    command_exit=0
    "$@" || command_exit=$?
    printf '%s\n' "$command_exit" > "$log_dir/group.exit"
  ) 2>&1 | tee "$log_dir/group.log"
  tee_exit=$?
  if ! read -r group_exit < "$log_dir/group.exit" || [ "$tee_exit" -ne 0 ]; then group_exit=1; fi
  if [ "$group_exit" -eq 0 ]; then
    group_status=PASS
  else
    group_status=FAIL
    if [ "$failed" -eq 0 ]; then : > "$failure_log"; fi
    failed=1
    if { printf '\n=== %s (exit=%s) ===\n' "$group_name" "$group_exit"; cat "$log_dir/group.log"; } >> "$failure_log"; then
      printf 'Failure log: %s\n' "$failure_log"
    else
      printf 'Could not save failure log: %s\n' "$failure_log" >&2
    fi
  fi
  group_seconds=$(($(date +%s) - group_started))
  # Node emits one reporter total; unittest emits a total for each test file.
  group_skipped=$(awk '
    /^(ℹ|#) skipped [0-9]+[[:space:]]*$/ { count += $3 }
    /^(OK|FAILED) \(.*skipped=[0-9]+/ { sub(/^.*skipped=/, ""); count += $0 + 0 }
    END { print count + 0 }
  ' "$log_dir/group.log")
  summary="${summary}${group_name}: ${group_status} (${group_seconds}s, exit=${group_exit}, skipped=${group_skipped})
"
}

demo_tests() (
  cd "$repo_root/prototype" || exit 1
  npm --prefix demo test
)

eval_tests() (
  cd "$repo_root/prototype" || exit 1
  node --test 'eval/**/*.test.ts'
)

python_tests() {
  python_status=0
  for test_file in docs/eval/tools/*_test.py; do
    # Each file has unittest.main(); -B also keeps imported bytecode out of the repo.
    python -I -B "$test_file" || python_status=1
  done
  return "$python_status"
}

sim_tests() (
  cd "$repo_root/prototype" || exit 1
  node --test 'sim/**/*.test.ts'
)

case_feasibility() {
  feasibility_status=0
  set -- docs/eval/cases-v2.3.json docs/eval/cases-holdout-v2.json docs/eval/cases-explore-v2.json \
    docs/eval/cases-address-multiturn-v2.json
  # S8 adds a revision of the address cases.
  if [ -f docs/eval/tools/run_batch.test.sh ] || [ -f docs/eval/cases-address-multiturn-v3.json ]; then
    set -- "$@" docs/eval/cases-address-multiturn-v3.json
  fi
  feasibility_output=$(python -I -B docs/eval/tools/case_feasibility.py "$@" 2>&1) || feasibility_status=$?
  printf '%s\n' "$feasibility_output"
  case "$feasibility_output" in *INFEASIBLE*) return 1 ;; esac
  return "$feasibility_status"
}

run_group prototype-demo demo_tests
run_group prototype-eval eval_tests
run_group prototype-sim sim_tests
run_group case-feasibility case_feasibility
# Includes confirmation display/wording, internal-leak signals and text-then-card segments.
run_group docs-node node --test docs/eval/tools/*.test.mjs
run_group docs-python python_tests
if [ -f portfolio/build_site_test.py ]; then
  run_group portfolio-site python -I -B portfolio/build_site_test.py
fi
# This suite only checks out temporary fixture repositories and substitutes node.
# The public export leaves out the batch runner and its suite.
if [ -f docs/eval/tools/run_batch.test.sh ]; then
  run_group run-batch bash docs/eval/tools/run_batch.test.sh
elif [ -f portfolio/site_test.py ]; then
  run_group static-site python -I -B portfolio/site_test.py
fi

total_seconds=$(($(date +%s) - total_started))
overall=PASS
if [ "$failed" -ne 0 ]; then overall=FAIL; fi
printf '\n=== Test summary ===\n%s' "$summary"
printf 'TOTAL: %s (%ss)\n' "$overall" "$total_seconds"
exit "$failed"
