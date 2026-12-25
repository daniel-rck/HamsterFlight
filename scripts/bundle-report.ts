// What a visitor downloads, chunk by chunk, gzipped the way the CDN serves it.
//
//   bun run build && bun run bundle:report          # the table
//   bun run build && bun run check:bundle           # the table, then the budgets
//
// Read-only over dist/. Run `bun run build` first.
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { ROOT, run } from "./lib/cli.ts";

const DIST = join(ROOT, "dist");
const ASSETS = join(DIST, "assets");
// Vite's own warning limit, from vite.config.ts. Reported, never raised.
const CHUNK_WARN_KB = 400;

/**
 * Budgets, in kB, checked only under `--check`.
 *
 * Each is the measured value plus headroom - 15% on the gzipped JS, 10% on the
 * atlas, which is already compressed and moves in bigger steps. Raising one
 * is meant to be a visible line in a diff rather than something that drifts:
 * the PR that shipped the WebGL mode makes claims about exactly these numbers,
 * and this is what stops them quietly expiring.
 *
 * Measured on the launcher commit:
 *   eager  14 264 B gzip     lazy  162 459 B gzip
 *   1x atlas 776 126 B       2x atlas 2 028 490 B
 * Re-measured after the shared scene module, interpolation and the input and
 * lifecycle hardening: eager 16.5 kB gzip. The lazy chunk shrank a little.
 * After the timeline scripts - the jump wind-up, the outcome clips, the
 * timeline sound cues, and the audio wiring in main.ts - eager 19.1 kB gzip.
 * The player itself is a lazy chunk (about 2.4 kB gzip with its URL table).
 * After the game around the game - the recorder and replay, records, the
 * results panel, the daily challenge, the ghost, achievements, the gamepad
 * and the German strings - eager 30.4 kB gzip, about 3 kB of it words. It
 * stays eager: the mode decides the seed of the very first game, and the
 * atlas download it would overlap with is the one thing the page waits on.
 * The sounds: 21 MP3s, 722 KiB, 489 of it the flight theme. The instructions
 * board and its button were 275 KiB of WebP over both densities; the opening
 * screen that replaced them is HTML, drawn with sprites from the atlas.
 * After the HUD became one bar - the pips in a row, a launch meter that
 * marks the pillow's reach, and an in-flight minimap of the powerups -
 * eager 35.4 kB gzip. It is the HUD, drawn by the Canvas2D fallback that
 * lives in the entry chunk, so it cannot be lazy; raised to 37.
 * After the richer scene - hills, the horizon glow, banded turf with tufts,
 * the speed streak, soft particles and impact dust - eager 37.1 kB gzip. All of
 * it is drawn by both backends from the shared `scene/` modules, and the
 * Canvas2D one is in the entry chunk; raised to 39.
 * Even outlines: `scripts/normalize-outlines.py` redraws every ink stroke at
 * one width, and the smooth antialiasing that leaves compresses worse than the
 * brush-stroke edges it replaced - 1x 866 -> 984 kB, 2x 2 224 -> 2 772 kB.
 * Raised to 1100 / 3050, the measured size plus 10%.
 * The typeface: Fredoka's two Latin subsets as variable woff2, 34 KiB, of
 * which a visitor fetches the 30 KiB Latin file and the rest only on demand.
 * Boot split into parts (controls, play, lifecycle) and the scene's shared
 * rules moved into scene/: eager 37.4 -> 37.8 kB gzip, the property names of
 * the new interfaces. Within 39, not raised.
 * Pixi no longer manages its own imports: its browser environment chunk -
 * events, accessibility, DOM - was fetched during `app.init()` and is not
 * now; only the filters it carried moved into the Pixi chunk (+3.8 kB). A
 * WebGL visit fetches 11.6 kB gzip less, in two fewer requests, but this
 * table still lists `browserAll`, which Pixi references and nothing loads:
 * lazy 168.7 -> 167.8 kB as counted here. Lowered to 181.
 * The dependency updates of 2026-12 took it to 181.6 kB. Raised to 183.
 * The Canvas2D backend is a chunk of its own, fetched only where WebGL is out:
 * eager 37.8 -> 33.5 kB gzip, lowered to 35. What it shares with the Pixi
 * backend is a small chunk both fetch (1.1 kB), so a WebGL visit loads 3.2 kB
 * less; the lazy table gains the backend (4.3 kB) and moves to 173.3 kB.
 * The stylesheet moved out of index.html into a file of its own, which Vite
 * minifies: 14.1 kB raw, 4.1 kB gzip, budget 5. The built HTML went from 26 kB to 12.
 * The atlas ships as lossless WebP (`scripts/encode-atlas.py`), the same
 * pixels in 61% of the bytes: 1x 984 -> 602 kB, 2x 2 772 -> 1 695 kB (588 and
 * 1 655 KiB as counted here). Lowered to 650 / 1820, the measured size plus 10%.
 */
const BUDGET_KB: {
  eager: number;
  lazy: number;
  atlas: Record<number, number>;
  audio: number;
  fonts: number;
  styles: number;
} = {
  // Every visitor pays this.
  eager: 35,
  // The WebGL backend. Lazy in the bundle, but it is the default, so every
  // visitor with WebGL pays this too.
  lazy: 183,
  // Per atlas sheet, per density: lossless WebP, measured plus 10%.
  atlas: { 1: 650, 2: 1820 },
  // Every sound, raw - MP3 does not gzip. Fetched after the first gesture.
  audio: 800,
  // The woff2 files, raw - already compressed.
  fonts: 45,
  // The stylesheet, gzipped: every visitor fetches it before the first paint.
  styles: 5,
};

interface Row {
  readonly name: string;
  readonly raw: number;
  readonly gzip: number;
  readonly lazy: boolean;
}

function kb(bytes: number): string {
  return `${(bytes / 1024).toFixed(1)} kB`;
}

/**
 * Everything index.html loads before the first frame: the module script and
 * whatever it preloads. A `<link rel="modulepreload">` chunk is downloaded by
 * every visitor just like the entry, so it belongs in the eager bucket - the
 * old single `src=` match would have filed it under lazy.
 */
function eagerChunks(html: string): Set<string> {
  const out = new Set<string>();
  for (const m of html.matchAll(/<script[^>]+src="\/assets\/([^"]+\.js)"/g))
    if (m[1]) out.add(m[1]);
  for (const m of html.matchAll(
    /<link[^>]+rel="modulepreload"[^>]+href="\/assets\/([^"]+\.js)"/g,
  )) {
    if (m[1]) out.add(m[1]);
  }
  return out;
}

async function main(): Promise<void> {
  let names: string[];
  try {
    names = (await readdir(ASSETS)).sort();
  } catch {
    throw new Error('dist/assets not found - run "bun run build" first.');
  }

  let eager = new Set<string>();
  try {
    eager = eagerChunks(await readFile(join(DIST, "index.html"), "utf8"));
  } catch {
    // No index.html: fall back to reporting every chunk as eager.
  }

  const rows: Row[] = [];
  for (const name of names.filter((item) => item.endsWith(".js"))) {
    const source = await readFile(join(ASSETS, name));
    rows.push({
      name,
      raw: source.byteLength,
      gzip: gzipSync(source, { level: 9 }).byteLength,
      lazy: eager.size > 0 && !eager.has(name),
    });
  }
  rows.sort((a, b) => b.gzip - a.gzip);

  const width = Math.max(24, ...rows.map((row) => row.name.length));
  const line = "-".repeat(width + 26);
  const head = `${"chunk".padEnd(width)}  ${"raw".padStart(10)}  ${"gzip".padStart(10)}`;

  const totals = { eager: { raw: 0, gzip: 0 }, lazy: { raw: 0, gzip: 0 } };
  for (const group of [false, true]) {
    const groupRows = rows.filter((row) => row.lazy === group);
    if (groupRows.length === 0) continue;
    console.log(
      group
        ? "\nlazy - fetched when needed: the WebGL backend (the default) or the Canvas2D one, sound, the opening screen"
        : "eager - every visitor",
    );
    console.log(head);
    console.log(line);
    const bucket = group ? totals.lazy : totals.eager;
    for (const row of groupRows) {
      bucket.raw += row.raw;
      bucket.gzip += row.gzip;
      const over = row.raw / 1024 > CHUNK_WARN_KB ? `  <- over ${CHUNK_WARN_KB} kB warn limit` : "";
      console.log(
        `${row.name.padEnd(width)}  ${kb(row.raw).padStart(10)}  ${kb(row.gzip).padStart(10)}${over}`,
      );
    }
    console.log(line);
    console.log(
      `${"subtotal".padEnd(width)}  ${kb(bucket.raw).padStart(10)}  ${kb(bucket.gzip).padStart(10)}`,
    );
  }

  if (totals.lazy.gzip > 0) {
    const factor = (totals.lazy.gzip / totals.eager.gzip).toFixed(1);
    console.log(
      `\nThe Pixi backend adds ${kb(totals.lazy.gzip)} gzip on top of a ` +
        `${kb(totals.eager.gzip)} app - ${factor}x the entire rest of the game.`,
    );
  }

  // The atlas is the largest thing a visitor downloads and is not a JS chunk,
  // so it is measured raw: a WebP is already compressed and gzip buys nothing.
  const sheets: { name: string; density: number; raw: number }[] = [];
  for (const name of names.filter((item) => /^sheet-.*\.webp$/.test(item))) {
    // Vite content-hashes the name, so the density marker is mid-string:
    // `sheet-0@2x-C3sMDfDD.webp`.
    const density = /@(\d+)x[-.]/.exec(name);
    sheets.push({
      name,
      density: density?.[1] === undefined ? 1 : Number(density[1]),
      raw: (await readFile(join(ASSETS, name))).byteLength,
    });
  }
  if (sheets.length > 0) {
    console.log("\natlas - one request, one GPU texture");
    for (const sheet of sheets) {
      console.log(`${sheet.name.padEnd(width)}  ${kb(sheet.raw).padStart(10)}`);
    }
  }

  // The sounds, likewise raw: fetched once audio is unlocked, all of them.
  let audioBytes = 0;
  for (const name of names.filter((item) => item.endsWith(".mp3"))) {
    audioBytes += (await readFile(join(ASSETS, name))).byteLength;
  }
  if (audioBytes > 0) console.log(`\naudio - fetched after the first gesture\n${kb(audioBytes)}`);

  let fontBytes = 0;
  for (const name of names.filter((item) => item.endsWith(".woff2"))) {
    fontBytes += (await readFile(join(ASSETS, name))).byteLength;
  }
  if (fontBytes > 0) console.log(`\nfonts - every subset\n${kb(fontBytes)}`);

  // Gzipped like the JS. It used to be inline in index.html, where nothing
  // counted it; as its own file every visitor still fetches it, before the
  // first paint, so it gets a line and a budget of its own.
  const styles = { raw: 0, gzip: 0 };
  for (const name of names.filter((item) => item.endsWith(".css"))) {
    const source = await readFile(join(ASSETS, name));
    styles.raw += source.byteLength;
    styles.gzip += gzipSync(source, { level: 9 }).byteLength;
  }
  if (styles.raw > 0) {
    console.log(`\nstyles - every visitor, before the first paint`);
    console.log(`${kb(styles.raw)} raw, ${kb(styles.gzip)} gzip`);
  }

  if (!process.argv.includes("--check")) return;

  const over: string[] = [];
  const budget = (what: string, bytes: number, limitKb: number): void => {
    if (bytes / 1024 > limitKb) over.push(`${what}: ${kb(bytes)} over a ${limitKb} kB budget`);
  };
  budget("eager JS (gzip)", totals.eager.gzip, BUDGET_KB.eager);
  budget("lazy JS (gzip)", totals.lazy.gzip, BUDGET_KB.lazy);
  for (const sheet of sheets) {
    const limit = BUDGET_KB.atlas[sheet.density];
    if (limit === undefined) {
      over.push(`${sheet.name}: density ${sheet.density}x has no budget - add one to BUDGET_KB`);
      continue;
    }
    budget(sheet.name, sheet.raw, limit);
  }
  budget("audio", audioBytes, BUDGET_KB.audio);
  budget("fonts", fontBytes, BUDGET_KB.fonts);
  budget("styles (gzip)", styles.gzip, BUDGET_KB.styles);

  console.log("");
  if (over.length === 0) {
    console.log("Within budget.");
    return;
  }
  for (const item of over) console.error(`  ${item}`);
  console.error(
    `\n${over.length} over budget. If the growth is intended, raise the number in ` +
      "BUDGET_KB so the increase shows up in the diff.",
  );
  process.exitCode = 1;
}

run(main);
