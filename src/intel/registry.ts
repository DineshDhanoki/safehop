import type { FetchJson, Packument } from "../types.js";
import { REGISTRY } from "./http.js";

export async function getPackument(name: string, fetchJson: FetchJson): Promise<Packument | null> {
  const res = await fetchJson(REGISTRY + name.replace("/", "%2f"));
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`npm registry returned ${res.status} for ${name}`);
  const p = res.body as Partial<Packument> | null;
  const isObj = (x: unknown) => typeof x === "object" && x !== null && !Array.isArray(x);
  if (!isObj(p) || !isObj(p?.versions) || !isObj(p?.time) || !isObj(p?.["dist-tags"])) {
    throw new Error(`npm registry returned a malformed packument for ${name}`);
  }
  return p as Packument;
}
