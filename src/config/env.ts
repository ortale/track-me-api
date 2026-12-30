import "dotenv/config";
import { networkPolicy, validateProduction } from "./network.js";
import { z } from "zod";

const envSchema = z.object({
	NODE_ENV: z.enum(["production", "development", "test"]).optional(),
	DATABASE_URL: z.url({
		protocol: /^mysql$/,
		error: "DATABASE_URL must be a MySQL URL",
	}),
	MYSQL_RSA_PUBLIC_KEY_FILE: z.string().default(".mysql/public_key.pem"),
	MYSQL_TLS_CA_FILE: z.string().optional(),
	PORT: z.coerce.number().int().positive().max(65535).default(3000),
	CONTACT_EMAIL_TO: z.email().default("ortale22@gmail.com"),
	CONTACT_EMAIL_FROM: z.email().default("website@mail.devortale.co.uk"),
	RESEND_API_KEY: z.string().optional(),
});

validateProduction(process.env);
export const network = networkPolicy(process.env);
const result = envSchema.safeParse(process.env);
if (!result.success)
	throw new Error(
		"Invalid API settings: " +
			result.error.issues.map((issue) => issue.path.join(".")).join(", "),
	);
export const env = result.data;
