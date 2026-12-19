# R2 storage class by play frequency

R2 has two storage classes. Standard costs $0.015 per GB-month ($0.0185 from
2027-03-15) and reads are free. Infrequent Access (IA) costs $0.01 per GB-month,
charges $0.01 per GB on every read or copy, and bills a 30-day minimum storage
duration (deleting or overwriting earlier bills the remaining days). Bucket
lifecycle rules can only transition by object age, which moves old but
frequently played tracks into IA and charges retrieval on each play. This job
chooses the class by play frequency instead.

IA saves $0.0085 per GB-month and costs $0.01 per GB read, so an object read
fewer than about 0.85 times per month is cheaper in IA.

Do not keep an age-based lifecycle rule to IA alongside this job. Objects that
a rule already moved are corrected on first contact: the job trusts the class R2
reports for the object and fixes its own record.

## Settings

Stored as the `r2_storage_class` feature string, edited in the **R2 storage
class** card on the Sources page.

| Field | Default | Meaning |
|-------|---------|---------|
| `enabled` | `false` | Run the daily job |
| `idleDays` | `60` | No play by any user for this long; never-played counts as idle |
| `promotePlays` | `2` | Plays since demotion that return an IA object to Standard |
| `dailyLimitMb` | `10240` | Byte budget per run |

## Rules

An object is the unit. Several instances can share one object; plays and last
play come from the most-played referencing song, and a star on any referencing
song keeps the object in Standard.

- Demote: a `source_type='original'` object under `objects/`, currently
  Standard, stored for more than 30 days, not starred, whose song has no play
  for `idleDays`. It is rewritten in place as Infrequent Access and the song's
  total play count (sum over users) is recorded as a snapshot.
- Promote: an IA object whose song's total play count has grown by at least
  `promotePlays` since the snapshot and whose last play is within 30 days is
  rewritten as Standard.

Because promotion requires `promotePlays` plays since the snapshot, an object
demoted less than 30 days ago is promoted only when it has already been played
that often. The 30-day minimum is billed either way, so the early rewrite only
adds the retrieval fee. A promoted object counts as newly stored, so it is not
demoted again for 30 days.

The play signal is the `annotations` table, so streaming writes nothing extra.

## What a run does

Once per day (08:00 UTC cron tick; a run 36 hours overdue starts on the next
tick) the job takes up to 100 objects, promotions first and then the least
recently played, stopping at the byte budget or after ten minutes. For each:

1. `get` the object. If R2 reports a class other than the recorded one, only the
   record is corrected.
2. `put` it back to the same key with the target `storageClass`, the same HTTP
   and custom metadata, a `FixedLengthStream` of the known size, and
   `onlyIf: { etagMatches }` so a concurrently replaced or deleted object is
   skipped. Bytes stream; nothing is buffered.
3. Record the class, snapshot, new ETag and upload time on the object and on the
   instances that reference it, so a later scan sees no change.

A single-part put stores an MD5 ETag, the same value as the previous
single-part object. A multipart object gets its MD5 ETag on rewrite, which is
why the stored ETag is refreshed.

The Workers API accepts `storageClass` (`'Standard' | 'InfrequentAccess'`) on
`R2PutOptions` and reports it on `R2Object`; see the
[Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
and the [storage classes page](https://developers.cloudflare.com/r2/buckets/storage-classes/).

## Costs

- Demote: one Class B read and one Class A write (IA writes are billed at the IA
  rate). Reading a Standard object has no retrieval fee.
- Promote: reading an IA object bills $0.01 per GB retrieval, then a Standard
  write.
- Demoting an object fewer than 30 days after its last write is avoided by the
  30-day age rule, so early-deletion charges do not arise from this job.

## Cloudflare usage

| Item | Estimate |
|------|----------|
| Cron runs | 1 per day, 30 per month |
| D1 rows read per run | one `idx_instances_source` pass over the R2 instances (about 6,000 rows) plus indexed `idx_annotations_item` lookups per instance, 50,000 to 100,000 in total; about 3 million per month |
| D1 rows read per preview | same as one run, only when Preview is pressed |
| D1 writes per rewritten object | 2 statements, one object row and the referencing instance rows |
| Subrequests per run | R2 get, R2 put and one D1 batch per object, at most 300 for 100 objects, below the 1,000 paid-plan limit |
| R2 operations | one Class B read and one Class A write per rewritten object |
| Durable Objects, polling | none |

## Interaction with R2 release

[R2 release](R2_RELEASE.md) moves idle originals out of R2. Reading an IA object
to release it costs retrieval. Use an `idleDays` for release larger than the
one for the storage class, so a track spends time in IA before it leaves R2, or
use only one of the two.
