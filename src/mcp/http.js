const crypto = require("crypto");
const StreamableHTTPServerTransport = require("@modelcontextprotocol/sdk/server/streamableHttp.js").StreamableHTTPServerTransport;
const isInitializeRequest = require("@modelcontextprotocol/sdk/types.js").isInitializeRequest;

const createMcpServer = require("./index").createMcpServer;

const MAX_SESSIONS = 32;

/*
 * MCP over Streamable HTTP (SPEC.md §13), mounted at /mcp by the web server.
 * Every client gets its own session: its own MCP server, so its own
 * notification subscription, over one shared engine.
 */

const sendRpcError = (res, status, message) => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message }, id: null }));
};

/**
 * @param {object} engine
 * @param {{ startWeb?: function(number=): Promise<string>, readOnly?: boolean, log: function(string): void }} options
 */
const createMcpHttp = (engine, options) => {
	const sessions = new Map();

	const evictOldest = () => {
		const oldest = Array.from(sessions.values()).sort((a, b) => {
			return a.seen - b.seen;
		})[0];

		if (oldest) {
			options.log("MCP session limit reached; closing the least recently used one");
			oldest.transport.close();
		}
	};

	const open = (req, res, body) => {
		if (sessions.size >= MAX_SESSIONS) {
			evictOldest();
		}

		const server = createMcpServer(engine, {
			startWeb: options.startWeb,
			readOnly: options.readOnly,
			log: options.log,
			queueBeforeInit: false
		});
		const transport = new StreamableHTTPServerTransport({
			sessionIdGenerator: () => {
				return crypto.randomUUID();
			},
			onsessioninitialized: (id) => {
				sessions.set(id, { transport, seen: Date.now() });
				options.log("MCP client connected over HTTP (" + sessions.size + " open)");
			}
		});

		transport.onclose = () => {
			if (transport.sessionId) {
				sessions.delete(transport.sessionId);
			}

			server.close().catch(() => {});
		};

		return server.connect(transport).then(() => {
			return transport.handleRequest(req, res, body);
		});
	};

	const mcpHttp = {
		/**
		 * Handle a request to /mcp. The caller has already checked Host, Origin
		 * and the token; `body` is the parsed JSON of a POST.
		 */
		handle: (req, res, body) => {
			const id = req.headers["mcp-session-id"];

			if (!id) {
				if (req.method === "POST" && isInitializeRequest(body)) {
					return open(req, res, body);
				}

				sendRpcError(res, 400, "No mcp-session-id; start with an initialize request");
				return Promise.resolve();
			}

			const session = sessions.get(id);

			if (!session) {
				sendRpcError(res, 404, "Unknown or expired MCP session; initialize again");
				return Promise.resolve();
			}

			session.seen = Date.now();
			return session.transport.handleRequest(req, res, body);
		},

		sessions: () => {
			return sessions.size;
		},

		close: () => {
			Array.from(sessions.values()).forEach((session) => {
				session.transport.close();
			});
		}
	};

	return mcpHttp;
};

module.exports = {
	createMcpHttp,
	MAX_SESSIONS
};
