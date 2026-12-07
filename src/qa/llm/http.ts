import { lookup } from "node:dns";
import { request } from "node:https";
import { BlockList } from "node:net";
import { customBaseUrl, presetUrls, type LlmCredentials } from "./config.js";

export type Fetch = typeof fetch;

export class ProviderError extends Error {
  constructor(readonly status: number) {
    super(`LLM provider returned HTTP ${status}.`);
  }

  get rejectedKey(): boolean {
    return this.status === 401 || this.status === 403;
  }
}

const localAddresses = new BlockList();
localAddresses.addSubnet("0.0.0.0", 8);
localAddresses.addSubnet("10.0.0.0", 8);
localAddresses.addSubnet("100.64.0.0", 10);
localAddresses.addSubnet("127.0.0.0", 8);
localAddresses.addSubnet("169.254.0.0", 16);
localAddresses.addSubnet("172.16.0.0", 12);
localAddresses.addSubnet("192.0.0.0", 24);
localAddresses.addSubnet("192.0.2.0", 24);
localAddresses.addSubnet("192.88.99.0", 24);
localAddresses.addSubnet("192.168.0.0", 16);
localAddresses.addSubnet("198.18.0.0", 15);
localAddresses.addSubnet("198.51.100.0", 24);
localAddresses.addSubnet("203.0.113.0", 24);
localAddresses.addSubnet("224.0.0.0", 3);

const publicIpv6 = new BlockList();
publicIpv6.addSubnet("2000::", 3, "ipv6");
localAddresses.addSubnet("2001::", 23, "ipv6");
localAddresses.addSubnet("2001:db8::", 32, "ipv6");
localAddresses.addSubnet("2002::", 16, "ipv6");
localAddresses.addSubnet("3fff::", 20, "ipv6");

// Resolve at connect time so custom endpoints cannot switch to a private address after validation.
function postCustom(url: URL, headers: Record<string, string>, body: string, signal: AbortSignal) {
  return new Promise<Response>((resolve, reject) => {
    const req = request(url, {
      method: "POST", headers: { ...headers, "content-length": String(Buffer.byteLength(body)) }, signal,
      agent: false,
      lookup(hostname, options, callback) {
        lookup(hostname, { all: true }, (error, addresses) => {
          if (error) return callback(error, "", 0);
          const targets = addresses.filter(({ address, family }) => family === 4
            ? !localAddresses.check(address)
            : publicIpv6.check(address, "ipv6") && !localAddresses.check(address, "ipv6"));
          const target = targets[0];
          if (!target) return callback(new Error("The provider must resolve to a public IP address."), "", 0);
          if (options.all) callback(null, targets);
          else callback(null, target.address, target.family);
        });
      },
    }, async (res) => {
      const status = res.statusCode ?? 502;
      if (status < 200 || status >= 300) {
        reject(new ProviderError(status));
        res.destroy();
        return;
      }
      try {
        const chunks: Buffer[] = [];
        let size = 0;
        for await (const chunk of res as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > 1_048_576) throw new Error("The provider response was too large.");
          chunks.push(chunk);
        }
        resolve(new Response(Buffer.concat(chunks), { status }));
      } catch (error) {
        reject(error);
      }
    });
    req.on("error", reject);
    req.end(body);
  });
}

export async function postJson(
  config: LlmCredentials,
  path: string,
  authHeaders: Record<string, string>,
  payload: unknown,
  fetchImpl?: Fetch,
): Promise<unknown> {
  const { preset, baseUrl } = config;
  const custom = preset === "custom";
  const base = custom ? customBaseUrl(baseUrl).href : presetUrls[preset];
  const url = new URL(`${base.replace(/\/+$/u, "")}/${path}`);
  const headers = { "content-type": "application/json", ...authHeaders };
  const body = JSON.stringify(payload);
  const signal = AbortSignal.timeout(30_000);
  const response = custom && !fetchImpl
    ? await postCustom(url, headers, body, signal)
    : await (fetchImpl ?? fetch)(url.href, { method: "POST", headers, body, signal, redirect: "error" });
  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw new ProviderError(response.status);
  }
  return response.json();
}
