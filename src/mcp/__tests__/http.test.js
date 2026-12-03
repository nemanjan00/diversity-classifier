const fs = require("fs");
const os = require("os");
const path = require("path");
const Client = require("@modelcontextprotocol/sdk/client/index.js").Client;
const StreamableHTTPClientTransport = require("@modelcontextprotocol/sdk/client/streamableHttp.js").StreamableHTTPClientTransport;
const z = require("zod");

const config = require("../../config");
const createEngine = require("../../engine").createEngine;
const createWeb = require("../../web").createWeb;
const createMcpHttp = require("../http").createMcpHttp;

const start = (extra) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-mcp-http-"));
	const settings = Object.assign({}, config.DEFAULTS, {
		STATE_FILE: path.join(dir, "state.json"),
		NO_GLOBAL: true,
		DIGEST_QUIET_MS: 10,
		DIGEST_MAX_WAIT_MS: 50
	}, extra || {});
	const engine = createEngine({ settings, log: () => {} });
	engine.start({ watch: false });
	const mcp = createMcpHttp(engine, { readOnly: settings.READ_ONLY, log: () => {} });
	const web = createWeb(engine, { settings, log: () => {}, mcp });

	return web.listen("127.0.0.1", 0).then(() => {
		return { engine, web, mcp, endpoint: web.mcpUrl() };
	});
};

const connect = (endpoint, headers) => {
	const client = new Client({ name: "test", version: "1" });
	const channel = [];
	client.setNotificationHandler(z.object({ method: z.literal("notifications/claude/channel"), params: z.any() }), (note) => {
		channel.push(note.params);
	});
	const transport = new StreamableHTTPClientTransport(new URL(endpoint), { requestInit: { headers: headers || {} } });

	return client.connect(transport).then(() => {
		return { client, channel };
	});
};

const call = (client, name, args) => {
	return client.callTool({ name, arguments: args || {} }).then((result) => {
		const text = result.content[0].text;
		return { error: result.isError ? text : null, data: result.isError ? null : JSON.parse(text) };
	});
};

const waitFor = (check, timeoutMs) => {
	const deadline = Date.now() + (timeoutMs || 3000);

	return new Promise((resolve, reject) => {
		const tick = () => {
			if (check()) {
				resolve();
			} else if (Date.now() > deadline) {
				reject(new Error("timed out"));
			} else {
				setTimeout(tick, 20);
			}
		};

		tick();
	});
};

describe("MCP over HTTP", () => {
	test("two clients share one engine and each gets its own notifications", () => {
		let ctx = null;
		let a = null;
		let b = null;

		return start().then((started) => {
			ctx = started;
			return Promise.all([connect(ctx.endpoint), connect(ctx.endpoint)]);
		}).then((clients) => {
			a = clients[0];
			b = clients[1];
			expect(ctx.mcp.sessions()).toBe(2);
			return call(a.client, "ingest", { lines: ["disk full on /dev/sda1", "disk full on /dev/sdb1"], source: "pasted" });
		}).then(() => {
			return call(b.client, "stats");
		}).then((stats) => {
			expect(stats.error).toBe(null);
			expect(stats.data.queue.records).toBe(2);
			return waitFor(() => {
				return a.channel.length > 0 && b.channel.length > 0;
			});
		}).then(() => {
			return a.client.transport.terminateSession();
		}).then(() => {
			expect(ctx.mcp.sessions()).toBe(1);
			return a.client.close();
		}).then(() => {
			return b.client.close();
		}).then(() => {
			ctx.web.close();
			ctx.engine.stop();
		});
	});

	test("token and read-only apply to /mcp", () => {
		let ctx = null;

		return start({ HTTP_TOKEN: "s3cret", READ_ONLY: true }).then((started) => {
			ctx = started;
			return connect(ctx.endpoint).then(() => {
				throw new Error("connected without a token");
			}, (error) => {
				expect(String(error.message)).toMatch(/401|unauthorised/i);
			});
		}).then(() => {
			return connect(ctx.endpoint, { authorization: "Bearer s3cret" });
		}).then((c) => {
			return call(c.client, "ingest", { lines: ["x"] }).then((result) => {
				expect(result.error).toMatch(/Read-only/);
				return c.client.close();
			});
		}).then(() => {
			ctx.web.close();
			ctx.engine.stop();
		});
	});

	test("a request without a session that is not initialize is refused", () => {
		return start().then((ctx) => {
			return fetch(ctx.endpoint, {
				method: "POST",
				headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
				body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })
			}).then((res) => {
				expect(res.status).toBe(400);
				ctx.web.close();
				ctx.engine.stop();
			});
		});
	});
});
