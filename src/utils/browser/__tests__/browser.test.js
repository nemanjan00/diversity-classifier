const EventEmitter = require("events");

const openBrowser = require("../index").openBrowser;

const fakeSpawn = (calls, outcome) => {
	return (command, args) => {
		calls.push([command].concat(args));
		const child = new EventEmitter();
		child.unref = () => {};
		setImmediate(() => {
			if (outcome === "error") {
				child.emit("error", new Error("spawn ENOENT"));
			} else {
				child.emit("spawn");
			}
		});
		return child;
	};
};

describe("openBrowser", () => {
	test("refuses on Linux without a graphical session", () => {
		const calls = [];
		return openBrowser("http://x/", { platform: "linux", env: {}, spawn: fakeSpawn(calls) }).then((result) => {
			expect(result.opened).toBe(false);
			expect(calls).toEqual([]);
		});
	});

	test("uses xdg-open with a display, open on macOS", () => {
		const calls = [];
		return openBrowser("http://x/", { platform: "linux", env: { DISPLAY: ":0" }, spawn: fakeSpawn(calls) }).then((result) => {
			expect(result.opened).toBe(true);
			return openBrowser("http://y/", { platform: "darwin", env: {}, spawn: fakeSpawn(calls) });
		}).then(() => {
			expect(calls).toEqual([["xdg-open", "http://x/"], ["open", "http://y/"]]);
		});
	});

	test("reports a missing opener", () => {
		return openBrowser("http://x/", { platform: "linux", env: { DISPLAY: ":0" }, spawn: fakeSpawn([], "error") }).then((result) => {
			expect(result).toEqual({ opened: false, reason: "xdg-open: spawn ENOENT" });
		});
	});
});
