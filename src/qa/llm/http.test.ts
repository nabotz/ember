import { lookup, type LookupAddress } from "node:dns";
import { request, type RequestOptions } from "node:https";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { beforeEach, expect, it, vi } from "vitest";
import { postJson } from "./http.js";
import type { LlmCredentials } from "./config.js";

vi.mock("node:dns", () => ({ lookup: vi.fn() }));
vi.mock("node:https", () => ({ request: vi.fn() }));

const config: LlmCredentials = {
  preset: "custom", baseUrl: "https://provider.example/v1", model: "test-model", apiKey: "test-key",
};
const connections: LookupAddress[] = [];

beforeEach(() => {
  vi.resetAllMocks();
  connections.length = 0;
  vi.mocked(request).mockImplementation((url, options, callback?: unknown) => {
    const req = new EventEmitter();
    const { lookup } = options as RequestOptions;
    return Object.assign(req, {
      end() {
        lookup!(new URL(String(url)).hostname, { all: true }, (error, addresses) => {
          if (error) {
            req.emit("error", error);
            return;
          }
          connections.push(...addresses as LookupAddress[]);
          const respond = callback as (message: Readable & { statusCode: number }) => void;
          respond(Object.assign(Readable.from([Buffer.from('{"ok":true}')]), { statusCode: 200 }));
        });
      },
    }) as ReturnType<typeof request>;
  });
});

function resolveTo(addresses: LookupAddress[]) {
  vi.mocked(lookup).mockImplementation((_hostname, _options, callback?: unknown) => {
    (callback as (error: null, addresses: LookupAddress[]) => void)(null, addresses);
  });
}

it("pins the custom HTTPS connection to public DNS results", async () => {
  const publicAddress = { address: "8.8.8.8", family: 4 };
  resolveTo([{ address: "127.0.0.1", family: 4 }, publicAddress, { address: "::ffff:10.0.0.1", family: 6 }]);
  await expect(postJson(config, "chat/completions", {}, {})).resolves.toEqual({ ok: true });
  expect(connections).toEqual([publicAddress]);
});

it("blocks custom providers with private DNS results or literal IPs", async () => {
  resolveTo([{ address: "169.254.169.254", family: 4 }]);
  await expect(postJson(config, "chat/completions", {}, {})).rejects.toThrow("public IP");
  await expect(postJson({ ...config, baseUrl: "https://127.0.0.1" }, "chat/completions", {}, {}))
    .rejects.toThrow("public HTTPS");
  expect(request).toHaveBeenCalledOnce();
  expect(connections).toEqual([]);
});
