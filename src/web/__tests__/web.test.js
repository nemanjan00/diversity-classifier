const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");

const config = require("../../config");
const createEngine = require("../../engine").createEngine;
const createWeb = require("../index").createWeb;

const start = (extra) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dc-web-"));
	const settings = Object.assign({}, config.DEFAULTS, { STATE_FILE: path.join(dir, "state.json"), NO_GLOBAL: true }, extra || {});
	const engine = createEngine({ settings, log: () => {} });
	engine.start({ watch: false });
	const web = createWeb(engine, { settings, log: () => {} });

	return web.listen("127.0.0.1", 0).then((url) => {
		return { engine, web, base: url.replace(/\/(#.*)?$/, "") };
	});
};

const rawGet = (base, pathname) => {
	return new Promise((resolve, reject) => {
		const req = http.get(base + pathname, (res) => {
			res.resume();
			resolve(res.statusCode);
		});
		req.on("error", reject);
	});
};

const post = (base, tool, body, headers) => {
	return fetch(base + "/api/" + tool, {
		method: "POST",
		headers: Object.assign({ "content-type": "application/json" }, headers || {}),
		body: JSON.stringify(body || {})
	}).then((res) => {
		return res.json().then((json) => {
			return { status: res.status, json };
		});
	});
};

/**
 * A request the way node's http client sends it, so Host can be forged.
 *
 * @param {string} base
 * @param {{ method: string, path: string, headers: object, body: string }} options
 * @returns {Promise<{ status: number, body: string }>}
 */
const rawRequest = (base, options) => {
	return new Promise((resolve, reject) => {
		const url = new URL(base + options.path);
		const req = http.request({ host: url.hostname, port: url.port, method: options.method, path: url.pathname, headers: options.headers }, (res) => {
			let body = "";
			res.on("data", (chunk) => {
				body += chunk;
			});
			res.on("end", () => {
				resolve({ status: res.statusCode, body });
			});
		});
		req.on("error", reject);
		req.end(options.body || "");
	});
};

const SOURCE = JSON.stringify({ name: "x", type: "command", command: "true", restart: false });

describe("web server", () => {
	test("REST mirrors tools; vendor files are served; traversal is blocked", () => {
		return start().then((ctx) => {
			return post(ctx.base, "ingest", { lines: ["hello 1", "hello 2"] })
				.then((res) => {
					expect(res.json).toEqual({ ingested: 2, source: "ingest" });
					return post(ctx.base, "get_unclassified", {});
				})
				.then((res) => {
					expect(res.json.queue.records).toBe(2);
					return post(ctx.base, "define_classifier", { name: "x", template: "{x:nope}" });
				})
				.then((res) => {
					expect(res.status).toBe(400);
					expect(res.json.error).toMatch(/Unknown type/);
					return fetch(ctx.base + "/vendor/qrp/qrp.js");
				})
				.then((res) => {
					expect(res.status).toBe(200);
					expect(res.headers.get("content-type")).toMatch(/javascript/);
					return fetch(ctx.base + "/vendor/qrp-shadcdn/qrp-shadcdn.js");
				})
				.then((res) => {
					expect(res.status).toBe(200);
					return rawGet(ctx.base, "/app/..%2f..%2fpackage.json");
				})
				.then((status) => {
					expect([403, 404]).toContain(status);
					ctx.web.close();
					ctx.engine.stop();
				});
		});
	});

	test("token auth and read-only mode", () => {
		return start({ HTTP_TOKEN: "s3cret", READ_ONLY: true }).then((ctx) => {
			return post(ctx.base, "stats", {})
				.then((res) => {
					expect(res.status).toBe(401);
					return post(ctx.base, "stats", {}, { authorization: "Bearer s3cret" });
				})
				.then((res) => {
					expect(res.status).toBe(200);
					return post(ctx.base, "ingest", { lines: ["x"] }, { authorization: "Bearer s3cret" });
				})
				.then((res) => {
					expect(res.status).toBe(400);
					expect(res.json.error).toMatch(/Read-only/);
					ctx.web.close();
					ctx.engine.stop();
				});
		});
	});

	test("refuses non-loopback bind without a token", () => {
		const settings = Object.assign({}, config.DEFAULTS, { NO_GLOBAL: true });
		const engine = createEngine({ settings, log: () => {} });
		const web = createWeb(engine, { settings, log: () => {} });
		return expect(web.listen("0.0.0.0", 0)).rejects.toThrow(/without --token/);
	});

	test("SSE stream sends hello and live tail", () => {
		return start().then((ctx) => {
			return new Promise((resolve, reject) => {
				const req = http.get(ctx.base + "/api/events/stream?tail=1", (res) => {
					let buffer = "";
					res.setEncoding("utf8");
					res.on("data", (chunk) => {
						buffer += chunk;

						if (buffer.indexOf("event: hello") !== -1 && buffer.indexOf("event: tail") === -1) {
							ctx.engine.ingestLines(["streamed line"], "live");
						}

						if (buffer.indexOf("event: tail") !== -1) {
							expect(buffer).toMatch(/streamed line/);
							req.destroy();
							ctx.web.close();
							ctx.engine.stop();
							resolve();
						}
					});
				});
				req.on("error", reject);
			});
		});
	});

	describe("a browser tab cannot drive the loopback API", () => {
		let ctx = null;

		beforeEach(() => {
			return start().then((started) => {
				ctx = started;
			});
		});

		afterEach(() => {
			ctx.web.close();
			ctx.engine.stop();
		});

		const sources = () => {
			return post(ctx.base, "list_sources", {}).then((res) => {
				return res.json.sources || res.json;
			});
		};

		test("refuses a cross-origin text/plain POST (no preflight in a browser)", () => {
			return rawRequest(ctx.base, {
				method: "POST",
				path: "/api/add_source",
				headers: { "content-type": "text/plain", origin: "https://evil.example", host: ctx.base.replace("http://", "") },
				body: SOURCE
			}).then((res) => {
				expect(res.status).toBe(403);
				return sources();
			}).then((list) => {
				expect(JSON.stringify(list)).not.toMatch(/"x"/);
			});
		});

		test("refuses a POST that does not declare JSON, even without an Origin", () => {
			return rawRequest(ctx.base, {
				method: "POST",
				path: "/api/add_source",
				headers: { "content-type": "text/plain", host: ctx.base.replace("http://", "") },
				body: SOURCE
			}).then((res) => {
				expect(res.status).toBe(403);
				expect(res.body).toMatch(/application\/json/);
			});
		});

		test("refuses a cross-origin POST that does declare JSON", () => {
			return post(ctx.base, "add_source", JSON.parse(SOURCE), { origin: "https://evil.example" }).then((res) => {
				expect(res.status).toBe(403);
			});
		});

		test("refuses a rebound Host name", () => {
			const port = new URL(ctx.base).port;

			return rawRequest(ctx.base, {
				method: "GET",
				path: "/api/meta",
				headers: { host: "evil.example:" + port }
			}).then((res) => {
				expect(res.status).toBe(403);
				expect(res.body).toMatch(/Host/);
			});
		});

		test("still serves its own page: same-origin JSON on localhost", () => {
			const port = new URL(ctx.base).port;

			return rawRequest(ctx.base, {
				method: "POST",
				path: "/api/stats",
				headers: { "content-type": "application/json", origin: "http://localhost:" + port, host: "localhost:" + port },
				body: "{}"
			}).then((res) => {
				expect(res.status).toBe(200);
			});
		});
	});
});
