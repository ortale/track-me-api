import type { ErrorRequestHandler } from "express";

export const requestErrorHandler: ErrorRequestHandler = (
	error,
	_req,
	res,
	_next,
) => {
	// Parser errors can contain the raw request body. Never forward them to Express's logger.
	if (res.headersSent) {
		res.destroy();
		return;
	}
	const status = error?.status;
	if (status === 400 || status === 413 || status === 415) {
		res.status(status).json({ message: "Invalid request" });
		return;
	}
	res.status(500).json({ message: "Internal server error" });
};
