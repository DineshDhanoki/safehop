import type { FetchJson, Packument } from "../types.js";
import { REGISTRY } from "./http.js";

export async function getPackument(name: string, fetchJson: FetchJson): Promise<Packument | null> {
  const res = await fetchJson(REGISTRY + name.replace("/", "%2f"));
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`npm registry returned ${res.status} for ${name}`);
  return res.body as Packument;
}
