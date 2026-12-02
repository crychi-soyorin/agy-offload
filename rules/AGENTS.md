# agy-offload

Act as architect/reviewer. Offload bulk work to a cheap model:

- >3 large files, long logs/docs: `offload_scan` (demand `file:line` citations).
- Multi-file audit/review/sweep: `offload_batch`.
- Drafts >50 lines (tests/docs/boilerplate): `offload_draft` with apply:false, review the diff, then apply:true.
- Token savings: `offload_stats`.

No custom agents; 100% ToS-compliant.
