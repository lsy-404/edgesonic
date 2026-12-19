# R2 release

R2 is the hot tier. R2 release moves originals nobody has played recently to a
cold S3-compatible or WebDAV source and deletes the R2 copy, so R2 holds the
tracks that get played. A replayed track copies back into R2 through the cold
source's cache tier.

```
R2 (objects/…) ──copy, verify──▶ cold source (B2, S3, WebDAV)
      ▲                                   │
      └──── cache tier on first replay ───┘
```

## Setup with Backblaze B2

1. In Backblaze, create a private bucket and an application key limited to it
   with read and write access. Note the bucket's S3 endpoint,
   `https://s3.<region>.backblazeb2.com`, for example
   `https://s3.us-west-004.backblazeb2.com`.
2. In EdgeSonic, open **Sources → Add source**:

   | Field | Value |
   |-------|-------|
   | Type | S3 Compatible |
   | Endpoint | `https://s3.<region>.backblazeb2.com` |
   | Access Key ID / Secret | the application key |
   | Bucket (root path) | `bucket` or `bucket/prefix` |
   | Region | `<region>` from the endpoint, e.g. `us-west-004` |
   | Mode | Library |
   | Cache tier | Standard |

3. In the **R2 release** card on the Sources page, pick the source as the
   target, adjust the thresholds, turn on **Release idle files daily**, and
   save. **Preview** shows how many files and bytes qualify and the R2 storage
   saving; **Run now** processes one batch immediately.

Any enabled S3 or WebDAV source in Library mode can be the target, including
an OpenList mount (see [OPENLIST_COLD_STORAGE.md](OPENLIST_COLD_STORAGE.md)).
S3 targets with a bucket prefix store files under that prefix.

## Settings

Stored as the `r2_release` feature string.

| Field | Default | Meaning |
|-------|---------|---------|
| `enabled` | `false` | Run the daily release |
| `targetSourceId` | empty | Cold source that receives the files |
| `idleDays` | `90` | No play by any user for this long; never-played songs count as idle |
| `minAgeDays` | `30` | The R2 copy must be at least this old |
| `dailyLimitMb` | `2048` | Byte budget per run |

A song is never released when any user has starred it. The last play is the
newest `play_date` across users, so releasing needs no extra writes while
streaming.

## What a run does

Once per day (the 20:00 UTC cron tick; a run that is 36 hours overdue starts on
the next tick), the job picks up to 40 `objects/` originals in R2, least
recently played first, stopping at the byte budget or after ten minutes. For
each file:

1. Stream it from R2 to the target at the file's logical path (no buffering).
2. Read the stored object back and compare size, and ETag when both sides give
   an MD5.
3. Register the target copy as an original instance of the same song.
4. Remove the R2 instance, its derived transcodes, its file entries, and the R2
   object when nothing else references it.

Any failure leaves the R2 copy untouched and is logged; the next run retries.
When the song already has an original on the target, only step 4 runs.

## Release and cache tier

After release the song plays from the cold source. With cache tier **Standard**
(or Extended) on the target, the first replay copies the file into R2 as a
cached instance with that tier's TTL and budget, and later plays come from R2
until eviction. Cache tier **Off** keeps streaming from the cold source on every
play. The cache tier applies to WebDAV and S3 sources.

Cached copies are not released: the job only selects original instances, and
the tier's TTL and LRU evict them.

## Cloudflare usage

| Item | Estimate |
|------|----------|
| Cron runs | 1 per day, 30 per month |
| D1 rows read per run | about 6,000 `idx_instances_source` rows for the R2 instances plus a few indexed annotation and entry lookups each, 50,000 to 100,000 in total; about 3 million per month |
| D1 rows read per preview | same as one run, only when Preview is pressed |
| D1 writes per released track | about 10 rows |
| Subrequests per released track | about 10 (R2 get, target PUT, size probe, R2 delete, six D1 calls); at most 400 per run, below the 1,000 paid-plan limit |
| R2 operations | one read and one delete per released track |
| Durable Objects, polling | none |

Every query is covered by an index (`idx_instances_source`,
`idx_annotations_item`, `idx_storage_entries_instance`, `idx_instances_master`).
Bytes stream through the Worker, so memory stays flat. Re-warm copies on replay
count against the cache tier's budget and write about three rows each.

## Backblaze costs

B2 storage starts at $6.95 per TB-month. Egress is free up to three times the
average monthly stored data, and free through partner CDNs and compute partners,
which include Cloudflare. R2 Standard storage is $0.0185 per GB-month, so each
released TB saves about $18.9 per month in R2 and costs about $6.95 in B2. See
the [Backblaze pricing page](https://www.backblaze.com/cloud-storage/pricing)
for current terms and the
[R2 pricing page](https://developers.cloudflare.com/r2/pricing/).

## Alternative: R2 Infrequent Access lifecycle rule

An R2 object lifecycle rule can transition `objects/` to Infrequent Access
without a second provider. IA storage is $0.01 per GB-month, reads cost $0.01
per GB retrieved and operations cost twice Standard, and each object has a
30-day minimum storage duration. Tracks stay in R2 and play with no re-warm.

Do not apply both to the same objects. A file the rule has moved to IA costs a
retrieval fee when the release job reads it, and deleting an IA object inside
its 30 days still bills the remaining days. Pick one: IA when simplicity matters
more than the lower price, release when R2 should hold only played tracks.
To choose the class by play frequency instead of age, see
[R2_STORAGE_CLASS.md](R2_STORAGE_CLASS.md); combine it with release only with a
larger release `idleDays`.

## Limits

- The target must be a library source, so scans index what release writes.
- A destination path that already holds a different song's file is skipped.
- Pre-baked transcodes of a released file are deleted with the R2 copy and are
  rebuilt on demand.
