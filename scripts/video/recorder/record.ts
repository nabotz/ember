// Drives the real @emberperpbot chat in Telegram Web and records it.
// Writes out/raw.webm and out/marks.json (seconds from the start of the recording).
// Usage: tsx record.ts [--dry]   (--dry: no /demo wait, for a quick selector check)
import { mkdir, readdir, rename, writeFile } from "node:fs/promises";
import { chromium, type Page } from "playwright";

const DRY = process.argv.includes("--dry");
const WHALE = "EfMwzsjP6RgvpzRB6ZN1ZWBDSLHCKm6DUgPiF3vESKne";
const QUESTION = "how much should I add to be safe?";

await mkdir("out", { recursive: true });
const ctx = await chromium.launchPersistentContext("profile", {
  headless: false,
  viewport: { width: 430, height: 900 },
  deviceScaleFactor: 2,
  recordVideo: { dir: "out/video", size: { width: 860, height: 1800 } },
});
const t0 = Date.now();
const marks: Record<string, number> = {};
const mark = (name: string) => {
  marks[name] = (Date.now() - t0) / 1000;
  console.log(`${marks[name]!.toFixed(1).padStart(6)}s ${name}`);
};
const page: Page = ctx.pages()[0] ?? (await ctx.newPage());
const pause = (ms: number) => page.waitForTimeout(ms);

const input = () => page.locator(".input-message-input:not(.input-field-input-fake)").last();
async function send(text: string) {
  since = await lastMid();
  await input().click();
  await input().fill(text);
  await page.keyboard.press("Enter");
}
const inBubbles = (text: string) => page.locator(".bubbles .bubble[data-mid]", { hasText: text }).last();
/** Highest message id currently in the chat. */
const lastMid = () =>
  page.evaluate(() => Math.max(0, ...[...document.querySelectorAll(".bubbles .bubble[data-mid]")].map((b) => Number(b.getAttribute("data-mid")) || 0)));
let since = 0;
/** Wait for a message containing `text` that is newer than the last send(). Edited messages keep their id, so pass fresh=false for in-place edits. */
async function waitFor(text: string, timeout = 30_000, fresh = true) {
  await page.waitForFunction(
    ([t, min]) =>
      [...document.querySelectorAll(".bubbles .bubble[data-mid]")].some(
        (b) => (b.textContent ?? "").includes(t as string) && Number(b.getAttribute("data-mid")) > (min as number),
      ),
    [text, fresh ? since : 0] as const,
    { timeout },
  );
}
/** Tap an inline button, optionally only inside the newest bubble containing `within`. */
async function tap(label: string, within?: string) {
  const scope = within ? inBubbles(within) : page;
  const button = scope.locator(".reply-markup-button", { hasText: label }).last();
  await button.waitFor({ state: "visible", timeout: 30_000 });
  await button.click();
}
/** Keep the newest message in view, like a person scrolling down. */
async function toBottom() {
  await page.evaluate(() => {
    const el = document.querySelector(".bubbles .scrollable-y") as HTMLElement | null;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  });
}
/** Wait while keeping the view pinned to the newest message. */
async function hold(ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await toBottom();
    await page.waitForTimeout(Math.min(1500, end - Date.now()));
  }
}

try {
  await page.goto("https://web.telegram.org/k/#@emberperpbot");
  await input().waitFor({ state: "visible", timeout: 60_000 });
  await pause(2500);

  mark("02-radar.start");
  await send("/radar");
  await waitFor("Ember · Radar", 60_000);
  await hold(3500);
  mark("02-radar.end");

  mark("03-card.start");
  await tap("Watch #1", "Ember · Radar");
  await waitFor("Radar #1", 30_000);
  await hold(6000);
  mark("03-card.end");

  mark("04-stress.start");
  await tap("Stress", "Radar #1");
  await waitFor("Stress test", 60_000, false);
  await hold(6000);
  mark("04-stress.end");
  await tap("Overview", "Radar #1");
  await hold(1500);

  mark("05-demo.start");
  await send("/demo");
  await hold(DRY ? 8000 : 190_000);
  mark("05-demo.end");

  mark("06-paste.start");
  await send(WHALE);
  await waitFor("Watch EfMw", 30_000);
  await hold(1500);
  await tap("Watch", "Watch EfMw");
  await waitFor("EfMw…SKne", 45_000);
  await hold(5000);
  await tap("Funding", "EfMw…SKne");
  await waitFor("Funding", 30_000, false);
  await hold(4500);
  mark("06-paste.end");

  mark("07-rates.start");
  await send("/rates");
  await waitFor("APR", 30_000);
  await hold(3500);
  mark("07-rates.end");

  mark("08-qa.start");
  await send(QUESTION);
  await waitFor("Q&A", 30_000);
  await hold(6000);
  mark("08-qa.end");
} catch (err) {
  console.error("STEP FAILED:", (err as Error).message);
  await page.screenshot({ path: "out/failed.png" });
  process.exitCode = 1;
} finally {
  await writeFile("out/marks.json", JSON.stringify(marks, null, 2));
  const video = page.video();
  await ctx.close();
  const path = video ? await video.path() : (await readdir("out/video")).map((f) => `out/video/${f}`)[0];
  if (path) await rename(path, "out/raw.webm");
  console.log("RECORDING_DONE");
}
