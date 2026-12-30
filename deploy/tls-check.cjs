const assert = require("node:assert/strict");
const fs = require("node:fs");
const tls = require("node:tls");
const maria = require("mariadb");
const ca = fs.readFileSync("/run/secrets/db_ca");
const password = fs.readFileSync("/run/secrets/runtime", "utf8").trim();
async function connect(name, trust, ssl = true) {
	const c = await maria.createConnection({
		host: "db", database: process.env.DB_NAME, user: "tm_runtime", password,
		connectTimeout: 5000,
		ssl: ssl ? {ca: trust, rejectUnauthorized: true, servername: name,
			checkServerIdentity: (_, cert) => tls.checkServerIdentity(name, cert)} : false,
	});
	try {
		const [row] = await c.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
		assert.ok(row.Value);
	} finally { await c.end(); }
}
(async () => {
	await connect("db", ca);
	await assert.rejects(connect("db", tls.rootCertificates), /self.signed|unable to verify|unknown ca/i);
	await assert.rejects(connect("wrong.invalid", ca), /altname|does not match|not in the cert/i);
	await assert.rejects(connect("db", ca, false), /secure transport|insecure transport|access denied|rsa|public key/i);
	console.log("Verified db SAN and rejected invalid CA, hostname and plaintext");
})().catch(() => { console.error("TLS assertion failed"); process.exitCode = 1; });
