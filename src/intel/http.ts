import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { FetchJson } from "../types.js";

export const HTTP_TIMEOUT_MS = 10_000;
export const REGISTRY = "https://registry.npmjs.org/";
export const OSV_QUERY = "https://api.osv.dev/v1/query";

/** Live network. Throws on network errors and timeouts so callers can report "unknown". */
export const realFetchJson: FetchJson = async (url, init) => {
  const res = await fetch(url, {
    method: init?.method ?? "GET",
    body: init?.body,
    headers: { accept: "application/json", "content-type": "application/json", "user-agent": "safehop" },
    signal: AbortSignal.timeout(HTTP_TIMEOUT_MS),
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null };
};

export function fixtureName(name: string): string {
  return name.replace("/", "__");
}

/** Serves recorded responses from <dir>/registry/<name>.json and <dir>/osv/<name>@<version>.json. */
export function replayFetchJson(dir: string): FetchJson {
  const read = (path: string) =>
    existsSync(path)
      ? { status: 200, body: JSON.parse(readFileSync(path, "utf8")) as unknown }
      : { status: 404, body: null };

  return async (url, init) => {
    if (url === OSV_QUERY) {
      const q = JSON.parse(init?.body ?? "{}") as { package: { name: string }; version: string };
      const res = read(join(dir, "osv", `${fixtureName(q.package.name)}@${q.version}.json`));
      return res.status === 404 ? { status: 200, body: {} } : res;
    }
    if (url.startsWith(REGISTRY)) {
      const name = decodeURIComponent(url.slice(REGISTRY.length));
      return read(join(dir, "registry", `${fixtureName(name)}.json`));
    }
    throw new Error(`replayFetchJson: no route for ${url}`);
  };
}
