import "dotenv/config";
import { z } from "zod";

const envSchema = z.object({
	DATABASE_URL: z.string().min(1, "DATABASE_URL is required"),
	PORT: z.coerce.number().int().positive().default(3000),
	CORS_ORIGIN: z.string().default("*"),
	SUPABASE_URL: z.string().url("SUPABASE_URL must be a valid URL"),
	SUPABASE_PUBLISHABLE_KEY: z
		.string()
		.min(1, "SUPABASE_PUBLISHABLE_KEY is required"),
	CONTACT_CORS_ORIGINS: z.string().default("https://devortale.co.uk"),
	CONTACT_EMAIL_TO: z.email().default("ortale22@gmail.com"),
	CONTACT_EMAIL_FROM: z.email().default("website@mail.devortale.co.uk"),
	RESEND_API_KEY: z.string().optional(),
});

export const env = envSchema.parse(process.env);
