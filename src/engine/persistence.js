const serialiseClassifier = require("../classifier").serialise;
const serialiseAlarm = require("../alarms").serialise;
const serialiseSource = require("../sources").serialise;
const emptyState = require("../state").empty;

/*
 * Definitions on disk (SPEC.md §12): the snapshot written to the state files,
 * and loading the layers (global, then project) back into the engine.
 */

/**
 * @param {object} core shared engine context (see createEngine)
 */
const createPersistence = (core) => {
	const settings = core.settings;
	const log = core.log;
	const emitter = core.emitter;
	const patterns = core.patterns;
	const classifiers = core.classifiers;
	const notifier = core.notifier;
	const redaction = core.redaction;
	const scopes = core.scopes;
	const counters = core.counters;

	const persist = () => {
		if (core.state) {
			core.state.save();
		}
	};

	const snapshot = () => {
		const out = { project: emptyState(), global: emptyState() };
		const put = (scope, section, value) => {
			const target = out[scope === "global" ? "global" : "project"];
			target[section].push(value);
		};

		patterns.listParsers().forEach((def) => {
			const clean = { name: def.name };

			if (def.template) {
				clean.template = def.template;
			} else {
				clean.regex = def.regex;

				if (def.convert) {
					clean.convert = def.convert;
				}
			}

			if (def.description) {
				clean.description = def.description;
			}

			put(scopes.parsers.get(def.name) || "project", "parsers", clean);
		});

		classifiers.defs().forEach((def) => {
			put(def.scope, "classifiers", serialiseClassifier(def));
		});

		core.alarms.defs().forEach((def) => {
			put(def.scope, "alarms", serialiseAlarm(def));
		});

		core.sources.defs().filter((def) => {
			return def.origin === "tool";
		}).forEach((def) => {
			put(def.scope, "sources", serialiseSource(def));
		});

		scopes.visualizations.forEach((def) => {
			put(def.scope, "visualizations", Object.assign({}, def, { scope: undefined }));
		});

		scopes.dashboards.forEach((def) => {
			put(def.scope, "dashboards", Object.assign({}, def, { scope: undefined }));
		});

		const redactionSettings = redaction.persistent();

		if (redactionSettings) {
			out.project.redaction = redactionSettings;
		}

		const notificationSettings = notifier.settings();
		const defaults = { muted: [], quiet_ms: settings.DIGEST_QUIET_MS, max_wait_ms: settings.DIGEST_MAX_WAIT_MS, growth_factor: settings.DIGEST_GROWTH_FACTOR };

		if (JSON.stringify(notificationSettings) !== JSON.stringify(defaults)) {
			out.project.notifications = notificationSettings;
		}

		const alarmState = core.alarms.persistentState();
		core.alarms.defs().forEach((def) => {
			if (alarmState[def.name]) {
				out[def.scope === "global" ? "global" : "project"].alarm_state[def.name] = alarmState[def.name];
			}
		});

		return out;
	};

	const definitionsChanged = (kind, name, context) => {
		persist();
		emitter.emit("definitions", { kind, name });

		if (context && context.origin === "ui") {
			notifier.notify({
				kind: "definitions",
				level: "info",
				content: "A human changed " + kind + " '" + name + "' in the web UI.",
				meta: { kind: "definitions", target: kind, name }
			});
		}
	};

	const scopeOf = (value) => {
		if (value && value !== "project" && value !== "global") {
			throw new Error("scope must be project or global");
		}

		return value || "project";
	};

	/** Parsers may reference each other: order so dependencies come first. */
	const orderParsers = (list) => {
		const byName = new Map(list.map((def) => {
			return [def.name, def];
		}));
		const out = [];
		const visiting = new Set();
		const done = new Set();
		const visit = (def) => {
			if (done.has(def.name) || visiting.has(def.name)) {
				return;
			}

			visiting.add(def.name);

			if (def.template) {
				patterns.tokenize(def.template).forEach((token) => {
					if (token.kind === "cap" && token.typeName && byName.has(token.typeName)) {
						visit(byName.get(token.typeName));
					}
				});
			}

			visiting.delete(def.name);
			done.add(def.name);
			out.push(def);
		};

		list.forEach(visit);
		return out;
	};

	const orderClassifiers = (list) => {
		const byName = new Map(list.map((def) => {
			return [def.name, def];
		}));
		const out = [];
		const done = new Set();
		const visit = (def, depth) => {
			if (done.has(def.name) || depth > 50) {
				return;
			}

			if (def.parent && byName.has(def.parent)) {
				visit(byName.get(def.parent), depth + 1);
			}

			done.add(def.name);
			out.push(def);
		};

		list.forEach((def) => {
			visit(def, 0);
		});
		return out;
	};

	/** Apply core.state layers (global, then project). Invalid definitions load disabled. */
	/** @returns {boolean} false when a reload was refused (a core.state file does not parse). */
	const loadDefinitions = (initial) => {
		const loaded = core.state.load();
		counters.loadErrors = loaded.errors.slice();

		if (!initial && loaded.broken.length) {
			// Keep the definitions in memory; the broken file is not overwritten either.
			log("core.state file does not parse, keeping current definitions: " + loaded.errors.join("; "));
			notifier.notify({
				kind: "definitions",
				level: "warning",
				content: "State file edit could not be parsed; current definitions are kept and the file will not be overwritten until it parses: " + loaded.errors.join("; "),
				meta: { kind: "definitions", error: "parse" }
			});
			return false;
		}

		patterns.clear();
		scopes.parsers.clear();
		scopes.visualizations.clear();
		scopes.dashboards.clear();
		classifiers.clear();
		const alarmNames = core.alarms.defs().map((def) => {
			return def.name;
		});
		alarmNames.forEach((name) => {
			core.alarms.remove(name);
		});

		const merged = { parsers: new Map(), classifiers: new Map(), alarms: new Map(), sources: new Map(), visualizations: new Map(), dashboards: new Map() };
		let notificationSettings = null;
		let redactionSettings = null;
		const alarmState = {};

		loaded.layers.forEach((layer) => {
			Object.keys(merged).forEach((section) => {
				(layer.data[section] || []).forEach((def) => {
					if (def && def.name) {
						merged[section].set(def.name, Object.assign({}, def, { scope: layer.scope }));
					}
				});
			});

			if (layer.data.notifications) {
				notificationSettings = layer.data.notifications;
			}

			if (layer.data.redaction) {
				redactionSettings = layer.data.redaction;
			}

			Object.assign(alarmState, layer.data.alarm_state || {});
		});

		orderParsers(Array.from(merged.parsers.values())).forEach((def) => {
			try {
				patterns.defineParser(Object.assign({}, def, { scope: undefined }));
				scopes.parsers.set(def.name, def.scope);
			} catch (e) {
				counters.loadErrors.push("parser " + def.name + ": " + e.message);
			}
		});

		orderClassifiers(Array.from(merged.classifiers.values())).forEach((def) => {
			try {
				classifiers.define(def, true);
			} catch (e) {
				counters.loadErrors.push("classifier " + def.name + ": " + e.message);
			}
		});

		merged.alarms.forEach((def) => {
			try {
				const saved = alarmState[def.name];
				core.alarms.define(def, saved && saved.seen ? saved.seen : null);
			} catch (e) {
				counters.loadErrors.push("alarm " + def.name + ": " + e.message);
			}
		});

		merged.visualizations.forEach((def) => {
			scopes.visualizations.set(def.name, def);
		});
		merged.dashboards.forEach((def) => {
			scopes.dashboards.set(def.name, def);
		});

		redaction.reset();

		if (redactionSettings) {
			try {
				redaction.configure(redactionSettings);
			} catch (e) {
				counters.loadErrors.push("redaction: " + e.message);
			}
		}

		if (notificationSettings) {
			try {
				notifier.configure({
					mute: notificationSettings.muted || [],
					quiet_ms: notificationSettings.quiet_ms,
					max_wait_ms: notificationSettings.max_wait_ms,
					growth_factor: notificationSettings.growth_factor
				});
			} catch (e) {
				counters.loadErrors.push("notifications: " + e.message);
			}
		}

		const wanted = new Map();
		merged.sources.forEach((def) => {
			wanted.set(def.name, def);
		});

		core.sources.defs().filter((def) => {
			return def.origin === "tool";
		}).forEach((def) => {
			const next = wanted.get(def.name);

			if (!next || JSON.stringify(serialiseSource(def)) !== JSON.stringify(serialiseSource(Object.assign({}, def, next)))) {
				core.sources.remove(def.name);
			} else {
				wanted.delete(def.name);
			}
		});

		wanted.forEach((def) => {
			if (core.sources.has(def.name)) {
				return;
			}

			try {
				const paused = def.type === "command" && !settings.RESUME_SOURCES;
				core.sources.add(Object.assign({}, def, { origin: "tool" }), { viaTool: !initial, paused });
			} catch (e) {
				counters.loadErrors.push("source " + def.name + ": " + e.message);
			}
		});

		return true;
	};

	return {
		persist,
		snapshot,
		definitionsChanged,
		scopeOf,
		orderParsers,
		orderClassifiers,
		loadDefinitions
	};
};

module.exports = {
	createPersistence
};
