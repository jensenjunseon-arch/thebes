// GET /api/lyrikko/card — renders one collectible word card as a PNG.
//
// ?format=card  → the poca-ratio card only (660×1020), for camera-roll save.
// ?format=story → the same card centered on a 1080×1920 Instagram Story
//                 canvas with safe zones, for the story-relay share path.
//
// No idol photos/likenesses/logos — see lib/lyrikko/card.ts for why. Only
// factual text (song/artist/date), a deterministic era palette, and the
// learner's own stats (review level, personal collection number) are drawn.
// This is a public, unauthenticated GET (the query params ARE the card data,
// already scrubbed by the caller) so it can be used as a plain <img src>.

import { ImageResponse } from "next/og";
import {
  CARD_H,
  CARD_W,
  STORY_H,
  STORY_SAFE,
  STORY_W,
  eraPalette,
} from "@/lib/lyrikko/card";

export const runtime = "nodejs";

const FONT_BASE = "https://cdn.jsdelivr.net/npm/pretendard@1.3.9/dist/public/static";
let fontCache: Promise<{ bold: ArrayBuffer; regular: ArrayBuffer }> | null = null;

function loadFonts() {
  if (!fontCache) {
    fontCache = Promise.all([
      fetch(`${FONT_BASE}/Pretendard-Bold.otf`).then((r) => r.arrayBuffer()),
      fetch(`${FONT_BASE}/Pretendard-Regular.otf`).then((r) => r.arrayBuffer()),
    ]).then(([bold, regular]) => ({ bold, regular }));
  }
  return fontCache;
}

function clip(s: string, max: number): string {
  const v = (s ?? "").trim();
  return v.length > max ? `${v.slice(0, max - 1)}…` : v;
}

// Like clip(), but for prose: when it has to shorten, it ends on a whole
// sentence instead of mid-word (which read as broken, e.g. "…문법적으로는 '주어").
// Falls back to an ellipsis only if there's no sentence break in a reasonable
// window, so the card never shows a dangling clause.
function clipSentence(s: string, max: number): string {
  const v = (s ?? "").trim();
  if (v.length <= max) return v;
  const window = v.slice(0, max);
  // Last sentence-ending punctuation (period/!/?/…, incl. fullwidth) in-window.
  const end = Math.max(
    window.lastIndexOf("."),
    window.lastIndexOf("!"),
    window.lastIndexOf("?"),
    window.lastIndexOf("。"),
    window.lastIndexOf("…"),
  );
  // Only trust it if the sentence is a decent chunk, else hard-cut with an ell.
  if (end >= max * 0.5) return window.slice(0, end + 1).trim();
  return `${window.slice(0, max - 1).trim()}…`;
}

// A sentence that would still wrap at card width gets broken once more at a
// clause boundary (em dash, then comma) — picking the boundary closest to
// the middle so the halves stay balanced, recursively until rows fit.
const CLAUSE_MAX = 46;
function splitClauses(s: string, max = CLAUSE_MAX): string[] {
  if (s.length <= max) return [s];
  let best = -1;
  let bestSep = "";
  for (const sep of [" — ", ", "]) {
    for (let idx = s.indexOf(sep); idx !== -1; idx = s.indexOf(sep, idx + 1)) {
      if (best === -1 || Math.abs(idx - s.length / 2) < Math.abs(best - s.length / 2)) {
        best = idx;
        bestSep = sep;
      }
    }
  }
  if (best === -1) return [s];
  const head = s.slice(0, best + bestSep.length).trimEnd();
  const tail = s.slice(best + bestSep.length).trim();
  return [...splitClauses(head, max), ...splitClauses(tail, max)];
}

// One row per sentence, mirroring the web card's sentenceBreak(): at card
// width a dense paragraph wraps mid-clause, so each sentence gets its own
// row instead. Includes fullwidth/ellipsis enders to match clipSentence().
// Rows carry whether they continue a clause-split sentence (cont) so the
// renderer can group them visually: tight gap inside a sentence, breathing
// room between sentences.
interface MeaningRow {
  text: string;
  cont: boolean;
}

function meaningRows(s: string): MeaningRow[] {
  const v = (s ?? "").trim();
  if (!v) return [];
  const raw = v.match(/[^.!?。…]+[.!?。…]*(\s+|$)/g) ?? [v];
  const parts: string[] = [];
  for (const piece of raw) {
    const t = piece.trim();
    if (!t) continue;
    // A fragment with no letters (a trailing emoji after the sentence's
    // ender, e.g. "…단어야! 💖") isn't a sentence — glue it to the previous
    // row instead of letting it sit alone on its own line.
    if (parts.length > 0 && !/[\p{L}\p{N}]/u.test(t)) {
      parts[parts.length - 1] += ` ${t}`;
    } else {
      parts.push(t);
    }
  }
  const rows: MeaningRow[] = [];
  for (const p of parts) {
    splitClauses(p).forEach((c, ci) => rows.push({ text: c, cont: ci > 0 }));
  }
  return rows.length > 0 ? rows : [{ text: v, cont: false }];
}

// In-text emphasis: the explanation prose stays soft ink, but the words the
// card is actually teaching pop — quoted terms ('기괴한', 'bizarro(용감한)')
// always, and bare Latin runs (weird) when the surrounding prose is Korean
// (EN direction). The lookarounds keep English contractions (don't, it's)
// from reading as quote pairs when the prose itself is English.
function emphasisParts(text: string, latinPops: boolean): { text: string; hit: boolean }[] {
  const re = latinPops
    ? /(?<![A-Za-z])'[^']{1,40}'(?![A-Za-z])|[A-Za-z][A-Za-z'’-]+/g
    : /(?<![A-Za-z])'[^']{1,40}'(?![A-Za-z])/g;
  const parts: { text: string; hit: boolean }[] = [];
  let last = 0;
  for (const m of text.matchAll(re)) {
    const idx = m.index ?? 0;
    if (idx > last) parts.push({ text: text.slice(last, idx), hit: false });
    parts.push({ text: m[0], hit: true });
    last = idx + m[0].length;
  }
  if (last < text.length) parts.push({ text: text.slice(last), hit: false });
  return parts.length > 0 ? parts : [{ text, hit: false }];
}

// Split the sung line around the term so the term renders in the accent
// color — mirrors the frontend's highlight() helper, satori-compatible.
function highlightParts(line: string, term: string): { text: string; hit: boolean }[] {
  if (!line) return [];
  if (!term) return [{ text: line, hit: false }];
  const esc = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return line
    .split(new RegExp(`(${esc})`, "ig"))
    .filter((p) => p.length > 0)
    .map((p) => ({ text: p, hit: p.toLowerCase() === term.toLowerCase() }));
}

export async function GET(req: Request) {
  const url = new URL(req.url);
  const q = url.searchParams;
  const format = q.get("format") === "story" ? "story" : "card";

  const song = clip(q.get("song") ?? "", 60);
  const artist = clip(q.get("artist") ?? "", 40);
  const term = clip(q.get("term") ?? "", 40);
  const line = clip(q.get("line") ?? "", 90);
  const gloss = clip(q.get("gloss") ?? "", 40);
  const meaning = clipSentence(q.get("meaning") ?? "", 230);
  const direction = q.get("direction") === "ko" ? "KO" : "EN";
  const box = Math.min(5, Math.max(1, Number(q.get("box")) || 1));
  const mine = Math.max(1, Number(q.get("mine")) || 1);

  if (!term || !song) {
    return new Response("bad_request", { status: 400 });
  }

  const { bold, regular } = await loadFonts();
  const palette = eraPalette(song, artist);
  const parts = highlightParts(line, term);

  const card = (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        width: CARD_W,
        height: CARD_H,
        padding: "44px 40px",
        borderRadius: 28,
        backgroundImage: `linear-gradient(150deg, ${palette.from}, ${palette.to})`,
        fontFamily: "Pretendard",
        color: palette.ink,
      }}
    >
      {/* header */}
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
        <div
          style={{
            display: "flex",
            fontSize: 16,
            fontWeight: 700,
            letterSpacing: 2,
            color: palette.ink,
          }}
        >
          eigenlyric
        </div>
        <div style={{ display: "flex", gap: 8 }}>
          <div
            style={{
              display: "flex",
              fontSize: 13,
              fontWeight: 700,
              letterSpacing: 1,
              padding: "5px 11px",
              borderRadius: 999,
              backgroundColor: "rgba(255,255,255,0.16)",
            }}
          >
            {direction}
          </div>
          <div
            style={{
              display: "flex",
              fontSize: 13,
              fontWeight: 700,
              letterSpacing: 1,
              padding: "5px 11px",
              borderRadius: 999,
              backgroundColor: "rgba(255,255,255,0.16)",
            }}
          >
            Lv.{box}
          </div>
        </div>
      </div>

      {/* hero — vertically centered in the space between header and footer */}
      <div
        style={{
          display: "flex",
          flexGrow: 1,
          flexShrink: 1,
          flexBasis: 0,
          flexDirection: "column",
          justifyContent: "center",
        }}
      >
        <div style={{ display: "flex", fontSize: 58, fontWeight: 700, lineHeight: 1.08 }}>
          {term}
        </div>
        {parts.length > 0 && (
          <div style={{ display: "flex", flexWrap: "wrap", marginTop: 18, fontSize: 20 }}>
            <span style={{ marginRight: 6, color: palette.inkSoft }}>🎵</span>
            {parts.map((p, i) => (
              <span
                key={i}
                style={{
                  color: p.hit ? palette.ink : palette.inkSoft,
                  fontWeight: p.hit ? 700 : 400,
                  marginRight: 4,
                }}
              >
                {p.text}
              </span>
            ))}
          </div>
        )}
        {gloss && (
          <div style={{ display: "flex", marginTop: 22, fontSize: 27, fontWeight: 700 }}>
            {gloss}
          </div>
        )}
        {meaning && (
          <div
            style={{
              display: "flex",
              flexDirection: "column",
              marginTop: 8,
              fontSize: 17,
              lineHeight: 1.5,
              color: palette.inkSoft,
            }}
          >
            {meaningRows(meaning).map((row, i) => (
              <div
                key={i}
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  // Rhythm: clause rows of one sentence sit tight (4px);
                  // a new sentence gets breathing room (12px).
                  marginTop: i === 0 ? 0 : row.cont ? 4 : 12,
                }}
              >
                {emphasisParts(row.text, direction === "EN").map((p, j) => (
                  <span
                    key={j}
                    style={{
                      whiteSpace: "pre-wrap",
                      ...(p.hit ? { color: palette.ink, fontWeight: 700 } : {}),
                    }}
                  >
                    {p.text}
                  </span>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* footer — factual metadata only, no artist photo/logo */}
      <div style={{ display: "flex", flexDirection: "column" }}>
        <div
          style={{
            display: "flex",
            height: 1,
            backgroundColor: "rgba(255,255,255,0.22)",
            marginBottom: 18,
          }}
        />
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-end" }}>
          <div style={{ display: "flex", flexDirection: "column" }}>
            <div style={{ display: "flex", fontSize: 19, fontWeight: 700 }}>{song}</div>
            <div style={{ display: "flex", fontSize: 14, marginTop: 2, color: palette.inkSoft }}>
              {artist}
            </div>
          </div>
          <div
            style={{
              display: "flex",
              fontSize: 13,
              fontWeight: 700,
              color: palette.inkSoft,
              letterSpacing: 0.5,
            }}
          >
            내 단어 #{mine}
          </div>
        </div>
      </div>
    </div>
  );

  const fonts = [
    { name: "Pretendard", data: bold, weight: 700 as const, style: "normal" as const },
    { name: "Pretendard", data: regular, weight: 400 as const, style: "normal" as const },
  ];

  if (format === "card") {
    return new ImageResponse(card, { width: CARD_W, height: CARD_H, fonts });
  }

  // Story canvas: the same era hue collapsed into a near-black field (Spotify
  // share-card move) so the vivid card pops forward instead of blending into
  // an equally-saturated background. A soft glow + drop shadow do the lifting;
  // no extra watermark — the card's own header logo is enough.
  return new ImageResponse(
    (
      <div
        style={{
          display: "flex",
          width: STORY_W,
          height: STORY_H,
          backgroundImage: `linear-gradient(180deg, ${palette.bgFrom}, ${palette.bgTo})`,
          alignItems: "center",
          justifyContent: "center",
          paddingTop: STORY_SAFE,
          paddingBottom: STORY_SAFE,
        }}
      >
        <div
          style={{
            display: "flex",
            position: "absolute",
            width: 900,
            height: 900,
            borderRadius: 900,
            backgroundImage: `radial-gradient(circle, ${palette.from} 0%, transparent 65%)`,
            opacity: 0.35,
          }}
        />
        <div style={{ display: "flex", boxShadow: "0 40px 90px rgba(0,0,0,0.55)", borderRadius: 28 }}>
          {card}
        </div>
      </div>
    ),
    { width: STORY_W, height: STORY_H, fonts },
  );
}
