# Can an agent own this workflow?

Assess one area before reducing review, after a costly miss or when comparing
repository changes. Start with the user action, revision, runtime and acceptable
risk. Record **unknown**, **partial** or **verified** for each relevant row
with an evidence link. Explain exclusions. Keep the rows separate. A reliable
build cannot compensate for losing user data.

| Question | Evidence for verified |
| --- | --- |
| Can a new worker start? | A clean copy runs the documented setup and checks without manual repairs. Record platform and known failures. |
| Does it deliver the request? | Independent examples exercise the actual entry point, including rejection and recovery. A plausible wrong patch fails for the right reason. |
| What must remain unchanged? | Existing tests and compatibility probes protect saved state, defaults and other callers. Compare builds for refactors. |
| Is there one owner for this rule? | A disposable change propagates to every promised route. Identify any remaining independent copies. |
| Are important boundaries enforced? | A real violation fails with a remedy and a valid alternative passes. Distinguish a local check from an enforced merge rule. |
| Can the worker recover? | The same command runs locally and in CI. A fresh worker diagnoses and fixes a seeded failure from its output. |
| Is unassisted delivery reliable? | Fresh tasks meet agreed behavioral, regression and intervention limits for this workflow. |
| Is it worth maintaining? | Compare review time, retries, billed usage and check upkeep per accepted change. Label missing costs and proxies. |

## A small before-and-after trial

1. Select representative bugs, features and refactors. Reserve unseen tasks.
   Before attempts, agree on the acceptance criteria, protected behavior,
   allowed scope, model, effort, time and retry limits. Define unacceptable
   losses and the decision this trial will inform.
2. Have someone independent prepare behavior checks outside the worker's
   checkout. Verify a correct solution passes and a plausible wrong one fails.
   Keep the same criteria for both versions, including architectural rules.
3. Give fresh workers the same request on the original and changed repositories.
   Alternate order. Isolate checkouts and fixtures. Keep failed attempts.
   Mark intervention and infrastructure errors separately. Reproduce invalid
   runs before comparing outcomes.
4. For each ticket and version retain the revision, patch, first-pass outcome,
   requested behavior, regressions, boundary violations, assistance, retries,
   review minutes and available costs. Keep private evidence outside the
   worker's reach. Group repeated attempts by ticket.
5. Compare paired wins, losses and ties. Report behavior separately from
   passing all checks unassisted. Include the cost of failures and upkeep.
   With no accepted change, cost per acceptance is unknown. If a check
   improved compliance while behavior worsened, investigate the losses before
   expanding autonomy. Keep review for unverified risks.

For example, a CLI refactor may pass its import rule and existing examples yet
change how nonbreaking spaces split words. Mark compatibility as failed even
if architecture passes. Follow the [hardening guide](hardening.md), then try
another unseen case. A previously disclosed case is now regression coverage.
