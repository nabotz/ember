import { isIP } from "node:net";

export const presetUrls = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  deepseek: "https://api.deepseek.com/v1",
  anthropic: "https://api.anthropic.com/v1",
} as const;

export type LlmPreset = keyof typeof presetUrls | "custom";

export interface LlmConfig {
  preset: LlmPreset;
  baseUrl: string;
  model: string;
  keyBox: string;
}

export type LlmCredentials = Omit<LlmConfig, "keyBox"> & { apiKey: string };

export function customBaseUrl(value: string): URL {
  const url = new URL(value);
  const hostname = url.hostname.replace(/\.$/u, "");
  if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash ||
    !hostname.includes(".") || isIP(hostname) || hostname.endsWith(".localhost")) {
    throw new Error("Use a public HTTPS URL for the custom provider.");
  }
  return url;
}
