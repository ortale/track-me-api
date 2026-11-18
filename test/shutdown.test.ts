import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { createShutdown } from "../src/lib/shutdown.js";

async function listen(t: TestContext, handler: RequestListener) {
	const server = createServer(handler).listen(0, "127.0.0.1");
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const { port } = server.address() as AddressInfo;
	return { server, url: `http://127.0.0.1:${port}` };
}

test("shutdown drains the active request and awaits one disconnect", async (t) => {
	const active = Promise.withResolvers<void>();
	const respond = Promise.withResolvers<void>();
	const disconnectStarted = Promise.withResolvers<void>();
	const disconnectFinished = Promise.withResolvers<void>();
	let disconnects = 0;
	const { server, url } = await listen(t, async (_req, res) => {
		active.resolve();
		await respond.promise;
		res.end("done");
	});
	const shutdown = createShutdown(server, () => {
		disconnects++;
		disconnectStarted.resolve();
		return disconnectFinished.promise;
	});

	const response = fetch(url).then((res) => res.text());
	await active.promise;
	const closing = shutdown();
	assert.equal(shutdown(), closing);
	assert.equal(server.listening, false);
	assert.equal(disconnects, 0);
	respond.resolve();
	assert.equal(await response, "done");
	await disconnectStarted.promise;
	assert.equal(
		await Promise.race([closing, Promise.resolve("pending")]),
		"pending",
	);
	disconnectFinished.resolve();
	await closing;
	assert.equal(disconnects, 1);
});

test("shutdown closes active connections at the deadline", async (t) => {
	const active = Promise.withResolvers<void>();
	const { server, url } = await listen(t, () => active.resolve());
	let disconnected = false;
	const shutdown = createShutdown(
		server,
		async () => {
			disconnected = true;
		},
		50,
	);
	const abandoned = assert.rejects(fetch(url), TypeError);
	await active.promise;
	await shutdown();
	await abandoned;
	assert.equal(disconnected, true);
});

test("shutdown propagates a disconnect failure", async (t) => {
	const { server } = await listen(t, (_req, res) => res.end());
	const failure = new Error("disconnect failed");
	const shutdown = createShutdown(server, async () => {
		throw failure;
	});
	await assert.rejects(shutdown(), failure);
});
