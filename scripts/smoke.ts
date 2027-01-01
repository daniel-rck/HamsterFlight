// Does the game actually come up and draw, on both backends?
//
//   bun run build && bun run smoke
//
// This exists because of a bug the rest of the suite structurally cannot see.
// The scene shader did not link on its first build - `uInputSize` was declared
// at a different precision in the vertex and fragment stages - and neither the
// typecheck nor a single unit test had anything to say about it, because the
// failure happens inside a GPU driver at run time. It was found by opening the
// page. This opens the page.
//
// Both backends, because they put the same scene down in different ways and
// Canvas2D is what a machine without WebGL falls back to.
import { setTimeout as sleep } from "node:timers/promises";
import type { Browser, Page } from "playwright";
import { intEnv, run } from "./lib/cli.ts";
import { playOneShot, waitForBoot, watchRequests, withPreview } from "./lib/preview.ts";

const PORT = intEnv("PORT", 4174);
const SEED = intEnv("SEED", 12345);
const COMBINATIONS = [{ renderer: "pixi" }, { renderer: "canvas2d" }] as const;

/**
 * How many distinct colours the stage is showing.
 *
 * The liveness test, and deliberately the weakest claim that still means
 * something: a page that boots, throws nothing and renders a flat void would
 * pass a pure "no errors" smoke test. Asking for a specific colour at a
 * specific place would be the other failure mode - colour probing produced
 * three false positives while the effects layer was being built - so this only
 * ever asks whether *anything* was drawn.
 *
 * The pixels come from a screenshot rather than from the canvas directly.
 * Reading a WebGL canvas with `drawImage` outside its own rendering frame
 * returns a cleared buffer, because Pixi - rightly - does not pay for
 * `preserveDrawingBuffer`; the first version of this check read one colour off
 * both Pixi runs and passed both Canvas2D ones. A screenshot goes through the
 * compositor, so it sees what a person sees, on either backend.
 */
async function distinctColours(page: Page): Promise<number> {
  const shot = await page.locator("#stage").screenshot({ type: "png" });
  return page.evaluate(
    async (source: string) => {
      const image = new Image();
      image.src = source;
      await image.decode();
      const scaled = document.createElement("canvas");
      scaled.width = 40;
      scaled.height = 30;
      const ctx = scaled.getContext("2d");
      if (ctx === null) return 0;
      ctx.drawImage(image, 0, 0, scaled.width, scaled.height);
      const { data } = ctx.getImageData(0, 0, scaled.width, scaled.height);
      const seen = new Set<number>();
      for (let i = 0; i < data.length; i += 4) {
        seen.add(((data[i] ?? 0) << 16) | ((data[i + 1] ?? 0) << 8) | (data[i + 2] ?? 0));
      }
      return seen.size;
    },
    `data:image/png;base64,${shot.toString("base64")}`,
  );
}

/** Enough that a sky gradient alone would clear it, far short of a real frame. */
const MIN_COLOURS = 8;
/** `src/assets/sounds/` - every one is fetched once audio is unlocked. */
const SOUND_COUNT = 21;

/**
 * What the page looks like right now, for a failure whose cause is not in its
 * own message. Guarded, because the usual reason to be asking is that the page
 * is no longer answering at all.
 */
async function describe(page: Page): Promise<string> {
  try {
    return await page.evaluate(() => {
      const stage = document.querySelector("#stage");
      const box = stage?.getBoundingClientRect();
      return (
        `url=${location.href} title=${document.title || "(none)"} ` +
        `stage=${stage === null ? "missing" : `${box?.width}x${box?.height}`} ` +
        `body=${document.body.innerHTML.replace(/\s+/g, " ").slice(0, 200)}`
      );
    });
  } catch (error) {
    return `could not describe the page: ${String(error).split("\n")[0]}`;
  }
}

interface Result {
  readonly label: string;
  readonly failures: readonly string[];
  readonly frames?: number;
  readonly colours?: number;
  readonly version?: string;
  /** Printed in place of the frame and colour counts. */
  readonly note?: string;
}

async function check(
  browser: Browser,
  origin: string,
  { renderer }: (typeof COMBINATIONS)[number],
): Promise<Result> {
  const label = renderer;
  const failures: string[] = [];
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });

  // Both channels: an unhandled throw and a logged error are different events,
  // and a failed shader link surfaces as the second one.
  page.on("pageerror", (error) => failures.push(`uncaught: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(`console.error: ${message.text()}`);
  });
  // A crashed renderer process takes the DOM with it, so everything after it
  // fails as "element not found" and blames the wrong thing.
  page.on("crash", () => failures.push("the tab crashed"));
  // A chunk or the atlas answering 404 is exactly the failure this exists for.
  watchRequests(page, failures);

  try {
    // `?profile` is what publishes the frame counter on window.
    const response = await page.goto(`${origin}/?seed=${SEED}&profile&renderer=${renderer}`, {
      waitUntil: "load",
    });
    // Checked explicitly, because a 404 page is a perfectly valid page: it
    // loads, it has no `#boot` to wait for, and everything after this would
    // fail somewhere far away from the cause.
    const status = response?.status() ?? 0;
    if (status !== 200) throw new Error(`the page answered ${status}`);
    await waitForBoot(page);
  } catch (error) {
    failures.push(
      `never finished booting: ${error instanceof Error ? error.message : String(error)}`,
    );
    await page.close();
    return { label, failures };
  }

  // Everything past the boot is wrapped: one combination falling over should be
  // a reported failure, not an exception that abandons the other three.
  let frames = 0;
  let colours = 0;
  let version = "";
  try {
    await playOneShot(page);
    // The page renders on demand rather than every animation frame, so give the
    // last of the shot's frames a moment to land before reading the counter.
    await sleep(200);

    frames = await page.evaluate(() => window.__hamsterProfile?.framesSeen ?? 0);
    if (frames === 0) failures.push("booted and played a shot but drew no frames");

    colours = await distinctColours(page);
    if (colours < MIN_COLOURS) {
      failures.push(`canvas has ${colours} distinct colour(s) - nothing was drawn`);
    }

    // The build stamp is substituted at build time, so an empty slot means the
    // define never fired - and the deployed page could not be identified.
    version = await page.evaluate(() => document.querySelector("#version")?.textContent ?? "");
    if (version.trim() === "") failures.push("the build stamp is empty");
  } catch (error) {
    failures.push(String(error).split("\n")[0] ?? String(error));
    failures.push(await describe(page));
  }

  await page.close();
  return { label, failures, frames, colours, version };
}

/**
 * What a first visit sees: the opening screen, which the `?profile` runs
 * above skip. Its typeface has to load and its sprite pictures have to show,
 * Play has to take it away, and that click - the first gesture - has to fetch
 * every sound without a failure.
 */
async function checkFirstVisit(browser: Browser, origin: string): Promise<Result> {
  const label = "first visit";
  const failures: string[] = [];
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  page.on("pageerror", (error) => failures.push(`uncaught: ${error.message}`));
  page.on("console", (message) => {
    if (message.type() === "error") failures.push(`console.error: ${message.text()}`);
  });
  watchRequests(page, failures);
  let sounds = 0;
  page.on("response", (response) => {
    if (response.url().endsWith(".mp3") && response.ok()) sounds++;
  });

  try {
    await page.goto(`${origin}/?seed=${SEED}`, { waitUntil: "load" });
    await waitForBoot(page);
    await page.waitForSelector("#intro:not([hidden])", { timeout: 10_000 });
    // The typeface is what the HUD and the screen are set in; a CSP without
    // font-src would quietly fall back to the system face.
    const font = await page.evaluate(async () => {
      await document.fonts.ready;
      return document.fonts.check('600 16px "Fredoka"');
    });
    if (!font) failures.push("the Fredoka face did not load");
    // The pictures are cut from the atlas into canvases: a blank one means
    // the cut went wrong, which no error would report.
    await sleep(300);
    const painted = await page.$$eval("#intro canvas", (canvases) =>
      canvases
        .filter((c) => (c as HTMLCanvasElement).offsetParent !== null)
        .map((c) => {
          const canvas = c as HTMLCanvasElement;
          const ctx = canvas.getContext("2d");
          if (ctx === null || canvas.width === 0) return 0;
          const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
          let n = 0;
          for (let i = 3; i < data.length; i += 4) if ((data[i] ?? 0) > 16) n++;
          return n;
        }),
    );
    if (painted.length === 0 || painted.some((n) => n < 50)) {
      failures.push(`an opening-screen picture is blank: ${painted.join(", ")}`);
    }
    await page.click("#tab-items");
    const items = await page.$$eval("#intro-items li", (lis) => lis.length);
    if (items !== 6) failures.push(`the items tab lists ${items} items, not 6`);
    await page.click("#intro-play");
    await page.waitForSelector("#intro", { state: "hidden", timeout: 5_000 });
    for (let waited = 0; sounds < SOUND_COUNT && waited < 15_000; waited += 250) {
      await sleep(250);
    }
    if (sounds < SOUND_COUNT) failures.push(`only ${sounds} of ${SOUND_COUNT} sounds loaded`);
  } catch (error) {
    failures.push(String(error).split("\n")[0] ?? String(error));
    failures.push(await describe(page));
  }
  await page.close();
  return { label, failures, note: `opening screen, then ${sounds} sounds` };
}

/**
 * The keyboard and the finger, which the runs above never use: `I` opens the
 * help as a dialog and Esc closes it without also pausing the game (both
 * listen to the same key); and on a phone held sideways the opening screen
 * says "tap" and the corner buttons are big enough to hit.
 */
async function checkHelpAndTouch(browser: Browser, origin: string): Promise<Result> {
  const label = "help and touch";
  const failures: string[] = [];
  const watch = (page: Page): void => {
    page.on("pageerror", (error) => failures.push(`uncaught: ${error.message}`));
    page.on("console", (message) => {
      if (message.type() === "error") failures.push(`console.error: ${message.text()}`);
    });
    watchRequests(page, failures);
  };

  const desk = await browser.newPage({ viewport: { width: 900, height: 600 } });
  watch(desk);
  try {
    await desk.goto(`${origin}/?seed=${SEED}&instructions=0&lang=en`, { waitUntil: "load" });
    await waitForBoot(desk);
    await desk.keyboard.press("i");
    await desk.waitForSelector("#about:not([hidden])", { timeout: 2_000 });
    const dialog = await desk.evaluate(() => {
      const about = document.querySelector("#about");
      return {
        modal: about?.getAttribute("aria-modal") === "true",
        focused: about?.contains(document.activeElement) ?? false,
      };
    });
    if (!dialog.modal) failures.push("the help is not an aria-modal dialog");
    if (!dialog.focused) failures.push("opening the help did not move focus into it");
    // Space scrolls the help. It used to start a jump behind it, which opening
    // the help again pauses - nothing on the pad does.
    await desk.keyboard.press("Space");
    await sleep(200);
    await desk.keyboard.press("Escape");
    await desk.waitForSelector("#about", { state: "hidden", timeout: 2_000 });
    await desk.keyboard.press("i");
    await sleep(200);
    const jumped = await desk.evaluate(
      () => document.querySelector<HTMLElement>("#pause")?.dataset["paused"] === "true",
    );
    if (jumped) failures.push("Space in the help played the game behind it");
    await desk.keyboard.press("Escape");
    await desk.waitForSelector("#about", { state: "hidden", timeout: 2_000 });
    // Two ticks for a leaked Esc to have reached the simulation.
    await sleep(200);
    const paused = await desk.evaluate(
      () => document.querySelector<HTMLElement>("#pause")?.dataset["paused"] === "true",
    );
    if (paused) failures.push("Esc closed the help and paused the game as well");
  } catch (error) {
    failures.push(String(error).split("\n")[0] ?? String(error));
    failures.push(await describe(desk));
  }
  await desk.close();

  const phone = await browser.newContext({
    viewport: { width: 844, height: 390 },
    hasTouch: true,
    isMobile: true,
  });
  const page = await phone.newPage();
  watch(page);
  try {
    await page.goto(`${origin}/?seed=${SEED}&lang=en`, { waitUntil: "load" });
    await waitForBoot(page);
    await page.waitForSelector("#intro:not([hidden])", { timeout: 10_000 });
    const steps = (await page.textContent("#intro-steps")) ?? "";
    if (!/tap/i.test(steps) || /click/i.test(steps)) {
      failures.push(`a phone is told: ${steps.slice(0, 80)}`);
    }
    await page.tap("#intro-play");
    await page.waitForSelector("#intro", { state: "hidden", timeout: 5_000 });
    const size = await page.locator("#pause").boundingBox();
    if (size === null || size.width < 44 || size.height < 44) {
      failures.push(`the pause button is ${size?.width ?? 0} px on a touch screen`);
    }
  } catch (error) {
    failures.push(String(error).split("\n")[0] ?? String(error));
    failures.push(await describe(page));
  }
  await phone.close();
  return { label, failures, note: "I, Esc, tap and 44 px" };
}

async function main(): Promise<void> {
  const results = await withPreview(PORT, async (browser, origin) => {
    const out: Result[] = [];
    for (const combination of COMBINATIONS) {
      process.stderr.write(`checking ${combination.renderer}...\n`);
      out.push(await check(browser, origin, combination));
    }
    process.stderr.write("checking the first visit...\n");
    out.push(await checkFirstVisit(browser, origin));
    process.stderr.write("checking help and touch...\n");
    out.push(await checkHelpAndTouch(browser, origin));
    return out;
  });

  console.log(`\nbuild ${results.find((result) => result.version)?.version ?? "(none)"}`);
  for (const result of results) {
    const ok = result.failures.length === 0;
    console.log(
      `${ok ? "ok  " : "FAIL"}  ${result.label.padEnd(20)}` +
        (ok ? (result.note ?? `${result.frames} frames, ${result.colours} colours`) : ""),
    );
    for (const failure of result.failures) console.error(`        ${failure}`);
  }

  const failed = results.filter((result) => result.failures.length > 0);
  if (failed.length > 0) {
    console.error(`\n${failed.length} of ${results.length} combinations failed.`);
    process.exitCode = 1;
  }
}

run(main);
