import { InlineKeyboard, type Api } from "grammy";
import type { DigestSink } from "../core/ports.js";
import { formatDigest } from "./format.js";

const PAGE_SIZE = 4;

export function createDigestSink(api: Api): DigestSink {
  return {
    async sendDigest(digest) {
      const keyboard = new InlineKeyboard().text("Positions", "home:positions");
      const walletCount = digest.wallets.length;
      const total = Math.max(1, walletCount + digest.failed.length);
      for (let start = 0; start < total; start += PAGE_SIZE) {
        const end = start + PAGE_SIZE;
        const page = {
          ...digest,
          wallets: digest.wallets.slice(start, end),
          failed: digest.failed.slice(Math.max(0, start - walletCount), Math.max(0, end - walletCount)),
        };
        await api.sendMessage(digest.chatId, formatDigest(page), { parse_mode: "HTML", reply_markup: keyboard });
      }
    },
  };
}
