# Idle uncached-input confirmation removal

The idle-age and known resumed-session age exceptions were removed in
`6f473c19b`. A long wait alone provides too little evidence that a large
request will be uncached. The guard then still considered the payload size and
signals such as provider changes, undo or rewind, and unknown resumed-session age.

The guard itself was removed on 2026-12-24 because its size and cache signals were
estimates; see the [guard ledger](../../plans/approvals-and-sandbox/guard-ledger.md).
The probe that exercised it went with it.

The original repair included a separate independent check of admission paths,
including control submit and steer. The [historical evidence](https://github.com/qduc/term2/tree/c455d16c56dfa1d46664c0b3183873100942bf65/docs/experiments/idle-uncached-confirm)
summarizes that check and the formatting rework. Its raw logs were external.
