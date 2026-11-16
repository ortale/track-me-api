# Track Me API

Node.js and TypeScript API for Track Me and the public portfolio contact form. The contact feature uses the existing Express, Zod and CORS stack; email delivery is handled by Resend.

## Node.js runtime

Use Node.js 22.12+ or 24.x. Node.js 24 LTS is recommended for Render. The package engine range is limited to these compatible release lines.

## Local development

Install dependencies with `npm install`, then run `npm run dev`. Run `npm test` for TypeScript validation and contact endpoint tests, and `npm run build` to compile the API.

## Portfolio contact endpoint

`POST /api/v1/contact` accepts JSON with `name`, `email`, `subject`, `message`, and the optional `website` honeypot field. It is public and does not use Track Me authentication. The server trims and validates the visible fields, enforces their maximum lengths, rejects header line breaks, and returns `400` for invalid input, `429` when rate-limited, `201` on delivery, or `503` when email delivery is unavailable.

The recipient and sender addresses are read from backend configuration. The visitor's validated address is set as Reply-To. HTML content is escaped, and the email also includes a plain-text body. Message contents and email addresses are not written to application logs.

## Environment variables

- `RESEND_API_KEY`: private Resend key. Configure only in the backend environment; leave empty until the sending domain is verified.
- `CONTACT_EMAIL_TO`: recipient address (defaults to `ortale22@gmail.com`).
- `CONTACT_EMAIL_FROM`: verified sender address (defaults to `website@mail.devortale.co.uk`).
- `CONTACT_CORS_ORIGINS`: comma-separated origins allowed to call this endpoint (defaults to `https://devortale.co.uk`). Add `http://localhost:4321` only for local development.
- `CORS_ORIGIN`: existing Track Me API CORS setting. The contact endpoint uses its separate allowlist.

The contact limiter allows five requests per client IP in a 15-minute window using in-memory state. If the API is scaled across multiple instances, use a shared store before relying on the limit as a service-wide control.

The `mail.devortale.co.uk` domain must be verified in Resend and the API key configured in the backend host before real email delivery can work. No production host or DNS settings are changed by this repository.
