import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
	DATABASE_URL: z.url({
		protocol: /^mysql$/,
		error: "DATABASE_URL must be a MySQL URL",
	}),
	MYSQL_RSA_PUBLIC_KEY_FILE: z.string().default(".mysql/public_key.pem"),
	MYSQL_TLS_CA_FILE: z.string().optional(),
	PORT: z.coerce.number().int().positive().default(3000),
	CORS_ORIGIN: z.string().default("*"),
	CONTACT_CORS_ORIGINS: z.string().default("https://devortale.co.uk"),
	CONTACT_EMAIL_TO: z.email().default("ortale22@gmail.com"),
	CONTACT_EMAIL_FROM: z.email().default("website@mail.devortale.co.uk"),
	RESEND_API_KEY: z.string().optional(),
});

export const env = envSchema.parse(process.env);
