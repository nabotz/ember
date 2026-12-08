// 1) Unwatch everything in the bot chat (not recorded) so /start shows the new-user screen.
// 2) Record: /start -> onboarding -> tap "Liquidation radar" -> radar list.
// Writes out-start/raw.webm and out-start/marks.json.
import { mkdir, rename, writeFile } from "node:fs/promises";
import { chromium, type BrowserContext, type Page } from "playwright";

const CHAT = "https://web.telegram.org/k/#@emberperpbot";
const input = (page: Page) => page.locator(".input-message-input:not(.input-field-input-fake)").last();
const lastMid = (page: Page) =>
  page.evaluate(() => Math.max(0, ...[...document.querySelectorAll(".bubbles .bubble[data-mid]")].map((b) => Number(b.getAttribute("data-mid")) || 0)));
async function send(page: Page, text: string) {
  const since = await lastMid(page);
  await input(page).click();
  await input(page).fill(text);
  await page.keyboard.press("Enter");
  return since;
}
async function waitNew(page: Page, text: string, since: number, timeout = 45_000) {
  await page.waitForFunction(
    ([t, min]) =>
      [...document.querySelectorAll(".bubbles .bubble[data-mid]")].some(
        (b) => (b.textContent ?? "").includes(t as string) && Number(b.getAttribute("data-mid")) > (min as number),
      ),
    [text, since] as const,
    { timeout },
  );
}
async function toBottom(page: Page) {
  await page.evaluate(() => {
    const el = document.querySelector(".bubbles .scrollable-y") as HTMLElement | null;
    if (el) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  });
}
async function hold(page: Page, ms: number) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    await toBottom(page);
    await page.waitForTimeout(Math.min(1500, end - Date.now()));
  }
}
async function open(record: boolean): Promise<[BrowserContext, Page]> {
  const ctx = await chromium.launchPersistentContext("profile", {
    headless: false,
    viewport: { width: 430, height: 900 },
    deviceScaleFactor: 2,
    ...(record ? { recordVideo: { dir: "out-start/video", size: { width: 860, height: 1800 } } } : {}),
  });
  const page = ctx.pages()[0] ?? (await ctx.newPage());
  await page.goto(CHAT);
  await input(page).waitFor({ state: "visible", timeout: 60_000 });
  await page.waitForTimeout(2500);
  return [ctx, page];
}

// 1) Cleanup, unrecorded.
{
  const [ctx, page] = await open(false);
  const since = await send(page, "/wallets");
  await waitNew(page, "Wallets", since);
  await hold(page, 1500);
  for (let i = 0; i < 20; i++) {
    const remove = page.locator(".bubbles .bubble[data-mid]", { hasText: "Wallets" }).last().locator(".reply-markup-button", { hasText: "Remove" });
    if ((await remove.count()) === 0) break;
    await remove.first().click();
    await page.waitForTimeout(2000);
  }
  console.log("unwatched all");
  await ctx.close();
}

// 2) The clip.
await mkdir("out-start", { recursive: true });
const [ctx, page] = await open(true);
const t0 = Date.now() - 2500; // open() already waited 2.5s after the video started
const marks: Record<string, number> = {};
const mark = (name: string) => {
  marks[name] = (Date.now() - t0) / 1000;
  console.log(`${marks[name]!.toFixed(1).padStart(6)}s ${name}`);
};
try {
  mark("01-intro.start");
  const since = await send(page, "/start");
  await waitNew(page, "Paste a wallet address", since);
  await hold(page, 4500);
  mark("01-intro.end");

  mark("02-radar.start");
  const before = await lastMid(page);
  await page.locator(".reply-markup-button", { hasText: "Liquidation radar" }).last().click();
  await waitNew(page, "Ember · Radar", before, 60_000);
  await hold(page, 4500);
  mark("02-radar.end");
} catch (err) {
  console.error("STEP FAILED:", (err as Error).message);
  await page.screenshot({ path: "out-start/failed.png" });
  process.exitCode = 1;
} finally {
  await writeFile("out-start/marks.json", JSON.stringify(marks, null, 2));
  const video = page.video();
  await ctx.close();
  if (video) await rename(await video.path(), "out-start/raw.webm");
  console.log("START_CLIP_DONE");
}
