# R2 storage class by expected cost

R2 has two storage classes. Standard costs $0.015 per GB-month ($0.0185 from
2027-03-15) and reads are free; the first 10 GB of Standard is free. Infrequent
Access (IA) costs $0.01 per GB-month, charges $0.01 per GB on every read or
copy, and bills a 30-day minimum storage duration (removing or overwriting
earlier bills the remaining days). Class A operations cost $4.50 per million.
Bucket lifecycle rules can only transition by object age, which moves old but
frequently played tracks into IA and charges retrieval on each play. This
feature chooses the class by expected cost instead.

Do not keep an age-based lifecycle rule to IA alongside this feature. Objects
that a rule already moved are corrected on first contact: the job trusts the
class R2 reports for the object and fixes its own record.

## Cost model

Per GB, an object read `r` times per month costs `p` (Standard) or
`0.01 + 0.01 r` (IA). Break-even is

    b = (p - 0.01) / 0.01 reads per month        (0.5 now, 0.85 from 2027-03-15)

An object read less often than `b` is cheaper in IA.

Who decides what:

| Decision | Decided by | Rule |
|----------|-----------|------|
| Standard to IA | the daily scan | estimated read rate `r_est < b x demoteMargin` |
| IA to Standard | a play of the object | observed rate `r_ia > b x promoteMargin` and the rewrite pays back within `horizonMonths` |

The scan never promotes; a play never demotes.

## Settings

Stored as the `r2_storage_class` feature string, edited in the **R2 storage
class** card on the Sources page. Older configs are read by keeping `enabled`
and `dailyLimitMb` and ignoring other keys.

| Field | Default | Meaning |
|-------|---------|---------|
| `enabled` | `false` | Run the daily scan and count reads of IA objects |
| `demoteMargin` | `0.5` | Demote below `b x demoteMargin` reads per month |
| `promoteMargin` | `1.5` | Promote above `b x promoteMargin` reads per month |
| `horizonMonths` | `3` | Months over which a promotion must recover its cost |
| `dailyLimitMb` | `10240` | Byte budget per scan |

The gap between the two margins keeps an object from moving back and forth.

## Rules

An object is the unit. Several instances can share one object; plays and last
play come from the most-played referencing song, and a star on any referencing
song keeps the object in Standard.

### Demotion (scan)

Candidate: a `source_type='original'` object under `objects/`, currently
Standard, not starred, with no play for 30 days (never played counts as idle)
and stored for at least 30 days. Estimated read rate per month:

    lifetime = total plays / max(1, months since the object was created or last modified)
    recency  = 1 / months since the last play   (never played: months since stored)
    r_est    = min(lifetime, recency)

Months are 30 days. The object is demoted when `r_est < b x demoteMargin`,
lowest `r_est` first. Total plays are the sum of `annotations.play_count` over
users for the most-played referencing song.

### Promotion (read)

When a Subsonic `stream` or `download` request reads an IA original (no `Range`
header, or a `Range` starting at byte 0; seeks are not counted, and a presigned
302 counts once at the redirect), `ia_reads` is incremented and `ia_last_read_at`
set. Then, with `S` the size in GB and `p` the current Standard rate:

    r_ia = ia_reads / max(1, months since class_changed_at)
    gain = horizonMonths x S x (0.01 x r_ia - (p - 0.01))
    cost = S x 0.01                                     rewrite read
         + S x 0.01 x max(0, (30 - days in IA) / 30)    early-removal remainder
         + one Class A operation

The object is promoted when `r_ia > b x promoteMargin` and `gain > cost`. The
rewrite runs in `waitUntil`, so the response is not delayed. A conditional
update moves `class_changed_at` five minutes ahead as a claim, so concurrent
plays do not rewrite twice; a failed rewrite releases itself when the claim
expires and the next qualifying play retries. `ia_reads` is reset to 0 on
promotion and on demotion.

The class of the played object comes from the instance lookup the request
already performs (`storage_objects.storage_class` joined by primary key), so a
Standard object costs no extra D1 read or R2 head and writes nothing.

## What a scan does

Once per day (08:00 UTC cron tick; a run 36 hours overdue starts on the next
tick) the job loads the R2 objects with their play statistics, picks up to 100
demotions, and stops at the byte budget or after ten minutes. For each:

1. `get` the object. If R2 reports a class other than the recorded one, only the
   record is corrected.
2. `put` it back to the same key with the target `storageClass`, the same HTTP
   and custom metadata, a `FixedLengthStream` of the known size, and
   `onlyIf: { etagMatches }` so a concurrently replaced or deleted object is
   skipped. Bytes stream; nothing is buffered.
3. Record the class, new ETag and upload time on the object and on the
   instances that reference it, so a later scan sees no change.

A single-part put stores an MD5 ETag, the same value as the previous
single-part object. A multipart object gets its MD5 ETag on rewrite, which is
why the stored ETag is refreshed.

The Workers API accepts `storageClass` (`'Standard' | 'InfrequentAccess'`) on
`R2PutOptions` and reports it on `R2Object`; see the
[Workers API reference](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/)
and the [storage classes page](https://developers.cloudflare.com/r2/buckets/storage-classes/).

## Preview

The Sources card shows, for the current date: the break-even rate, count and
size per class, how many objects the next scan would demote (before the daily
limit), and the monthly cost all in Standard against the model's mix (Standard
beyond the 10 GB free allocation x `p`, IA bytes x 0.01, and expected IA
retrieval).

Example: 5,776 objects totalling 189 GB at the 2027 price. The model keeps about
16.5 GB in Standard and moves about 173 GB to IA: about $1.86 per month against
$3.32 all in Standard.

## Costs

- Demote: one Class B read and one Class A write. Reading a Standard object has
  no retrieval fee.
- Promote: reading an IA object bills $0.01 per GB retrieval, then a Standard
  write; the early-removal remainder is included in the decision.
- Demoting an object less than 30 days after its last write is avoided by the
  30-day age rule.

## Cloudflare usage

| Item | Estimate |
|------|----------|
| Cron runs | 1 per day, 30 per month |
| D1 rows read per scan | one `idx_instances_source` pass over the R2 instances (about 6,000 rows) plus indexed `idx_annotations_item` lookups and a primary-key join per instance, 50,000 to 100,000 in total; about 3 million per month |
| D1 rows read per preview | same as one scan, only when Preview is pressed |
| D1 writes per rewritten object | 2 statements, one object row and the referencing instance rows |
| D1 per play of a Standard object | none beyond a primary-key subselect in the existing instance query |
| D1 per play of an IA object | 1 write (counter update returning the row); a promotion adds a claim write and the 2 rewrite statements |
| Subrequests per scan | R2 get, R2 put and one D1 batch per object, at most 300 for 100 objects, below the 1,000 paid-plan limit |
| R2 operations | one Class B read and one Class A write per rewritten object |
| Durable Objects, polling | none |

## Interaction with R2 release

[R2 release](R2_RELEASE.md) moves idle originals out of R2. Reading an IA object
to release it costs retrieval. Set the release idle period well above 30 days, so a
track spends time in IA before it leaves R2, or use only one of the two.
