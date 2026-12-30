const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const mode = process.argv[2];
const env = process.env;
function read(name) {
	return fs.readFileSync("/run/secrets/" + name, "utf8").trim();
}
function configure(migration) {
	const role = migration ? "migration" : "runtime";
	const password = read(role);
	if (!/^[a-f0-9]{64}$/.test(password) || !/^tm_[a-z0-9_]+$/.test(env.DB_NAME))
		throw Error("Invalid database configuration");
	env.MYSQL_TLS_CA_FILE = "/run/secrets/db_ca";
	env.DATABASE_URL = "mysql://tm_" + role + ":" + password + "@db:3306/" + env.DB_NAME;
	if (migration) env.DATABASE_URL += "?sslaccept=strict&sslcert=/run/secrets/db_ca";
	else env.JWT_KEYS = read("jwt");
}
try {
	if (mode === "serve") {
		configure(false);
		require("./dist/app.js");
	} else if (mode === "migrate") {
		configure(true);
		const args = { deploy: ["deploy"], status: ["status"], drift: ["diff","--from-config-datasource","--to-schema","prisma/schema.prisma","--exit-code"] }[process.argv[3]];
		if (!Array.isArray(args)) throw Error();
		const result = spawnSync("node_modules/.bin/prisma", ["migrate", ...args], {encoding:"utf8"});
		console.log("Migration", args[0], result.status, (result.stderr || "").match(/P[0-9]{4}/)?.[0] || "");
		process.exitCode = result.status ?? 1;
	} else if (mode === "probe") {
		configure(false);
		const { prisma } = require("./dist/lib/prisma.js");
		prisma.$queryRawUnsafe("SHOW SESSION STATUS LIKE 'Ssl_cipher'").then(rows=>{
			if (!rows[0]?.Value) throw Error();
			console.log("Database TLS",rows[0].Value);
		}).catch(()=>{process.exitCode=1}).finally(()=>prisma.$disconnect());
	} else throw Error();
} catch {
	console.error("Startup configuration failed");
	process.exitCode = 1;
}
