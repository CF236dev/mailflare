import { build } from "esbuild";

// Bundle the self-hosted entrypoint (server/index.ts), the SMTP receiver, the mailbox command and the app modules it
// pulls in. Next, native modules and network libraries stay external and are
// resolved from node_modules at runtime.
await build({
	entryPoints: { server: "server/index.ts", "smtp-relay": "server/smtp-relay.ts", "mailbox-create": "scripts/mailbox-create.ts" },
	outdir: "dist",
	outExtension: { ".js": ".mjs" },
	bundle: true,
	platform: "node",
	format: "esm",
	target: "node22",
	sourcemap: true,
	tsconfig: "tsconfig.json",
	external: [
		"next", "better-sqlite3", "nodemailer", "smtp-server", "mailauth", "ws", "react", "react-dom",
		// Database drivers, loaded only when DATABASE_URL selects them.
		"pg", "postgres", "mysql2", "@libsql/client", "@neondatabase/serverless", "@planetscale/database", "@electric-sql/pglite",
	],
	alias: { "cloudflare:workers": "./server/runtime/cloudflare-workers.ts" },
	banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" },
	define: { "process.env.MAILFLARE_RUNTIME": '"node"' },
	logLevel: "info",
});
