// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS
// Real SQLite-backed tag write and Subsonic read round-trip.
// Run: pnpm exec tsx test/internal/album_artist_roundtrip.test.ts

import { DatabaseSync } from "node:sqlite";
import { Hono } from "hono";
import { tagEditRoutes } from "../../worker/src/endpoints/tag/write";
import { tagReadRoutes } from "../../worker/src/endpoints/tag/read";
import { subsonicRoutes } from "../../worker/src/endpoints/subsonic";
import { formatMiddleware } from "../../worker/src/middleware/format";
import { createQueries } from "../../worker/src/db/queries";
import { applyMetadataResult } from "../../worker/src/utils/metadataApply";
import { md5 } from "../../worker/src/utils/md5";
import { albumNameFromSourcePath } from "../../worker/src/utils/storageMetadata";
import { sourceFolderAlbumId } from "../../worker/src/utils/albumIdentity";

let failures = 0;
function assert(value: unknown, message: string) {
  if (value) console.log(`  ✓ ${message}`);
  else { failures++; console.error(`  ✗ ${message}`); }
}

function d1(sqlite: DatabaseSync): any {
  function prepare(sql: string) {
    const statement = sqlite.prepare(sql);
    let args: unknown[] = [];
    return {
      bind(...values: unknown[]) {
        args = values.map((value) => value === undefined ? null : typeof value === "boolean" ? (value ? 1 : 0) : value);
        return this;
      },
      async first<T = unknown>() { return (statement.get(...args) ?? null) as T | null; },
      async all<T = unknown>() { return { results: statement.all(...args) as T[], success: true, meta: {} }; },
      async run() { const result = statement.run(...args); return { success: true, meta: { changes: Number(result.changes ?? 0) } }; },
    };
  }
  return { prepare, batch: async (items: Array<{ run: () => Promise<unknown> }>) => {
    const results = [];
    for (const item of items) results.push(await item.run());
    return results;
  } };
}

function buildDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE artists (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_name TEXT, image_r2_key TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE albums (id TEXT PRIMARY KEY, name TEXT NOT NULL, sort_name TEXT, year INTEGER, genre TEXT, cover_r2_key TEXT, song_count INTEGER DEFAULT 0, duration INTEGER DEFAULT 0, size INTEGER DEFAULT 0, compilation INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE song_masters (id TEXT PRIMARY KEY, album_id TEXT NOT NULL, artist_id TEXT NOT NULL, album_artist_id TEXT, title TEXT NOT NULL, sort_title TEXT, track INTEGER, disc INTEGER, duration INTEGER, genre TEXT, compilation INTEGER DEFAULT 0, participants TEXT, lyrics TEXT, lyrics_rich TEXT, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE song_artists (song_id TEXT, artist_id TEXT, position INTEGER DEFAULT 0, PRIMARY KEY(song_id, artist_id));
    CREATE TABLE song_instances (id TEXT PRIMARY KEY, master_id TEXT, source_id TEXT, source_type TEXT DEFAULT 'original', storage_uri TEXT, suffix TEXT, content_type TEXT, size INTEGER DEFAULT 0, bit_rate INTEGER DEFAULT 0, duration INTEGER, missing INTEGER DEFAULT 0, tag_scanned INTEGER DEFAULT 0, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE storage_entries (id TEXT PRIMARY KEY, source_id TEXT, parent_id TEXT, path TEXT, kind TEXT, instance_id TEXT);
    CREATE TABLE storage_sources (id TEXT PRIMARY KEY, base_url TEXT, username TEXT, password TEXT, root_path TEXT, enabled INTEGER DEFAULT 1);
    CREATE TABLE annotations (user_id TEXT, item_type TEXT, item_id TEXT, starred INTEGER DEFAULT 0, starred_at INTEGER, rating INTEGER, play_count INTEGER DEFAULT 0, play_date INTEGER, PRIMARY KEY(user_id, item_type, item_id));
    CREATE TABLE users (username TEXT PRIMARY KEY, master_password TEXT, level INTEGER, enabled INTEGER DEFAULT 1, created_at INTEGER, updated_at INTEGER);
    CREATE TABLE user_permissions (level INTEGER, permission TEXT, enabled INTEGER, max_rph INTEGER, PRIMARY KEY(level, permission));
    CREATE TABLE kv_store (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT (unixepoch()));
    INSERT INTO users VALUES ('alice','x',2,1,0,0);
    INSERT INTO user_permissions VALUES (2,'edit_tags',1,0), (2,'manage_sources',1,0);
    INSERT INTO artists(id,name,sort_name) VALUES ('ar-track-a','Singer A','singer a'), ('ar-track-b','Singer B','singer b');
    INSERT INTO albums(id,name,sort_name) VALUES ('al-old','Old Album','old album');
    INSERT INTO song_masters(id,album_id,artist_id,title,sort_title,track,disc,duration,created_at,updated_at)
      VALUES ('sg-a','al-old','ar-track-a','Same Title','same title',1,1,10,1,1), ('sg-b','al-old','ar-track-b','Same Title','same title',2,1,10,2,2);
    INSERT INTO song_artists(song_id,artist_id,position) VALUES ('sg-a','ar-track-a',0), ('sg-a','ar-track-b',1), ('sg-b','ar-track-b',0);
    INSERT INTO song_instances(id,master_id,source_id,source_type,storage_uri,suffix,content_type,size,bit_rate,duration,created_at,updated_at)
      VALUES ('inst-a','sg-a','r2-local','original','r2://music/a.mp3','mp3','audio/mpeg',4,128,10,1,1), ('inst-b','sg-b','r2-local','original','r2://music/b.mp3','mp3','audio/mpeg',4,128,10,2,2);
  `);
  return db;
}

function appFor(sqlite: DatabaseSync) {
  const app = new Hono<{ Bindings: any; Variables: any }>();
  app.use("/rest/*", formatMiddleware);
  app.use("*", async (c, next) => {
    c.set("user", { username: "alice", level: 2, enabled: 1, password: "x" });
    c.set("authMethod", "session");
    return next();
  });
  app.route("/tag", tagEditRoutes);
  app.route("/tag", tagReadRoutes);
  app.route("/rest", subsonicRoutes);
  return (path: string, init?: RequestInit) => app.fetch(new Request(`http://test${path}`, init), {
    DB: d1(sqlite),
    MUSIC_BUCKET: {
      async get(key: string) {
        const readTags: Record<string, Uint8Array> = {
          "music/compilation-read.mp3": id3Compilation(),
          "music/quoted-read.mp3": id3Compilation("『 Old  Album 』"),
          "music/nfd-read.mp3": id3Compilation("Cafe\u0301"),
          "music/different-album-read.mp3": id3Compilation("Other Album"),
          "music/different-artist-read.mp3": id3Compilation("Old Album", "Guest Singer", "Different Ensemble"),
          "music/unknown-read.mp3": id3Compilation("Unknown Album", "Guest Singer"),
          "music/va-track-a.mp3": id3Compilation("『 Old  Album 』", "Singer A", "Singer A"),
          "music/va-track-b.mp3": id3Compilation("Old Album", "Singer B", "Singer B"),
        };
        const bytes = readTags[key] ?? new Uint8Array([0x41, 0x55, 0x44, 0x49]);
        return { arrayBuffer: async () => bytes.buffer };
      },
      async put() {},
    },
    INSTANCE_ID: "test-instance",
  });
}

function id3Compilation(album = "Old Album", artist = "Guest Singer", albumArtist?: string): Uint8Array {
  const encoder = new TextEncoder();
  const frame = (id: string, value: string) => {
    const body = Uint8Array.from([3, ...encoder.encode(value)]);
    const header = new Uint8Array(10);
    header.set(encoder.encode(id), 0);
    new DataView(header.buffer).setUint32(4, body.length);
    return Uint8Array.from([...header, ...body]);
  };
  const frames = [frame("TIT2", "Same Title"), frame("TPE1", artist), frame("TALB", album)];
  if (albumArtist) frames.push(frame("TPE2", albumArtist));
  const size = frames.reduce((total, item) => total + item.length, 0);
  const header = Uint8Array.from([73, 68, 51, 3, 0, 0, (size >> 21) & 127, (size >> 14) & 127, (size >> 7) & 127, size & 127]);
  return Uint8Array.from([...header, ...frames.flatMap((item) => [...item])]);
}

async function main() {
  const sqlite = buildDb();
  const call = appFor(sqlite);
  const write = await call("/tag/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "sg-a", tags: { albumArtist: "Singer A, Singer B, Singer C" } }),
  });
  assert(write.status === 200, "album artist write route succeeds");
  const stored = sqlite.prepare("SELECT album_artist_id, artist_id FROM song_masters WHERE id = 'sg-a'").get() as { album_artist_id: string | null; artist_id: string };
  const other = sqlite.prepare("SELECT album_artist_id, artist_id FROM song_masters WHERE id = 'sg-b'").get() as { album_artist_id: string | null; artist_id: string };
  assert(stored.album_artist_id !== null, "album artist id is persisted");
  const storedArtist = sqlite.prepare("SELECT name FROM artists WHERE id = ?").get(stored.artist_id) as { name: string };
  assert(storedArtist.name === "Singer A", "track artist remains unchanged");
  const songArtists = sqlite.prepare("SELECT ar.name FROM song_artists sa JOIN artists ar ON ar.id = sa.artist_id WHERE sa.song_id = 'sg-a' ORDER BY sa.position").all() as Array<{ name: string }>;
  assert(songArtists.map((row) => row.name).join(", ") === "Singer A, Singer B", "multi-artist track credits remain complete");
  assert(other.album_artist_id === null && other.artist_id === "ar-track-b", "same-title song remains independent");

  const song = await call("/rest/getSong?id=sg-a");
  const songXml = await song.text();
  assert(song.status === 200 && /albumArtist="Singer A, Singer B, Singer C"/.test(songXml), "getSong returns persisted album artist");
  assert(/artist="Singer A, Singer B"/.test(songXml), "getSong keeps track artist");

  const search = await call("/rest/search3?query=Same%20Title&songCount=10&artistCount=0&albumCount=0");
  const searchXml = await search.text();
  assert(search.status === 200 && /albumArtist="Singer A, Singer B, Singer C"/.test(searchXml), "search3 returns album artist");
  assert((searchXml.match(/title="Same Title"/g) ?? []).length === 2, "search3 keeps both same-title songs");

  const logicalPathDb = buildDb();
  logicalPathDb.exec(`
    INSERT INTO song_masters(id,album_id,artist_id,title,sort_title,track,disc,duration,created_at,updated_at)
      VALUES ('sg-object','al-old','ar-track-a','obj_abcdef0123456789','obj_abcdef0123456789',9,1,10,3,3);
    INSERT INTO song_instances(id,master_id,source_id,source_type,storage_uri,suffix,content_type,size,bit_rate,duration,created_at,updated_at)
      VALUES ('inst-object','sg-object','r2-local','original','r2://objects/obj_abcdef0123456789.mp3','mp3','audio/mpeg',4,128,10,3,3);
    INSERT INTO storage_entries(id,source_id,path,kind,instance_id) VALUES
      ('entry-a','r2-local','Known Artist/Old Album/08 Original Filename.mp3','file','inst-a'),
      ('entry-object','r2-local','Known Artist/Old Album/09 Real Search Name.mp3','file','inst-object');
  `);
  const logicalPathCall = appFor(logicalPathDb);
  const objectSearch = await logicalPathCall("/rest/search3?query=&songCount=10&artistCount=0&albumCount=0");
  const objectSearchXml = await objectSearch.text();
  assert(objectSearch.status === 200 && /id="sg-object"[^>]*title="Real Search Name"/.test(objectSearchXml),
    "search3 XML recovers an object-backed placeholder title from its logical filename");
  assert(/id="sg-object"[^>]*path="Known Artist\/Old Album\/09 Real Search Name\.mp3"/.test(objectSearchXml),
    "search3 XML emits the original logical filename as Child.path");
  assert(/id="sg-a"[^>]*title="Same Title"[^>]*path="Known Artist\/Old Album\/08 Original Filename\.mp3"/.test(objectSearchXml),
    "search3 XML retains known titles and emits their original logical path");

  const objectSearchJson = await logicalPathCall("/rest/search3?query=&songCount=10&artistCount=0&albumCount=0&f=json");
  const objectJson = await objectSearchJson.json() as any;
  const jsonSongs = objectJson["subsonic-response"]?.searchResult3?.song as Array<Record<string, unknown>>;
  const objectSong = jsonSongs?.find((song) => song.id === "sg-object");
  const knownSong = jsonSongs?.find((song) => song.id === "sg-a");
  assert(objectSearchJson.status === 200 && objectSong?.title === "Real Search Name" &&
    objectSong?.path === "Known Artist/Old Album/09 Real Search Name.mp3",
  "search3 JSON recovers the placeholder title and emits the logical filename");
  assert(knownSong?.title === "Same Title" && knownSong?.path === "Known Artist/Old Album/08 Original Filename.mp3",
    "search3 JSON preserves known titles while emitting the logical filename");
  logicalPathDb.close();

  const albumSearch = await call("/rest/search3?query=Old%20Album&songCount=0&artistCount=0");
  const albumSearchXml = await albumSearch.text();
  const taggedMaster = await createQueries(d1(sqlite)).getSongMaster("sg-a");
  assert(
    albumSearch.status === 200 && /<album\b[^>]*artist="Singer A, Singer B, Singer C"/.test(albumSearchXml),
    "album search displays the persisted album artist",
  );
  assert(
    taggedMaster?.album_artist_id != null && albumSearchXml.includes(`artistId="${taggedMaster.album_artist_id}"`),
    "album search returns the persisted album artist id",
  );
  const albumDetail = await call(`/rest/getAlbum?id=${taggedMaster?.album_id}`);
  const albumDetailXml = await albumDetail.text();
  assert(
    albumDetail.status === 200 && albumDetailXml.includes(`artistId="${taggedMaster?.album_artist_id}"`),
    "album detail returns the persisted album artist id",
  );
  const search2 = await call("/rest/search2?query=Old%20Album&songCount=0&artistCount=0");
  const search2Xml = await search2.text();
  assert(search2.status === 200 && search2Xml.includes(`artistId="${taggedMaster?.album_artist_id}"`), "search2 returns the persisted album artist id");
  const search1 = await call("/rest/search?album=Old%20Album&count=10");
  const search1Xml = await search1.text();
  assert(search1.status === 200 && search1Xml.includes(`artistId="${taggedMaster?.album_artist_id}"`), "search returns the persisted album artist id");

  const q = createQueries(d1(sqlite));
  const top = await q.getTopSongsByArtist("Singer A", 10);
  assert(top.length === 1 && top[0].album_artist_name === "Singer A, Singer B, Singer C", "getTopSongsByArtist includes album artist join");

  const beforeTrackOnly = sqlite.prepare("SELECT album_id, album_artist_id FROM song_masters WHERE id = 'sg-a'").get() as { album_id: string; album_artist_id: string | null };
  await call("/tag/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "sg-a", tags: { title: "Renamed", track: 3 } }),
  });
  const afterTrackOnly = sqlite.prepare("SELECT album_id, album_artist_id, title FROM song_masters WHERE id = 'sg-a'").get() as { album_id: string; album_artist_id: string | null; title: string };
  assert(afterTrackOnly.title === "Renamed", "track-only edit is applied");
  assert(afterTrackOnly.album_id === beforeTrackOnly.album_id && afterTrackOnly.album_artist_id === beforeTrackOnly.album_artist_id, "track-only edit preserves album linkage");
  const preservedAlbumArtist = sqlite.prepare("SELECT name FROM artists WHERE id = ?").get(afterTrackOnly.album_artist_id) as { name: string };
  assert(preservedAlbumArtist.name === "Singer A, Singer B, Singer C", "track-only edit preserves complete album artist");
  const preservedCredits = sqlite.prepare("SELECT ar.name FROM song_artists sa JOIN artists ar ON ar.id = sa.artist_id WHERE sa.song_id = 'sg-a' ORDER BY sa.position").all() as Array<{ name: string }>;
  assert(preservedCredits.map((row) => row.name).join(", ") === "Singer A, Singer B", "track-only edit preserves multi-artist credits");

  await call("/tag/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "sg-a", tags: { albumArtist: "{null}" } }),
  });
  const cleared = await call("/rest/getSong?id=sg-a");
  const clearedXml = await cleared.text();
  assert(!/albumArtist=/.test(clearedXml), "cleared album artist is omitted from getSong");

  const artistOnly = await call("/tag/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "sg-a", tags: { artist: "New Singer" } }),
  });
  const artistOnlyRow = sqlite.prepare("SELECT album_id, album_artist_id FROM song_masters WHERE id = 'sg-a'").get() as { album_id: string; album_artist_id: string | null };
  assert(artistOnly.status === 200, "artist-only write route succeeds");
  assert(artistOnlyRow.album_id === `al-${md5("New Singer Old Album").substring(0, 10)}`, "artist-only edit anchors album to the new artist");
  assert(artistOnlyRow.album_artist_id === null, "artist-only edit leaves album artist empty");

  const scannedDb = buildDb();
  scannedDb.exec("UPDATE song_masters SET duration=NULL WHERE id='sg-a'; UPDATE albums SET duration=0 WHERE id='al-old';");
  await applyMetadataResult(d1(scannedDb), "inst-a", {}, { duration: 30 });
  const repairedAlbumDuration = scannedDb.prepare("SELECT duration FROM albums WHERE id='al-old'").get() as { duration: number };
  assert(repairedAlbumDuration.duration === 40, "metadata scan fills a missing track duration and refreshes its album total");
  const scan = await applyMetadataResult(d1(scannedDb), "inst-a", {
    artist: "Singer A, Singer B", albumArtist: "Singer A, Singer B, Singer C", album: "Shared Album",
  }, {});
  const scanned = await createQueries(d1(scannedDb)).getSongMaster("sg-a");
  assert(scan.updated && scanned?.album_artist_name === "Singer A, Singer B, Singer C", "metadata ingestion preserves the complete album artist");
  assert(scanned?.artist_name === "Singer A, Singer B", "metadata ingestion preserves separate track credits");
  await applyMetadataResult(d1(scannedDb), "inst-a", { track: 7 }, {});
  const scanEdited = await createQueries(d1(scannedDb)).getSongMaster("sg-a");
  assert(scanEdited?.track === 7 && scanEdited.album_id === scanned?.album_id, "partial metadata update changes track without splitting the album");
  assert(scanEdited?.artist_name === scanned?.artist_name && scanEdited?.album_artist_name === scanned?.album_artist_name, "partial metadata update preserves both artist fields");
  await applyMetadataResult(d1(scannedDb), "inst-b", { artist: "New Singer" }, {});
  const newArtist = await createQueries(d1(scannedDb)).getSongMaster("sg-b");
  assert(newArtist?.album_id === `al-${md5("New Singer Old Album").substring(0, 10)}`, "metadata artist-only update uses the new artist for album identity");

  for (const [currentName, incomingName] of [["Old Album", "『 Old  Album 』"], ["Café", "Cafe\u0301"]]) {
    const normalizedApplyDb = buildDb();
    normalizedApplyDb.exec("INSERT INTO artists(id,name,sort_name) VALUES ('ar-album','Album Ensemble','album ensemble'); UPDATE song_masters SET album_artist_id='ar-album' WHERE id='sg-a';");
    normalizedApplyDb.prepare("UPDATE albums SET name=? WHERE id='al-old'").run(currentName);
    await applyMetadataResult(d1(normalizedApplyDb), "inst-a", { artist: "Guest Singer", album: incomingName }, {}, { scanIdentity: true });
    const normalizedApply = normalizedApplyDb.prepare("SELECT sm.album_id, al.name FROM song_masters sm JOIN albums al ON al.id=sm.album_id WHERE sm.id='sg-a'").get() as { album_id: string; name: string };
    assert(normalizedApply.album_id === "al-old" && normalizedApply.name === currentName, `Metadata worker keeps canonical album name and custom identity for ${currentName}`);
    normalizedApplyDb.close();
  }
  const changedApplyDb = buildDb();
  changedApplyDb.exec("INSERT INTO artists(id,name,sort_name) VALUES ('ar-album','Album Ensemble','album ensemble'); UPDATE song_masters SET album_artist_id='ar-album' WHERE id='sg-a';");
  await applyMetadataResult(d1(changedApplyDb), "inst-a", { album: "Other Album" }, {}, { scanIdentity: true });
  const changedApply = changedApplyDb.prepare("SELECT album_id FROM song_masters WHERE id='sg-a'").get() as { album_id: string };
  assert(changedApply.album_id !== "al-old", "Metadata worker still splits a genuinely different album name");
  changedApplyDb.close();
  const changedArtistApplyDb = buildDb();
  changedArtistApplyDb.exec("INSERT INTO artists(id,name,sort_name) VALUES ('ar-album','Album Ensemble','album ensemble'); UPDATE song_masters SET album_artist_id='ar-album' WHERE id='sg-a';");
  await applyMetadataResult(d1(changedArtistApplyDb), "inst-a", { album: "Old Album", albumArtist: "Different Ensemble" }, {}, { scanIdentity: true });
  const changedArtistApply = changedArtistApplyDb.prepare("SELECT album_id FROM song_masters WHERE id='sg-a'").get() as { album_id: string };
  assert(changedArtistApply.album_id !== "al-old", "Metadata worker still splits an explicitly different album artist");
  changedArtistApplyDb.close();

  for (const [storedName, incomingName] of [["Unknown Album", "Unknown Album"], ["梦境电台（WAV）", "梦境电台（WAV）"]]) {
    const sourceAlbumDb = buildDb();
    sourceAlbumDb.prepare("UPDATE albums SET name=? WHERE id='al-old'").run(storedName);
    sourceAlbumDb.prepare("INSERT INTO storage_entries(id,source_id,parent_id,path,kind,instance_id) VALUES ('entry-a','r2-local','album-parent','梦境电台/wav/01 Track.mp3','file','inst-a')").run();
    await applyMetadataResult(d1(sourceAlbumDb), "inst-a", { album: incomingName }, {}, { scanIdentity: true });
    const sourceAlbumId = await sourceFolderAlbumId(d1(sourceAlbumDb), "inst-a", "梦境电台", "mp3");
    const recovered = sourceAlbumDb.prepare("SELECT sm.album_id, al.name FROM song_masters sm JOIN albums al ON al.id=sm.album_id WHERE sm.id='sg-a'").get() as { album_id: string; name: string };
    assert(recovered.album_id === sourceAlbumId && recovered.name === "梦境电台", `metadata scan recovers source album from ${storedName}`);
    sourceAlbumDb.close();
  }
  const usableAlbumDb = buildDb();
  usableAlbumDb.prepare("INSERT INTO storage_entries(id,source_id,parent_id,path,kind,instance_id) VALUES ('entry-a','r2-local','album-parent','梦境电台/wav/01 Track.mp3','file','inst-a')").run();
  await applyMetadataResult(d1(usableAlbumDb), "inst-a", { album: "Another Real Album" }, {}, { scanIdentity: true });
  const usableAlbumRow = usableAlbumDb.prepare("SELECT al.name FROM song_masters sm JOIN albums al ON al.id=sm.album_id WHERE sm.id='sg-a'").get() as { name: string };
  assert(usableAlbumRow.name === "Another Real Album", "metadata scan preserves a real incoming album title");
  usableAlbumDb.close();
  const usableCurrentAlbumDb = buildDb();
  await applyMetadataResult(d1(usableCurrentAlbumDb), "inst-a", { album: "Unknown Album" }, {}, { scanIdentity: true });
  const usableCurrentAlbum = usableCurrentAlbumDb.prepare("SELECT sm.album_id, al.name FROM song_masters sm JOIN albums al ON al.id=sm.album_id WHERE sm.id='sg-a'").get() as { album_id: string; name: string };
  assert(usableCurrentAlbum.album_id === "al-old" && usableCurrentAlbum.name === "Old Album", "metadata scan does not replace a usable album with a placeholder tag");
  usableCurrentAlbumDb.close();
  const existingFolderAlbumDb = buildDb();
  existingFolderAlbumDb.exec("UPDATE albums SET name='梦境电台' WHERE id='al-old'; INSERT INTO albums(id,name,sort_name) VALUES ('al-unknown','Unknown Album','unknown album'); UPDATE song_masters SET album_id='al-unknown' WHERE id='sg-a';");
  existingFolderAlbumDb.exec("INSERT INTO storage_entries(id,source_id,parent_id,path,kind,instance_id) VALUES ('entry-a','r2-local','album-parent','梦境电台/wav/01 Track.mp3','file','inst-a'),('entry-b','r2-local','album-parent','梦境电台/wav/02 Track.mp3','file','inst-b');");
  await applyMetadataResult(d1(existingFolderAlbumDb), "inst-a", { album: "Unknown Album" }, {}, { scanIdentity: true });
  const existingFolderAlbumRow = existingFolderAlbumDb.prepare("SELECT album_id FROM song_masters WHERE id='sg-a'").get() as { album_id: string };
  assert(existingFolderAlbumRow.album_id === "al-old", "source recovery reuses the sole correct album already represented in the same folder");
  existingFolderAlbumDb.close();

  const vaApplyDb = buildDb();
  const vaId = `ar-${md5("Various Artists").substring(0, 10)}`;
  vaApplyDb.prepare("INSERT INTO artists(id,name,sort_name) VALUES (?, 'Various Artists', 'various artists')").run(vaId);
  vaApplyDb.exec("UPDATE albums SET compilation=1 WHERE id='al-old'; UPDATE song_masters SET album_artist_id='"+vaId+"'");
  await applyMetadataResult(d1(vaApplyDb), "inst-a", { artist: "Singer A", albumArtist: "Singer A", album: "『 Old  Album 』" }, {}, { scanIdentity: true });
  await applyMetadataResult(d1(vaApplyDb), "inst-b", { artist: "Singer B", albumArtist: "Singer B", album: "Old Album" }, {}, { scanIdentity: true });
  const vaApplyRows=vaApplyDb.prepare("SELECT album_id,album_artist_id FROM song_masters ORDER BY id").all() as Array<{album_id:string;album_artist_id:string}>;
  assert(vaApplyRows.every((row)=>row.album_id==="al-old"&&row.album_artist_id===vaId),"scan metadata keeps the normalized Various Artists album identity across differing incoming album artists");
  vaApplyDb.close();

  const compilationDb = buildDb();
  compilationDb.exec("UPDATE albums SET compilation = 1 WHERE id = 'al-old'");
  const compilationCall = appFor(compilationDb);
  const compilationWrite = await compilationCall("/tag/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "sg-b", tags: { artist: "Guest Singer" } }),
  });
  const compilationWritten = compilationDb.prepare("SELECT album_id, artist_id FROM song_masters WHERE id = 'sg-b'").get() as { album_id: string; artist_id: string };
  assert(compilationWrite.status === 200 && compilationWritten.album_id === "al-old", "tag write keeps artist edits inside a compilation");
  assert(compilationWritten.artist_id === `ar-${md5("Guest Singer").substring(0, 10)}`, "tag write still updates the track artist");
  await applyMetadataResult(d1(compilationDb), "inst-a", { artist: "Another Singer", album: "Old Album" }, {});
  const compilationScanned = compilationDb.prepare("SELECT album_id, artist_id FROM song_masters WHERE id = 'sg-a'").get() as { album_id: string; artist_id: string };
  assert(compilationScanned.album_id === "al-old", "metadata scan keeps the existing compilation album");
  assert(compilationScanned.artist_id === `ar-${md5("Another Singer").substring(0, 10)}`, "metadata scan still updates the track artist");
  await applyMetadataResult(d1(compilationDb), "inst-a", { album: "Renamed Album" }, {});
  const compilationRenamed = compilationDb.prepare("SELECT album_id FROM song_masters WHERE id = 'sg-a'").get() as { album_id: string };
  assert(compilationRenamed.album_id !== "al-old", "an explicit album rename moves the track out of the compilation");
  const compilationAlbumArtist = await compilationCall("/tag/write", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ id: "sg-b", tags: { albumArtist: "Named Ensemble" } }),
  });
  const compilationRelinked = compilationDb.prepare("SELECT album_id FROM song_masters WHERE id = 'sg-b'").get() as { album_id: string };
  assert(compilationAlbumArtist.status === 200 && compilationRelinked.album_id !== "al-old", "an explicit album artist change moves the track out of the compilation");
  compilationDb.close();

  const readDb = buildDb();
  readDb.exec("UPDATE song_masters SET duration=5 WHERE id='sg-a'; UPDATE song_masters SET duration=7 WHERE id='sg-b'; UPDATE albums SET duration=0 WHERE id='al-old';");
  readDb.exec("UPDATE albums SET compilation = 1 WHERE id = 'al-old'; UPDATE song_instances SET tag_scanned = 1 WHERE id = 'inst-a'; UPDATE song_instances SET storage_uri = 'r2://music/compilation-read.mp3', tag_scanned = 0 WHERE id = 'inst-b'");
  const readResult = await appFor(readDb)("/tag/read?batch=1");
  const readRow = readDb.prepare("SELECT sm.album_id, ar.name AS artist_name, si.tag_scanned FROM song_masters sm JOIN artists ar ON ar.id = sm.artist_id JOIN song_instances si ON si.master_id = sm.id WHERE sm.id = 'sg-b'").get() as { album_id: string; artist_name: string; tag_scanned: number };
  assert(readResult.status === 200 && readRow.tag_scanned === 1, `Read Tags processes an imported compilation track (${readResult.status}, ${JSON.stringify(readRow)}, ${await readResult.text()})`);
  assert(readRow.album_id === "al-old" && readRow.artist_name === "Guest Singer", `Read Tags preserves compilation grouping while updating track artist (${JSON.stringify(readRow)})`);
  const readDuration = readDb.prepare("SELECT duration FROM albums WHERE id='al-old'").get() as { duration: number };
  assert(readDuration.duration === 12, "Read Tags refreshes album duration from stored track durations");
  readDb.close();

  const vaReadDb=buildDb();
  const vaReadId=`ar-${md5("Various Artists").substring(0,10)}`;
  vaReadDb.prepare("INSERT INTO artists(id,name,sort_name) VALUES (?, 'Various Artists', 'various artists')").run(vaReadId);
  vaReadDb.exec(`UPDATE albums SET compilation=1 WHERE id='al-old'; UPDATE song_masters SET album_artist_id='${vaReadId}';`);
  vaReadDb.exec("UPDATE song_instances SET storage_uri=CASE id WHEN 'inst-a' THEN 'r2://music/va-track-a.mp3' ELSE 'r2://music/va-track-b.mp3' END, tag_scanned=0");
  const vaReadResult=await appFor(vaReadDb)("/tag/read?batch=2");
  const vaReadRows=vaReadDb.prepare("SELECT sm.album_id,sm.album_artist_id,ar.name AS album_artist_name,sm.artist_id FROM song_masters sm JOIN artists ar ON ar.id=sm.album_artist_id ORDER BY sm.id").all() as Array<{album_id:string;album_artist_id:string;album_artist_name:string;artist_id:string}>;
  assert(vaReadResult.status===200&&vaReadRows.length===2&&vaReadRows.every((row)=>row.album_id==="al-old"&&row.album_artist_id===vaReadId&&row.album_artist_name==="Various Artists"),"native ID3 scan preserves Various Artists identity when tracks contain different TPE2 values");
  assert(vaReadRows[0].artist_id!==vaReadRows[1].artist_id,"native ID3 scan still stores each track's distinct performer");
  vaReadDb.close();

  const missingAlbumArtistDb = buildDb();
  missingAlbumArtistDb.exec(`
    INSERT INTO artists(id,name,sort_name) VALUES ('ar-album','Album Ensemble','album ensemble');
    UPDATE song_masters SET album_artist_id='ar-album' WHERE id='sg-b';
    UPDATE song_instances SET tag_scanned=1 WHERE id='inst-a';
    UPDATE song_instances SET storage_uri='r2://music/compilation-read.mp3', tag_scanned=0 WHERE id='inst-b';
  `);
  const missingAlbumArtistRead = await appFor(missingAlbumArtistDb)("/tag/read?batch=1");
  const missingAlbumArtistRow = missingAlbumArtistDb.prepare(
    "SELECT sm.album_id, sm.album_artist_id, ar.name AS artist_name FROM song_masters sm JOIN artists ar ON ar.id=sm.artist_id WHERE sm.id='sg-b'",
  ).get() as { album_id: string; album_artist_id: string | null; artist_name: string };
  assert(missingAlbumArtistRead.status === 200, "Read Tags accepts a track with no embedded album artist");
  assert(missingAlbumArtistRow.album_id === "al-old", "Read Tags retains existing album identity when the embedded album artist is absent");
  assert(missingAlbumArtistRow.album_artist_id === "ar-album" && missingAlbumArtistRow.artist_name === "Guest Singer", "Read Tags preserves album artist while updating track artist");
  missingAlbumArtistDb.close();

  for (const [key, currentName] of [["quoted-read.mp3", "Old Album"], ["nfd-read.mp3", "Café"]]) {
    const normalizedAlbumDb = buildDb();
    normalizedAlbumDb.exec("INSERT INTO artists(id,name,sort_name) VALUES ('ar-album','Album Ensemble','album ensemble'); UPDATE song_masters SET album_artist_id='ar-album' WHERE id='sg-b'; UPDATE song_instances SET tag_scanned=1 WHERE id='inst-a';");
    normalizedAlbumDb.prepare("UPDATE albums SET name=? WHERE id='al-old'").run(currentName);
    normalizedAlbumDb.prepare("UPDATE song_instances SET storage_uri=?, tag_scanned=0 WHERE id='inst-b'").run(`r2://music/${key}`);
    await appFor(normalizedAlbumDb)("/tag/read?batch=1");
    const normalizedAlbum = normalizedAlbumDb.prepare("SELECT sm.album_id, al.name FROM song_masters sm JOIN albums al ON al.id=sm.album_id WHERE sm.id='sg-b'").get() as { album_id: string; name: string };
    assert(normalizedAlbum.album_id === "al-old" && normalizedAlbum.name === currentName, `Read Tags keeps canonical album name and custom identity for ${key}`);
    normalizedAlbumDb.close();
  }
  const genericReadDb = buildDb();
  genericReadDb.prepare("UPDATE albums SET name='Unknown Album' WHERE id='al-old'").run();
  genericReadDb.exec("UPDATE song_instances SET tag_scanned=1 WHERE id='inst-b'; UPDATE song_instances SET storage_uri='r2://music/unknown-read.mp3', tag_scanned=0 WHERE id='inst-a';");
  genericReadDb.prepare("INSERT INTO storage_entries(id,source_id,parent_id,path,kind,instance_id) VALUES ('entry-a','r2-local','album-parent','梦境电台/wav/01 Track.mp3','file','inst-a')").run();
  await appFor(genericReadDb)("/tag/read?batch=1");
  const genericRead = genericReadDb.prepare("SELECT sm.album_id, al.name FROM song_masters sm JOIN albums al ON al.id=sm.album_id WHERE sm.id='sg-a'").get() as { album_id: string; name: string };
  const genericReadSourceId = await sourceFolderAlbumId(d1(genericReadDb), "inst-a", "梦境电台", "mp3");
  assert(genericRead.album_id === genericReadSourceId && genericRead.name === "梦境电台", "tag/read scan recovers a placeholder album using the unique source path");
  genericReadDb.close();
  const usableReadDb = buildDb();
  usableReadDb.exec("UPDATE song_instances SET tag_scanned=1 WHERE id='inst-b'; UPDATE song_instances SET storage_uri='r2://music/unknown-read.mp3', tag_scanned=0 WHERE id='inst-a';");
  await appFor(usableReadDb)("/tag/read?batch=1");
  const usableRead = usableReadDb.prepare("SELECT sm.album_id, al.name FROM song_masters sm JOIN albums al ON al.id=sm.album_id WHERE sm.id='sg-a'").get() as { album_id: string; name: string };
  assert(usableRead.album_id === "al-old" && usableRead.name === "Old Album", "tag/read keeps a usable album when the native album tag is a placeholder");
  usableReadDb.close();

  const objectTitleReadDb = buildDb();
  objectTitleReadDb.exec("UPDATE song_instances SET tag_scanned=1 WHERE id='inst-b'; UPDATE song_masters SET title='obj_abcdef0123456789' WHERE id='sg-a'; UPDATE song_instances SET storage_uri='r2://music/no-tags.mp3', tag_scanned=0 WHERE id='inst-a';");
  objectTitleReadDb.prepare("INSERT INTO storage_entries(id,source_id,path,kind,instance_id) VALUES ('entry-no-tags','r2-local','Artist/Album/08 Logical No Tags.mp3','file','inst-a')").run();
  await appFor(objectTitleReadDb)("/tag/read?batch=1");
  const recoveredNoTags = objectTitleReadDb.prepare("SELECT sm.title, sm.album_id, sm.artist_id, si.tag_scanned FROM song_masters sm JOIN song_instances si ON si.master_id=sm.id WHERE sm.id='sg-a'").get() as { title: string; album_id: string; artist_id: string; tag_scanned: number };
  assert(recoveredNoTags.title === "Logical No Tags" && recoveredNoTags.tag_scanned === 1, "Read Tags uses a readable logical filename when embedded tags are absent");
  assert(recoveredNoTags.album_id === "al-old" && recoveredNoTags.artist_id === "ar-track-a", "filename-only reparse preserves existing album and artist identity");
  objectTitleReadDb.close();

  const emptyParseReadDb = buildDb();
  emptyParseReadDb.exec("UPDATE song_instances SET tag_scanned=1 WHERE id='inst-b'; UPDATE song_instances SET storage_uri='r2://music/no-tags.mp3', tag_scanned=0 WHERE id='inst-a';");
  await appFor(emptyParseReadDb)("/tag/read?batch=1");
  const unchangedEmptyParse = emptyParseReadDb.prepare("SELECT sm.title, sm.album_id, sm.artist_id, si.tag_scanned FROM song_masters sm JOIN song_instances si ON si.master_id=sm.id WHERE sm.id='sg-a'").get() as { title: string; album_id: string; artist_id: string; tag_scanned: number };
  assert(unchangedEmptyParse.tag_scanned === 2, "Read Tags leaves unsupported empty parses untagged without a logical filename");
  assert(unchangedEmptyParse.title === "Same Title" && unchangedEmptyParse.album_id === "al-old" && unchangedEmptyParse.artist_id === "ar-track-a", "empty parse without a logical filename does not change stored identity");
  emptyParseReadDb.close();

  for (const key of ["different-album-read.mp3", "different-artist-read.mp3"]) {
    const changedAlbumDb = buildDb();
    changedAlbumDb.exec("INSERT INTO artists(id,name,sort_name) VALUES ('ar-album','Album Ensemble','album ensemble'); UPDATE song_masters SET album_artist_id='ar-album' WHERE id='sg-b'; UPDATE song_instances SET tag_scanned=1 WHERE id='inst-a';");
    changedAlbumDb.prepare("UPDATE song_instances SET storage_uri=?, tag_scanned=0 WHERE id='inst-b'").run(`r2://music/${key}`);
    await appFor(changedAlbumDb)("/tag/read?batch=1");
    const changedAlbum = changedAlbumDb.prepare("SELECT album_id FROM song_masters WHERE id='sg-b'").get() as { album_id: string };
    assert(changedAlbum.album_id !== "al-old", `Read Tags preserves existing behavior for ${key}`);
    changedAlbumDb.close();
  }

  const importDb = buildDb();
  assert(albumNameFromSourcePath("Dream Radio/wav/01 Opening.wav") === "Dream Radio", "format folders resolve to their album parent");
  for (const format of ["MP3(有损)", "音频WAV", "【星遇】CD音频", "母带级无损WAV", "母带版无损伴奏"]) {
    assert(albumNameFromSourcePath(`Release/${format}/01.wav`) === "Release", `${format} resolves to the release folder`);
  }
  assert(albumNameFromSourcePath("Collection/Find-Zero/CD 1 人声碟/01.flac") === "Find-Zero (CD 1 人声碟)", "disc folders retain their release context");
  assert(albumNameFromSourcePath("Release/Bonus Tracks/01.flac") === "Release (Bonus Tracks)", "bonus folders retain their release context");
  assert(albumNameFromSourcePath("Release/CD_mastered_CN/01.flac") === "Release (CD_mastered_CN)", "mastering folders retain their release context");
  assert(albumNameFromSourcePath("Release/__MACOSX/._01.wav") === null, "resource-fork folders do not become albums");
  importDb.exec(`
    INSERT INTO albums(id,name,sort_name) VALUES ('pending-uploads','Pending Uploads','pending uploads');
    INSERT INTO song_masters(id,album_id,artist_id,title) VALUES
      ('import-a','pending-uploads','ar-track-a','First'),
      ('import-b','pending-uploads','ar-track-b','Second'),
      ('import-c','pending-uploads','ar-track-a','Other Folder'),
      ('import-d','pending-uploads','ar-track-a','Other Codec');
    INSERT INTO song_instances(id,master_id,source_id,storage_uri,suffix,size) VALUES
      ('import-inst-a','import-a','r2-local','r2://objects/a.flac','flac',100),
      ('import-inst-b','import-b','r2-local','r2://objects/b.flac','flac',100),
      ('import-inst-c','import-c','r2-local','r2://objects/c.flac','flac',100),
      ('import-inst-d','import-d','r2-local','r2://objects/d.wav','wav',100);
    INSERT INTO storage_entries(id,source_id,parent_id,path,kind,instance_id) VALUES
      ('entry-a','r2-local','release-folder','Compilation/01.flac','file','import-inst-a'),
      ('entry-b','r2-local','release-folder','Compilation/02.flac','file','import-inst-b'),
      ('entry-c','r2-local','other-folder','Other/01.flac','file','import-inst-c'),
      ('entry-d','r2-local','release-folder','Compilation/01.wav','file','import-inst-d');
  `);
  const untaggedImport = await applyMetadataResult(d1(importDb), "import-inst-a", {}, { duration: 10 });
  const inferred = importDb.prepare("SELECT sm.album_id, al.name, si.tag_scanned, si.duration FROM song_masters sm JOIN albums al ON al.id=sm.album_id JOIN song_instances si ON si.master_id=sm.id WHERE sm.id='import-a'").get() as { album_id: string; name: string; tag_scanned: number; duration: number };
  assert(untaggedImport.updated && inferred.name === "Compilation" && inferred.album_id !== "pending-uploads", "technical-only metadata uses the indexed source folder for an untagged album");
  assert(inferred.tag_scanned === 1 && inferred.duration === 10, "untagged folder import retains parsed physical metadata");
  importDb.exec("UPDATE song_instances SET tag_scanned = 1 WHERE id != 'import-inst-c'");
  const noTagRead = await appFor(importDb)("/tag/read?batch=1");
  const noTagAlbum = importDb.prepare("SELECT al.name, si.tag_scanned FROM song_masters sm JOIN albums al ON al.id=sm.album_id JOIN song_instances si ON si.master_id=sm.id WHERE sm.id='import-c'").get() as { name: string; tag_scanned: number };
  assert(noTagRead.status === 200 && noTagAlbum.name === "Other" && noTagAlbum.tag_scanned === 1, "tag scan groups an untagged file using its indexed source folder");
  await applyMetadataResult(d1(importDb), "import-inst-a", { title: "First", artist: "Singer A", albumArtist: "Producer A", album: "Compilation", track: 1 }, {});
  await applyMetadataResult(d1(importDb), "import-inst-b", { title: "Second", artist: "Singer B", albumArtist: "Producer B", album: "Compilation", track: 2 }, {});
  const imported = importDb.prepare("SELECT id,album_id,artist_id,album_artist_id FROM song_masters WHERE id IN ('import-a','import-b') ORDER BY id").all() as Array<{ id: string; album_id: string; artist_id: string; album_artist_id: string }>;
  const importedAlbum = importDb.prepare("SELECT compilation,song_count FROM albums WHERE id = ?").get(imported[0].album_id) as { compilation: number; song_count: number };
  assert(imported[0].album_id === imported[1].album_id && importedAlbum.song_count === 2, "same-folder imports form one album despite per-track album artists");
  assert(importedAlbum.compilation === 1 && imported[0].album_artist_id !== imported[1].album_artist_id, "imported compilation retains the original track credits");
  await applyMetadataResult(d1(importDb), "import-inst-a", { title: "First", artist: "Singer A", albumArtist: "Producer A", album: "Compilation", track: 1 }, {});
  await applyMetadataResult(d1(importDb), "import-inst-b", { artist: "Singer B", track: 2 }, {});
  const rescanned = importDb.prepare("SELECT id,album_id,album_artist_id FROM song_masters WHERE id IN ('import-a','import-b') ORDER BY id").all() as Array<{ id: string; album_id: string; album_artist_id: string }>;
  assert(rescanned.every((row) => row.album_id === imported[0].album_id), "full and partial metadata rescans retain the source-folder album identity");
  assert(rescanned[0].album_artist_id === imported[0].album_artist_id && rescanned[1].album_artist_id === imported[1].album_artist_id, "metadata rescans preserve per-track album artist credits");
  await applyMetadataResult(d1(importDb), "import-inst-c", { title: "Other Folder", artist: "Singer A", album: "Compilation", track: 1 }, {});
  await applyMetadataResult(d1(importDb), "import-inst-d", { title: "Other Codec", artist: "Singer A", album: "Compilation", track: 1 }, {});
  const separate = importDb.prepare("SELECT id,album_id FROM song_masters WHERE id IN ('import-c','import-d') ORDER BY id").all() as Array<{ id: string; album_id: string }>;
  assert(separate.every((row) => row.album_id !== imported[0].album_id) && separate[0].album_id !== separate[1].album_id, "different folders and codecs retain separate album editions");
  importDb.close();
  scannedDb.close();
  sqlite.close();

  console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => { console.error(error); process.exit(1); });
