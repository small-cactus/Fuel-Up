# December 15, 2026 · Cloudflare price publication

## Confirmed failure

The hourly publisher skipped stations when a Supabase response ended partway through a collection job. Both the latest-price and first-observation history queries select groups of jobs. PostgREST limits each response to 1,000 rows. The old publisher advanced to the next job after each response, which left the rest of the last job unread. A successful checkpoint could therefore hide stale nearby prices or missing points in local Trends.

The 17:00 UTC sweep (105741) completed all 72 batches. Before the next sweep started, a protected count of `fuel_station_latest` rows linked to those jobs returned 12,933. The mirror reported 12,623 changes and zero errors, a difference of 310. These counts are time-sensitive because later observations move the latest station row to a different job.

The first four daily jobs returned a range of 0–999 out of 3,835 rows. The first 990 rows belonged to one job and the next ten belonged to the second. The repaired reader fetched 1,000, 1,000, 1,000 and 835 rows before advancing. Across completed jobs through 17:00 it read 84,073 distinct daily stations, matching an independent SQL count.

The mirror also recorded errors at 00:00, 01:00 and 02:00 UTC and lacked entries for 03:00 and 04:00. Those earlier events preceded the job-based change. The 05:00 checkpoint advanced automatically. None of these mirror symptoms establishes a missing provider sweep.

## Repair and recovery

Supabase deployed `fuel-cloudflare-sync` version 9 with the existing authentication and schedules. The publisher orders each job group by job and station, requests the exact count and reads successive ranges before advancing. Missing, repeated or inconsistent pages block successful publication. The publisher also sends oversized tile batches sequentially so a later write sees earlier changes to the same tile.

A one-time recovery applied saved projections to the Worker’s derived tiles while the published run was still 105741. It supplied 64,515 distinct latest station rows from affected hours and 84,073 first-observation rows. The Worker updated 790 tiles, skipped 83 unchanged tiles and reported 31,144 merge operations. A station may contribute a current price and a history merge. One HTTP 500 succeeded on retry. No manual checkpoint advance, provider collection, raw edit, schedule change, billing change or research-window change occurred.

## Checks

Four Deno regression tests cover partial responses, exact page boundaries, invalid pagination and the Worker's tile limits. The Edge Function passed Deno type checking. Lint passed with the existing inline npm import convention allowed. All 17 Worker tests and 29 national archive, diagnostics, retention and pricing tests passed.
