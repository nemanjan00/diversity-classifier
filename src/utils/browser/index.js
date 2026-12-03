const childProcess = require("child_process");

const OPENERS = {
	darwin: { command: "open", args: [] },
	win32: { command: "cmd", args: ["/c", "start", ""] }
};
const DEFAULT_OPENER = { command: "xdg-open", args: [] };

/*
 * Open a URL in the desktop browser of the machine this process runs on
 * (the web_ui tool's `open`). Over SSH or in a container there is no such
 * browser, so this reports why it did not try rather than failing.
 */

/**
 * @param {string} url
 * @param {{ platform?: string, env?: object, spawn?: function }} options for tests
 * @returns {Promise<{ opened: boolean, reason?: string }>}
 */
const openBrowser = (url, options) => {
	const opts = options || {};
	const platform = opts.platform || process.platform;
	const env = opts.env || process.env;
	const spawn = opts.spawn || childProcess.spawn;

	if (platform === "linux" && !env.DISPLAY && !env.WAYLAND_DISPLAY) {
		return Promise.resolve({ opened: false, reason: "no graphical session here (no DISPLAY or WAYLAND_DISPLAY); give the human the URL" });
	}

	const opener = OPENERS[platform] || DEFAULT_OPENER;

	return new Promise((resolve) => {
		const child = spawn(opener.command, opener.args.concat([url]), { detached: true, stdio: "ignore" });

		child.on("error", (error) => {
			resolve({ opened: false, reason: opener.command + ": " + error.message });
		});
		child.on("spawn", () => {
			child.unref();
			resolve({ opened: true });
		});
	});
};

module.exports = {
	openBrowser
};
