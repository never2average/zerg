// The object store: session transcripts, addressed as s3://bucket/key.
// Bun's built-in S3 client, so it works with anything that speaks S3: Supabase
// Storage (S3_ENDPOINT=https://<project>.supabase.co/storage/v1/s3), MinIO, AWS.
import { S3Client } from "bun";

const clients = new Map<string, S3Client>();

/** The bucket new objects go to: ZERG_OBJECT_STORE_URL without a trailing slash. */
export function storeBase(): string {
  const base = (process.env.ZERG_OBJECT_STORE_URL ?? "").replace(/\/+$/, "");
  if (!base) throw new Error("ZERG_OBJECT_STORE_URL is not set");
  if (!/^s3:\/\/[^/]+/.test(base)) throw new Error("ZERG_OBJECT_STORE_URL must look like s3://bucket");
  return base;
}

function locate(uri: string): { client: S3Client; key: string } {
  const m = /^s3:\/\/([^/]+)\/(.+)$/.exec(uri);
  if (!m) throw new Error(`not an object address: ${uri}`);
  const bucket = m[1]!;
  const { S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY } = process.env;
  if (!S3_ACCESS_KEY_ID || !S3_SECRET_ACCESS_KEY) throw new Error("S3_ACCESS_KEY_ID and S3_SECRET_ACCESS_KEY are not set");
  // one client per store and bucket: if the settings change, the old client is not reused
  const id = [S3_ENDPOINT, S3_REGION, S3_ACCESS_KEY_ID, bucket].join(" ");
  let client = clients.get(id);
  if (!client) {
    // path-style addressing (endpoint/bucket/key), which is what Supabase Storage and MinIO serve
    client = new S3Client({
      bucket,
      endpoint: S3_ENDPOINT || undefined,
      region: S3_REGION || "us-east-1",
      accessKeyId: S3_ACCESS_KEY_ID,
      secretAccessKey: S3_SECRET_ACCESS_KEY,
      virtualHostedStyle: false,
    });
    clients.set(id, client);
  }
  return { client, key: m[2]! };
}

export async function putObject(uri: string, body: string, type = "application/x-ndjson"): Promise<void> {
  const { client, key } = locate(uri);
  await client.write(key, body, { type });
}

export async function getObject(uri: string): Promise<string> {
  const { client, key } = locate(uri);
  return client.file(key).text();
}

export async function deleteObject(uri: string): Promise<void> {
  const { client, key } = locate(uri);
  await client.delete(key);
}

/** Addresses of every object under a prefix, in key order. */
export async function listObjects(prefix: string): Promise<string[]> {
  const { client, key } = locate(prefix);
  const bucket = prefix.slice(0, prefix.length - key.length);
  const out: string[] = [];
  let startAfter: string | undefined;
  for (;;) {
    const page = await client.list({ prefix: key, startAfter, maxKeys: 1000 });
    const keys = (page.contents ?? []).map((o) => o.key);
    out.push(...keys.map((k) => bucket + k));
    if (!page.isTruncated || !keys.length) return out;
    startAfter = keys.at(-1);
  }
}
