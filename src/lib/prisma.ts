import { readFileSync } from "node:fs";
import { isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient, type Prisma } from "../generated/prisma/client.js";
import { env } from "../config/env.js";

const url = new URL(env.DATABASE_URL);
const host = url.hostname.replace(/^\[|\]$/g, "");
const isLoopback = ["localhost", "127.0.0.1", "::1"].includes(host);
const tlsCaFile = env.MYSQL_TLS_CA_FILE;
const transport =
	isLoopback && !tlsCaFile
		? { cachingRsaPublicKey: env.MYSQL_RSA_PUBLIC_KEY_FILE }
		: {
				ssl: {
					rejectUnauthorized: true,
					ca: tlsCaFile ? readFileSync(tlsCaFile) : undefined,
					servername: isIP(host) ? undefined : host,
					checkServerIdentity: (
						_name: string,
						certificate: Parameters<typeof checkServerIdentity>[1],
					) => checkServerIdentity(host, certificate),
				},
			};

export function createPrismaClient() {
	const adapter = new PrismaMariaDb({
		host,
		port: url.port ? Number(url.port) : 3306,
		user: decodeURIComponent(url.username),
		password: decodeURIComponent(url.password),
		database: decodeURIComponent(url.pathname.slice(1)),
		connectionLimit: 5,
		charset: "utf8mb4",
		timezone: "+00:00",
		...transport,
	});

	const options: Prisma.PrismaClientOptions = {
		adapter,
		// Legacy journey handlers serialize Prisma records directly.
		omit: {
			journeyPoint: { clientPointId: true, sequence: true },
			journey: {
				protocolVersion: true,
				clientJourneyId: true,
				lifecycleState: true,
				lifecycleVersion: true,
				lifecycleOccurredAt: true,
				discardedAt: true,
				finalGpsSequence: true,
				creationFingerprint: true,
			},
		},
	};
	return new PrismaClient(options);
}

export const prisma = createPrismaClient();
