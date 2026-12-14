import { promisify } from "node:util";
import { gzip } from "node:zlib";

const compress = promisify(gzip);
const MAX_CACHE = 2 * 1024 * 1024;
const cache = new Map<string, Buffer>();
const pending = new Map<string, Promise<Buffer>>();
let cached = 0;

// Only compress static public content. Never buffer the event stream or user data.
export async function staticAsset(req: Request, path: string, cacheControl: string, type?: string): Promise<Response> {
  const file = Bun.file(path);
  const headers = new Headers({ "content-type": type ?? file.type, "cache-control": cacheControl, vary: "Accept-Encoding" });
  const accepts = req.headers.get("accept-encoding")?.split(",").some((part) => {
    const [encoding, weight] = part.trim().toLowerCase().split(/\s*;\s*q\s*=\s*/);
    return encoding === "gzip" && (weight === undefined || Number(weight) > 0);
  });
  const size = file.size;
  if (!accepts || req.headers.has("range") || size < 1024 || size > MAX_CACHE || !/\.(?:m?js|css|geojson)$/.test(path)) {
    return new Response(file, { headers });
  }
  headers.set("content-encoding", "gzip");
  if (req.method === "HEAD") return new Response(null, { headers });
  const key = `${path}:${file.lastModified}:${size}`;
  const hit = cache.get(key);
  if (hit) return new Response(hit, { headers });
  // Concurrent viewers share one compression job for a cold asset.
  let job = pending.get(key);
  if (!job) {
    job = file.bytes().then((bytes) => compress(bytes)).then((body) => {
      if (body.length <= MAX_CACHE) {
        if (cached + body.length > MAX_CACHE) {
          cache.clear();
          cached = 0;
        }
        cache.set(key, body);
        cached += body.length;
      }
      return body;
    }).finally(() => pending.delete(key));
    pending.set(key, job);
  }
  return new Response(await job, { headers });
}
