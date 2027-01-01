import { openB2Bucket } from "@/lib/storage/b2-bucket";
import type { B2Config } from "@/lib/storage/b2-types";
import { domainOfMailKey, isDenied } from "@/lib/storage/cartorio-buckets";

/** What the shared bucket may hold: nothing here comes from a message or a person. */
const SYSTEM_PREFIXES = ["config/", "healthcheck/", "relay-seen/", "sns-seen/"];

/**
 * `env.BUCKET` with one bucket per Cartório. The domain in the key picks the
 * bucket. A key without a domain is accepted only for the system objects above; anything
 * else, such as a database backup with every Cartório in it, is refused.
 */
export function openCartorioBuckets(config: B2Config, byDomain: Map<string, string>): R2Bucket {
	if ([...byDomain.values()].includes(config.bucket)) throw new Error("S3_CARTORIO_BUCKETS names the system bucket. Each Cartório needs its own.");
	const open = new Map<string, R2Bucket>();
	const bucketNamed = (name: string) => {
		const existing = open.get(name);
		if (existing) return existing;
		const bucket = openB2Bucket({ ...config, bucket: name });
		open.set(name, bucket);
		return bucket;
	};
	const bucketFor = (key: string): R2Bucket => {
		const domain = domainOfMailKey(key);
		const name = domain ? byDomain.get(domain) : SYSTEM_PREFIXES.some((prefix) => key.startsWith(prefix)) ? config.bucket : undefined;
		if (!name) throw new Error("This object has no Cartório bucket.");
		return bucketNamed(name);
	};
	const router = {
		get: async (key: string, options?: R2GetOptions) => bucketFor(key).get(key, options),
		head: async (key: string) => bucketFor(key).head(key),
		put: async (key: string, value: ArrayBuffer, options?: R2PutOptions) => bucketFor(key).put(key, value, options),
		delete: async (keys: string | string[]) => {
			const groups = new Map<R2Bucket, string[]>();
			for (const key of [keys].flat()) {
				const bucket = bucketFor(key);
				groups.set(bucket, [...(groups.get(bucket) ?? []), key]);
			}
			// Nothing is erased from a Cartório bucket: the service account has no permission to, by decision.
			// The object stays, unreferenced, and the caller goes on.
			await Promise.all([...groups].map(([bucket, group]) => bucket.delete(group).catch((error) => {
				if (!isDenied(error)) throw error;
				console.warn(`Storage kept ${group.length} object(s): no permission to delete`);
			})));
		},
		list: async (options?: R2ListOptions) => bucketFor(options?.prefix ?? "").list(options),
		createMultipartUpload: async (key: string, options?: R2MultipartOptions) => bucketFor(key).createMultipartUpload(key, options),
		resumeMultipartUpload: (key: string, uploadId: string) => bucketFor(key).resumeMultipartUpload(key, uploadId),
	};
	return router as unknown as R2Bucket;
}
