import type { Server } from "node:http";

export function createShutdown(
	server: Pick<Server, "close" | "closeAllConnections">,
	disconnect: () => Promise<void>,
	timeoutMs = 10_000,
) {
	let shutdown: Promise<void> | undefined;

	async function drainAndDisconnect() {
		const deadline = setTimeout(
			() => server.closeAllConnections(),
			timeoutMs,
		);
		try {
			await new Promise<void>((resolve, reject) => {
				server.close((error) => (error ? reject(error) : resolve()));
			});
		} finally {
			clearTimeout(deadline);
			await disconnect();
		}
	}

	return () => (shutdown ??= drainAndDisconnect());
}
