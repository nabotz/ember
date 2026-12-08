# Recorder

Drives the real @emberperpbot chat in Telegram Web with Playwright and records it, writing
step marks so `scripts/video/build.ts` can cut each segment precisely.

Run from a scratch folder that has `playwright` and `tsx` installed (`"type": "module"`):

1. `tsx login.ts`: one-time QR login; the session is kept in `./profile`.
2. `tsx record.ts`: radar → card → stress → /demo (3 min) → paste a wallet → funding → /rates → a question.
3. `tsx start.ts`: unwatches the chat's wallets, then records /start → onboarding → radar.

Then: `tsx scripts/video/cuts-from-marks.ts` (or build `video/cuts.json` from both mark files),
`powershell -File scripts/video/voiceover.ps1`, `tsx scripts/video/cards.ts`, `tsx scripts/video/build.ts`.
On a display scaled to 125%, recordings carry a grey margin; set `crop` (e.g. `538:1124:0:0`) on those cuts.
