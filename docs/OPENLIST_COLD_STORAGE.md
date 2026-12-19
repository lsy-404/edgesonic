# OpenList as cold storage

R2 holds the library EdgeSonic plays most. For music you rarely play, the
recommended extra storage is a cloud drive you already pay for (OneDrive,
Google Drive, Dropbox, 115, Aliyun Drive and the other providers
[OpenList](https://github.com/OpenListTeam/OpenList) supports), mounted through
OpenList and added to EdgeSonic as a WebDAV source.

```
EdgeSonic Worker ──WebDAV──▶ OpenList (/dav) ──▶ OneDrive / Google Drive / …
```

EdgeSonic has no per-provider drivers. OpenList handles each provider's OAuth,
token refresh and API, and exposes every mounted drive under one WebDAV
endpoint.

## Setup

1. Run OpenList on a host the Worker can reach over public HTTPS (a VPS, a NAS
   behind a reverse proxy or tunnel). See the
   [OpenList docs](https://doc.oplist.org/).
2. In OpenList, add a storage for each drive, for example a OneDrive storage
   mounted at `/onedrive`.
3. Set each storage's **WebDAV policy** to **302 redirect** where the driver
   offers it. The Worker then follows the redirect to the provider's download
   link, and audio bytes skip the OpenList host. Drivers without a 302 option
   (Google Drive among them, since its downloads need an Authorization header)
   use OpenList's native proxy and spend the OpenList host's bandwidth.
4. Create an OpenList user for EdgeSonic with WebDAV read permission, plus
   WebDAV manage permission if EdgeSonic should write to the drive (uploads,
   cross-source copy, tag writes, deletes).
5. In EdgeSonic, open **Sources → Add source**:

   | Field | Value |
   |-------|-------|
   | Type | WebDAV |
   | Base URL | `https://openlist.example.com/dav` |
   | Username / Password | the OpenList user from step 4 |
   | Root path | the mount and folder, e.g. `/onedrive/Music` |
   | Mode | Library |
   | Cache tier | Standard |

6. Save and run **Scan**. Scheduled scans then pick up changes once a day.

Each drive can be its own source (different root paths on the same OpenList),
and OpenList sources can sit next to other WebDAV sources such as a NAS.

## Moving tracks from R2

Select songs in **Files** and use **Copy to another source** with the OpenList
source as the destination. The copy is registered as another instance of the
same song. Playback prefers `r2://` instances, so remove the R2 copy once the
cold copy plays, and storage drops off R2.

To release idle R2 files automatically instead, see [R2_RELEASE.md](R2_RELEASE.md).

## How playback behaves

- Tracks stream through the Worker, which fetches from OpenList with the
  source credentials. Browsers never receive the OpenList credentials. The
  WebDAV presigned 302 stays off by default because it puts credentials in the
  URL.
- Throughput is bound by the Worker's outbound sub-request bandwidth and the
  drive's own download speed. The first seconds of a track take longer than
  from R2.
- With cache tier **Standard**, the first play copies the file into R2 in the
  background. Repeat plays come from R2 until the cache evicts it. Frequently
  played tracks warm up on their own while the bulk of the library stays on
  the drive.

## Cloudflare usage

- Each play of an uncached track is one Worker request per Range request the
  player sends, with streaming time spent waiting on I/O rather than CPU.
- A scan lists directories with PROPFIND once a day by default. Its D1 writes
  only cover new or changed files (ETag and Last-Modified diff).
- R2 holds only the cache-tier copies, within the tier's budget.

## Limits

- OpenList is an extra always-on service, and EdgeSonic playback of cold tracks
  depends on it being up.
- Providers rate-limit downloads (Google Drive applies per-file download
  quotas). Keep tracks that many listeners play at once in R2.
- OneDrive for Business and SharePoint stop issuing pre-authenticated download
  URLs on 2027-04-01. OpenList's OneDrive driver must handle that change for
  302 redirects to keep working on those accounts.

## References

- [OpenList repository](https://github.com/OpenListTeam/OpenList)
- [OpenList storage options, WebDAV policy](https://doc.oplist.org/guide/drivers/common)
- [Google Drive API: no access tokens in query parameters for downloads](https://cloud.google.com/blog/products/application-development/upcoming-changes-to-the-google-drive-api-and-google-picker-api)
- [Microsoft Graph: pre-authenticated tempauth URLs retiring](https://devblogs.microsoft.com/microsoft365dev/?p=26170)
