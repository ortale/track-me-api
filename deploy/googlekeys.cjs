// Fixed TCP destination. TLS and hostname validation stay inside the API.
const net = require("node:net");
const prefix = process.env.KEY_SUBNET;
const server = net.createServer(client => {
  if (client.remoteAddress !== prefix + ".3") return client.destroy();
  const upstream = net.connect(443, "www.googleapis.com");
  const stop = () => { client.destroy(); upstream.destroy(); };
  const deadline = setTimeout(stop, 7000);
  for (const socket of [client, upstream]) {
    socket.on("error", stop);
    socket.once("close", () => { clearTimeout(deadline); stop(); });
  }
  client.pipe(upstream).pipe(client);
});
server.maxConnections = 8;
server.listen(9443, prefix + ".2");
