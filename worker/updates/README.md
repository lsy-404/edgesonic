# Release Database Patches

Optional incremental patches for the in-app Worker updater live here.

Name a patch after the release tag, for example `v1.3.0.sql`. The release
workflow ships every patch up to the released version in the API-ready
artifact and records each SHA-256 in the update manifest. Before the new
Worker version is deployed, the updater applies, in release order, each patch
newer than the running version that it has not applied before.

Patches must be additive and backward-compatible with the currently deployed
Worker. Do not include transaction-control statements or `PRAGMA`, `ATTACH`,
`DETACH`, `VACUUM`, or `DROP`.

The updater runs every statement of a patch in one D1 `batch()`, so a failing
statement rolls the whole patch back. End each statement with `;` at the end of
a line. A `CREATE TRIGGER` may span lines and ends at its `END;` line.
