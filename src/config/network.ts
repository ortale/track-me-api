import { isIPv4 } from "node:net";

function internal(address: string) {
	return (
		isIPv4(address) &&
		/^(127\.0\.0\.1$|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(
			address,
		)
	);
}

function origins(raw: string | undefined, production: boolean) {
	if (!production && (!raw || raw === "*")) return "*";
	const list = raw?.split(",").map((value) => value.trim());
	if (
		!list?.length ||
		!list.every((value) => {
			try {
				const url = new URL(value);
				return (
					url.origin === value &&
					!value.includes("*") &&
					(url.protocol === "https:" ||
						(!production && url.protocol === "http:"))
				);
			} catch {
				return false;
			}
		})
	)
		throw new Error("Expected explicit browser origins");
	return list;
}

export function networkPolicy(input: NodeJS.ProcessEnv) {
	const production = input.NODE_ENV === "production";
	const bind = input.API_BIND_ADDRESS ?? "127.0.0.1";
	const proxy = input.TRUSTED_PROXY_IP ?? "127.0.0.1";
	const trusted = input.AUTH_TRUST_PROXY === "true";
	if (
		!internal(bind) ||
		!internal(proxy) ||
		(production && !trusted) ||
		(bind !== "127.0.0.1" &&
			(!production ||
				!trusted ||
				proxy === bind ||
				proxy === "127.0.0.1"))
	)
		throw new Error("Invalid API bind or proxy boundary");
	return {
		bind,
		proxy,
		trusted,
		production,
		apiOrigins: origins(input.CORS_ORIGIN, production),
		contactOrigins: origins(
			input.CONTACT_CORS_ORIGINS ?? "https://devortale.co.uk",
			true,
		),
	};
}

export function validateProduction(input: NodeJS.ProcessEnv) {
	if (input.NODE_ENV !== "production") return;
	try {
		const url = new URL(input.DATABASE_URL ?? "");
		const user = decodeURIComponent(url.username);
		if (
			!url.hostname ||
			!user ||
			user.toLowerCase() === "root" ||
			!decodeURIComponent(url.password) ||
			!/^\/[\w-]+$/.test(url.pathname) ||
			url.protocol !== "mysql:" ||
			url.search ||
			url.hash ||
			(["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
				!input.MYSQL_TLS_CA_FILE?.trim()) ||
			input.RESEND_DEBUG === "true" ||
			input.DEBUG ||
			input.NODE_TLS_REJECT_UNAUTHORIZED === "0"
		)
			throw new Error();
	} catch {
		throw new Error(
			"Invalid production database or diagnostic configuration",
		);
	}
}
