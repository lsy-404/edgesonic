export interface SongArtist {
  id: string;
  name: string;
}

export interface XmlSong {
  id?: string;
  title?: string;
  artist?: string;
  artistId?: string;
  artists?: SongArtist[];
  album?: string;
  albumId?: string;
  albumArtist?: string;
  track?: string;
  discNumber?: string;
  genre?: string;
  year?: string;
  coverArt?: string;
  duration?: string;
  starred?: string;
  created?: string;
}

function parseAttributes(source: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /(\w+)="([^"]*)"/g;
  let match;
  while ((match = attrRe.exec(source))) {
    attrs[match[1]] = decodeXmlAttr(match[2]);
  }
  return attrs;
}

export function parseXmlAttrs(xml: string, tag: "song" | "entry"): XmlSong[];
export function parseXmlAttrs(xml: string, tag: string): Record<string, string>[];
export function parseXmlAttrs(xml: string, tag: string): Array<XmlSong | Record<string, string>> {
  const rows: Array<XmlSong | Record<string, string>> = [];
  const re = tag === "song" || tag === "entry"
    ? new RegExp(`<${tag}\\s+([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, "g")
    : new RegExp(`<${tag}\\s+([^>]+?)\\s*/?>`, "g");
  let match;
  while ((match = re.exec(xml))) {
    const row: XmlSong = parseAttributes(match[1]);
    if (match[2]) {
      const credits = parseXmlAttrs(match[2], "artists")
        .filter(({ id, name }) => id && name)
        .map(({ id, name }) => ({ id, name }));
      if (credits.length) row.artists = credits;
    }
    rows.push(row);
  }
  return rows;
}

function decodeXmlAttr(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(x[\da-f]+|\d+);/gi, (_, entity: string) => {
      const codePoint = entity[0].toLowerCase() === "x"
        ? parseInt(entity.slice(1), 16)
        : parseInt(entity, 10);
      try { return String.fromCodePoint(codePoint); }
      catch { return `&#${entity};`; }
    });
}
