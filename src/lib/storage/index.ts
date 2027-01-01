import { getObjectStorageConfig } from "@/lib/storage/b2-config";
import { openB2Bucket } from "@/lib/storage/b2-bucket";
import { openCartorioBuckets } from "@/lib/storage/cartorio-bucket-router";
import { hasCartorioBuckets, parseCartorioBuckets } from "@/lib/storage/cartorio-buckets";

const wrapped = new WeakMap<object, CloudflareEnv>();
const proxies = new WeakSet<object>();

/**
 * Returns env with BUCKET served by Backblaze B2 (B2_*) or AWS S3 (S3_*) when configured; otherwise env unchanged
 * (the R2 binding on Workers, the file bucket when self-hosted). Every caller reads `env.BUCKET`, so this one
 * place decides where objects live. With S3_CARTORIO_BUCKETS each Cartório has its own bucket. Proxied rather than spread because Worker bindings are not enumerable.
 */
export function withStorage(env: CloudflareEnv): CloudflareEnv {
	if (proxies.has(env)) return env;
	const cached = wrapped.get(env);
	if (cached) return cached;
	const config = getObjectStorageConfig(env);
	const perCartorio = hasCartorioBuckets(env);
	if (!config) {
		if (perCartorio) throw new Error("S3_CARTORIO_BUCKETS needs the S3_* variables.");
		return env;
	}
	const bucket = perCartorio ? openCartorioBuckets(config, parseCartorioBuckets(env)) : openB2Bucket(config);
	const proxy = new Proxy(env, { get: (target, property) => (property === "BUCKET" ? bucket : Reflect.get(target, property)) });
	wrapped.set(env, proxy);
	proxies.add(proxy);
	return proxy;
}
