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

After the five-minute tile cache lifetime, the same 54 targeted regular-gas history samples matched price, observation time and source time. Before recovery, 15 matched, 18 were absent and 21 differed in one or more fields. For nearby prices, all 15 targeted quotes matched price and source time after recovery. Ten had been absent and five matched before recovery. The samples deliberately target pagination boundaries and hours without a recorded sync. They cannot estimate nationwide error rates or verify pump prices.

## Scheduled collection

Run 105801 for 18:00 UTC completed 72/72 batches at 18:15:26. It used 73 of 92 requests and 143,660 of 161,660 lookups. The automatic collector ran independently of the publisher fix. All 192 retained operational runs passed routing, receipt and budget checks. The highest usage was 78 requests and 153,660 lookups. All successful jobs in that window had matching Trends projections. Two unresolved projection repair rows belong to October 5 research run 5116. They remain untouched.

The archive audit verified three immutable responses for run 105801 against hashes, lengths, station order, timestamps and assigned routes. It issued zero provider requests.

| Region | Sample job | Stations | With a reported price |
| --- | --- | ---: | ---: |
| us-east-1 | 7611277 | 1,700 | 1,023 |
| us-west-1 | 7611286 | 1,747 | 1,262 |
| us-west-2 | 7611290 | 213 | 140 |

The host still showed memory pressure during collection. In a 62.6-second sample ending at 18:09:48 UTC, the host swapped in 335.6 MB and out 298.8 MB assuming 4 KiB pages. I/O wait averaged 17.9% with no out-of-memory kills. A separate activity check saw no lock wait. The confirmed truncation reproduced at a fixed response boundary, independently of host pressure.

## Scheduled publication and release

The 18:20 UTC scheduled sync advanced the checkpoint to run 105801 at 18:20:52. It read all 14,709 changes, matching independent database counts before and after publication. The Worker reported 14,706 merges across 714 tiles and zero errors. It counts a merge only when stored prices, E85 status or history change. All ten public national Trends queries returned HTTP 200 and 168 history points ending at 18:00 UTC. This run was an hourly update. The daily path was verified against saved rows and the repaired public samples. Its next scheduled midnight rollover remains unobserved.

The collector retried job 7611260 automatically after a 503 at 18:11:13. The shared cooldown expired at 18:11:18 and the successful retry started at 18:12:23. The publisher repair did not cause that recovery. The sweep observed all 141,660 stations in the fixed inventory, 88,936 with at least one reported price. The inventory does not establish exhaustive US coverage.

The retained eight-day window contained 192 complete hourly slots with zero absent, partial or expired running slots. The monitor generated expected slots from the October 7 19:00 UTC operational start and applied the retention cutoff before joining run rows. Earlier metadata has aged out. Saved operations JSON documents at least 81 distinct earlier partial slots since that start. The current count excludes those older incidents and the closed research window.

Retention ran on its ten-minute schedule. The operational limits remain 48 hours for raw objects and eight days for run metadata. All 72 objects for the latest published cache were present. No eligible objects or overdue runs remained. Accounted archive usage was 739,002,403 of 900,000,000 bytes. The valid compact retention index occupied 3,874,816 bytes. The R2 sync monitor projected 46.5% of the monthly free write allocation from scheduled activity. That estimate excludes the one-off recovery writes.

Apple rejected build 77 because version 1.0.7 was already released. The signed 1.0.8 (78) archive and both extensions passed version checks. App Store Connect showed VALID, IN_BETA_TESTING, the Fuel Up Internal Testing group and English tester notes. The change to app configuration only advances the release numbers.
