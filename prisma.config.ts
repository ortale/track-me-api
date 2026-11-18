import "dotenv/config";
import { defineConfig } from "prisma/config";

function migrationUrl(value: string | undefined) {
	if (!value) return undefined;
	const url = new URL(value);
	if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
		return value;
	url.searchParams.set("sslaccept", "strict");
	return url.toString();
}

export default defineConfig({
	schema: "prisma/schema.prisma",
	migrations: {
		path: "prisma/migrations",
	},
	datasource: {
		url: migrationUrl(process.env.DATABASE_URL),
		shadowDatabaseUrl: migrationUrl(process.env.SHADOW_DATABASE_URL),
	},
});
