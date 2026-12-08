// One-time Telegram Web login (QR scan from the phone). The session is kept in ./profile.
import { chromium } from "playwright";

const ctx = await chromium.launchPersistentContext("profile", {
  headless: false,
  viewport: { width: 430, height: 900 },
  deviceScaleFactor: 2,
});
const page = ctx.pages()[0] ?? (await ctx.newPage());
await page.goto("https://web.telegram.org/k/");
console.log("WAITING_FOR_QR_SCAN");
await page.waitForSelector(".chatlist-chat", { timeout: 15 * 60_000 });
console.log("LOGGED_IN");
await page.waitForTimeout(3000);
await page.screenshot({ path: "login-done.png" });
await ctx.close();
