// SPDX-License-Identifier: LicenseRef-AGPL-3.0-under-RS

//
// Profiles are the only thing engines, the Settings UI, and the
// transcode_jobs table agree on. New profiles must be added here and
// nowhere else.

import type { TranscodeProfile } from "./engine";

// Default catalogue. The Settings UI multi-select source-of-truth.
// Bitrates are kbps. priority is used only when picking the best
// available pre-baked instance for a stream request.
export const DEFAULT_PROFILES: TranscodeProfile[] = [
  { id: "mp3-128k", codec: "libmp3lame", bitrate: 128, container: "mp3",  contentType: "audio/mpeg",        priority: 1 },
  { id: "mp3-192k", codec: "libmp3lame", bitrate: 192, container: "mp3",  contentType: "audio/mpeg",        priority: 2 },
  { id: "aac-96k",  codec: "aac",        bitrate: 96,  container: "m4a",  contentType: "audio/mp4",         priority: 3 },
  { id: "aac-128k", codec: "aac",        bitrate: 128, container: "m4a",  contentType: "audio/mp4",         priority: 4 },
  { id: "opus-128k", codec: "libopus",   bitrate: 128, container: "opus", contentType: "audio/opus",        priority: 5 },
  { id: "vorbis-96k", codec: "libvorbis", bitrate: 96, container: "ogg",  contentType: "audio/ogg",         priority: 6 },
  { id: "flac-lossless", codec: "flac",  bitrate: 0,   container: "flac", contentType: "audio/flac",        priority: 7 },
  { id: "wav-lossless", codec: "pcm_s16le", bitrate: 0, container: "wav", contentType: "audio/wav",         priority: 8 },
];

const PROFILE_INDEX: Map<string, TranscodeProfile> = new Map(
  DEFAULT_PROFILES.map((p) => [p.id, p])
);

export function getProfile(id: string): TranscodeProfile | null {
  return PROFILE_INDEX.get(id) ?? null;
}

// ffmpeg argv builder. Returns the arg list without the leading "ffmpeg"
// binary so callers can choose to spawn directly or send to a remote API.
//
// Layout:
//  -hide_banner -loglevel error -i pipe:0
//   -vn -sn -dn         (drop video/subtitle/data tracks)
//  -c:a <codec>
//   [-b:a <bitrate>k]   (omitted for lossless flac)
//  -f <format> pipe:1
export function buildFfmpegArgs(profile: TranscodeProfile): string[] {
  const args = [
    "-hide_banner",
    "-loglevel", "error",
    "-i", "pipe:0",
    "-vn", "-sn", "-dn",
    "-c:a", profile.codec,
  ];

  if (profile.bitrate > 0) {
    args.push("-b:a", `${profile.bitrate}k`);
  }

  // Container → ffmpeg -f format string. m4a uses ipod for streamable AAC.
  const fmt = formatForContainer(profile.container);
  args.push("-f", fmt, "pipe:1");

  return args;
}

function formatForContainer(c: TranscodeProfile["container"]): string {
  switch (c) {
    case "mp3":  return "mp3";
    case "m4a":  return "ipod";    // streamable MP4 audio
    case "opus": return "opus";
    case "ogg":  return "ogg";
    case "flac": return "flac";
    case "wav":  return "wav";
  }
}
