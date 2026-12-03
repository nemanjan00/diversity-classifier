const EventEmitter = require("events");

const createPatterns = require("../patterns").createPatterns;
const createClassifiers = require("../classifier").createClassifiers;
const serialiseClassifier = require("../classifier").serialise;
const createClusterer = require("../clusterer").createClusterer;
const createMetrics = require("../metrics").createMetrics;
const createAlarms = require("../alarms").createAlarms;
const createNotifier = require("../notifier").createNotifier;
const createSources = require("../sources").createSources;
const createQueries = require("./queries").createQueries;
const createPipeline = require("./pipeline").createPipeline;
const createRetro = require("./retro").createRetro;
const createPersistence = require("./persistence").createPersistence;
const createDryRun = require("./dry-run").createDryRun;
const createWait = require("./wait").createWait;
const createOverview = require("./overview").createOverview;
const createDigest = require("./digest").createDigest;
const createRateCounter = require("../utils/rate-counter").createRateCounter;
const createState = require("../state").createState;
const emptyState = require("../state").empty;
const parseTime = require("../utils/units").parseTime;
const createRedaction = require("../redaction").createRedaction;

const VIEW_NAME_RE = /^[A-Za-z0-9_][\w .-]*$/;

/*
 * The engine wires everything (SPEC.md §3): record → classify → metrics +
 * alarms, or → unclassified queue + debounced digest. It owns all
 * definitions, their persistence, and retroactive classification.
 */

/**
 * @param {{ settings: object, log?: function(string): void, now?: function(): number }} options
 */
const createEngine = (options) => {
	const settings = options.settings;
	const log = options.log || ((message) => {
		process.stderr.write("[diversity-classifier] " + message + "\n");
	});
	const now = options.now || Date.now;
	const emitter = new EventEmitter();
	emitter.setMaxListeners(100);

	const patterns = createPatterns();
	const classifiers = createClassifiers(patterns);
	const clusterer = createClusterer({
		bufferSize: settings.UNCLASSIFIED_BUFFER,
		maxClusters: settings.MAX_CLUSTERS,
		examples: settings.CLUSTER_EXAMPLES,
		recognise: (texts) => {
			return patterns.recognise(texts);
		}
	});
	const metrics = createMetrics({
		perClassifier: settings.EVENTS_PER_CLASSIFIER,
		total: settings.EVENTS_TOTAL,
		topK: settings.TOPK_VALUES
	});
	const notifier = createNotifier({
		quietMs: settings.DIGEST_QUIET_MS,
		maxWaitMs: settings.DIGEST_MAX_WAIT_MS,
		growthFactor: settings.DIGEST_GROWTH_FACTOR
	});
	const queries = createQueries({ classifiers, metrics, clusterer });
	const redaction = createRedaction();

	const scopes = {
		parsers: new Map(),
		visualizations: new Map(),
		dashboards: new Map()
	};
	const counters = {
		records: 0,
		classified: 0,
		unclassified: 0,
		envelopeOnly: 0,
		startedAt: now(),
		loadErrors: [],
		bySource: new Map()
	};
	const rates = {
		records: createRateCounter(3600),
		classified: createRateCounter(3600)
	};

	const core = {
		settings, log, now, emitter, patterns, classifiers, clusterer, metrics, notifier, queries, redaction, scopes, counters, rates,
		/* created below, after the engine they call back into */
		sources: null,
		state: null,
		alarms: null
	};

	const pipeline = createPipeline(core);
	const retro = createRetro(core, pipeline);
	const persistence = createPersistence(core);
	const dryRun = createDryRun(core);
	const waiter = createWait(core);
	const overview = createOverview(core);

	const ingest = pipeline.ingest;
	const recordEvent = pipeline.recordEvent;
	const recordUnclassified = pipeline.recordUnclassified;
	const classifyStored = pipeline.classifyStored;
	const rerouteEvents = pipeline.rerouteEvents;
	const flushAllPending = pipeline.flushAllPending;
	const reclassifyQueue = retro.reclassifyQueue;
	const reclassifyEvents = retro.reclassifyEvents;
	const shadowedBy = retro.shadowedBy;
	const snapshot = persistence.snapshot;
	const definitionsChanged = persistence.definitionsChanged;
	const scopeOf = persistence.scopeOf;
	const orderParsers = persistence.orderParsers;
	const orderClassifiers = persistence.orderClassifiers;
	const loadDefinitions = persistence.loadDefinitions;
	const persist = persistence.persist;

	// ---------------------------------------------------------- definitions

	const engine = {
		emitter,
		notifier,
		settings,
		queries,
		ingest,

		// parsers ---------------------------------------------------------

		defineParser: (input, context) => {
			const scope = scopeOf(input.scope);
			const def = patterns.defineParser(Object.assign({}, input, { scope: undefined }));
			scopes.parsers.set(def.name, scope);
			classifiers.rebuild();
			const affected = classifiers.usingParsers([def.name].concat(patterns.dependentsOf(def.name)));
			const broken = affected.filter((name) => {
				return classifiers.get(name).error;
			}).map((name) => {
				return { classifier: name, error: classifiers.get(name).error };
			});
			const retro = reclassifyQueue();
			definitionsChanged("parser", def.name, context);

			return { parser: def.name, scope, recompiled_classifiers: affected, broken: broken.length ? broken : undefined, retro };
		},

		removeParser: (name, context) => {
			if (!patterns.hasParser(name)) {
				throw new Error("No parser named " + name);
			}

			const users = classifiers.usingParsers([name]);
			const parserUsers = patterns.dependentsOf(name);
			patterns.removeParser(name);
			scopes.parsers.delete(name);
			classifiers.rebuild();
			definitionsChanged("parser", name, context);

			return {
				removed: name,
				now_broken: users.length || parserUsers.length ? { classifiers: users, parsers: parserUsers } : undefined
			};
		},

		listParsers: () => {
			return {
				parsers: patterns.listParsers().map((def) => {
					return {
						name: def.name,
						scope: scopes.parsers.get(def.name) || "project",
						template: def.template,
						regex: def.regex,
						convert: def.convert,
						description: def.description,
						used_by: classifiers.usingParsers([def.name])
					};
				}),
				builtin_parsers: patterns.listBuiltinParsers(),
				builtin_types: patterns.listBuiltins(),
				filters: patterns.listFilters()
			};
		},

		// classifiers -----------------------------------------------------

		testClassifier: dryRun.testClassifier,

		defineClassifier: (input, context) => {
			const scope = scopeOf(input.scope);
			const previous = classifiers.has(input.name);
			const def = classifiers.define(Object.assign({}, input, { scope }));
			let reprocessed = null;

			if (previous) {
				reprocessed = reclassifyEvents(classifiers.subtree(def.name));
			}

			const parentNode = def.parent ? classifiers.get(def.parent) : null;
			const rerouted = parentNode && !parentNode.def.envelope ? rerouteEvents(def.parent) : null;
			const retro = reclassifyQueue();
			definitionsChanged("classifier", def.name, context);
			const node = classifiers.get(def.name);
			const shadowed = !def.parent && retro.absorbed === 0 ? shadowedBy(node) : null;

			return {
				warning: shadowed ? shadowed.count + " queued record(s) match this template but are claimed first by envelope '" +
					shadowed.envelope + "' (the first matching top-level classifier wins). Define it with parent: \"" + shadowed.envelope + "\" instead." : undefined,
				classifier: def.name,
				replaced: previous || undefined,
				scope,
				fields: classifiers.fieldTypes(def.name),
				prefilter_literal: node.compiled.literal || null,
				reprocessed_events: reprocessed || undefined,
				moved_from_parent: rerouted && Object.keys(rerouted).length ? rerouted : undefined,
				retro
			};
		},

		removeClassifier: (name, context) => {
			if (!classifiers.has(name)) {
				throw new Error("No classifier named " + name);
			}

			const names = classifiers.subtree(name);
			const events = metrics.events(names).filter((event) => {
				return event.raw !== undefined;
			});
			metrics.dropClassifiers(names);
			classifiers.remove(name);
			const outcome = { removed: names, returned_to_queue: 0, reclassified: 0 };

			events.forEach((event) => {
				const record = { raw: event.raw, t: event.ingest_t || event.t, source: event.source, labels: event.labels, assembled: event.assembled };
				const result = classifyStored(record);

				if (result && result.classified) {
					recordEvent(record, result, false);
					outcome.reclassified++;
					return;
				}

				recordUnclassified(record, result, false);
				counters.classified--;
				counters.unclassified++;
				outcome.returned_to_queue++;
			});

			definitionsChanged("classifier", name, context);
			return outcome;
		},

		reclassify: (selector, context) => {
			const names = classifiers.resolve(selector);
			const outcome = reclassifyEvents(names);
			const retro = reclassifyQueue();
			definitionsChanged("classifier", selector || "*", context);
			return Object.assign(outcome, { queue_retro: retro });
		},

		listClassifiers: (args) => {
			const a = args || {};
			const names = a.classifier ? classifiers.resolve(a.classifier) : null;

			return {
				classifiers: classifiers.nodes().filter((node) => {
					return !names || names.indexOf(node.name) !== -1;
				}).map((node) => {
					const stats = metrics.stats(node.name);
					const out = Object.assign({}, serialiseClassifier(node.def), {
						scope: node.def.scope,
						count: stats ? stats.count : 0,
						backlog: stats && stats.backlog ? stats.backlog : undefined,
						rate_1m: Math.round(metrics.rate(node.name, 60) * 100) / 100,
						rate_5m: Math.round(metrics.rate(node.name, 300) * 100) / 100,
						last_seen: stats && stats.last ? new Date(stats.last).toISOString() : null,
						stored: metrics.storedCount([node.name]),
						children: node.children.map((child) => {
							return child.name;
						}),
						error: node.error || undefined
					});

					if (!a.verbose) {
						delete out.description;
					}

					if (a.with_fields) {
						out.fields = classifiers.fieldTypes(node.name);
					}

					if (a.spark) {
						out.spark_60m = metrics.spark(node.name, 60);
					}

					return out;
				})
			};
		},

		// alarms ----------------------------------------------------------

		defineAlarm: (input, context) => {
			const scope = scopeOf(input.scope);
			let backfill = null;
			let seed = null;
			const def = Object.assign({}, input, { scope, backfill: undefined });

			if (input.backfill) {
				const names = def.kind === "sequence" ? classifiers.resolve([def.params.first, def.params.then]) : classifiers.resolve(def.classifier);
				const events = metrics.events(names);
				const result = core.alarms.backfill(def, events);
				seed = result.seen;
				backfill = { evaluated: events.length, would_fire: result.would_fire, firings: result.firings, learned_values: result.learned_values };
			}

			const alarm = core.alarms.define(def, seed && seed.length ? seed : null);
			definitionsChanged("alarm", alarm.name, context);
			return { alarm: alarm.name, scope, kind: alarm.kind, backfill: backfill || undefined };
		},

		removeAlarm: (name, context) => {
			if (!core.alarms.remove(name)) {
				throw new Error("No alarm named " + name);
			}

			definitionsChanged("alarm", name, context);
			return { removed: name };
		},

		listAlarms: () => {
			return { alarms: core.alarms.list() };
		},

		alarmHistory: (args) => {
			return { firings: core.alarms.history(args) };
		},

		// sources ---------------------------------------------------------

		addSource: (input, context) => {
			const scope = scopeOf(input.scope);
			const viaTool = !context || context.origin !== "cli";
			const def = core.sources.add(Object.assign({}, input, { scope, origin: viaTool ? "tool" : "cli" }), { viaTool });
			definitionsChanged("source", def.name, context);
			return { source: def.name, type: def.type, persisted: viaTool };
		},

		/**
		 * Change some options of an existing source and restart it with them.
		 * A null value removes an option (e.g. demux: null). A paused source
		 * stays paused; its origin and scope are kept.
		 * @param {{ name: string }} input the name plus the options to change
		 */
		updateSource: (input, context) => {
			const entry = core.sources.get(input.name);

			if (!entry) {
				throw new Error("No source named " + input.name);
			}

			const before = entry.def;
			const merged = Object.assign({}, before);
			const changed = Object.keys(input).filter((key) => {
				return key !== "name" && key !== "origin" && key !== "scope";
			});

			changed.forEach((key) => {
				if (input[key] === null) {
					delete merged[key];
				} else {
					merged[key] = input[key];
				}
			});

			// Only a new command (or a switch to command) counts as adding one under --no-commands.
			const newCommand = merged.type === "command" && (merged.command !== before.command || before.type !== "command");
			const viaTool = (!context || context.origin !== "cli") && newCommand;
			const paused = entry.state === "paused";
			const def = core.sources.add(merged, { viaTool, paused });
			definitionsChanged("source", def.name, context);
			return { updated: def.name, changed, state: paused ? "paused" : "restarted" };
		},

		removeSource: (name, context) => {
			if (!core.sources.remove(name)) {
				throw new Error("No source named " + name);
			}

			definitionsChanged("source", name, context);
			return { removed: name };
		},

		restartSource: (name) => {
			core.sources.restart(name);
			return { restarted: name };
		},

		startSource: (name) => {
			core.sources.resume(name);
			return { started: name };
		},

		listSources: () => {
			return {
				sources: core.sources.list().map((entry) => {
					const perSource = counters.bySource.get(entry.name) || { classified: 0, unclassified: 0 };
					const total = perSource.classified + perSource.unclassified;
					return Object.assign(entry, {
						classified_pct: total ? Math.round(perSource.classified / total * 1000) / 10 : null
					});
				})
			};
		},

		wait: waiter.wait,

		ingestLines: (lines, sourceName, labels) => {
			const count = core.sources.ingest(lines, sourceName, labels);
			flushAllPending(sourceName || "ingest");
			return { ingested: count, source: sourceName || "ingest" };
		},

		// visualizations & dashboards ------------------------------------

		defineView: (kind, input, context) => {
			const map = kind === "dashboard" ? scopes.dashboards : scopes.visualizations;

			if (!input || !VIEW_NAME_RE.test(input.name || "")) {
				throw new Error(kind + " name must match " + VIEW_NAME_RE);
			}

			if (kind === "visualization") {
				const types = ["bar", "histogram", "line", "area", "heatmap", "metric", "table"];

				if (types.indexOf(input.type) === -1) {
					throw new Error("visualization type must be one of " + types.join(", "));
				}
			} else if (!Array.isArray(input.panels)) {
				throw new Error("dashboard needs panels: [{ visualization: name, w?: 1-12, h?: rows }]");
			} else {
				input.panels.forEach((panel) => {
					if (!scopes.visualizations.has(panel.visualization)) {
						throw new Error("Dashboard panel references unknown visualization '" + panel.visualization + "'");
					}
				});
			}

			const def = Object.assign({}, input, { scope: scopeOf(input.scope) });
			map.set(def.name, def);
			definitionsChanged(kind, def.name, context);
			return { [kind]: def.name, url_path: "/" + (kind === "dashboard" ? "dashboards" : "visualize") + "/" + encodeURIComponent(def.name) };
		},

		removeView: (kind, name, context) => {
			const map = kind === "dashboard" ? scopes.dashboards : scopes.visualizations;

			if (!map.delete(name)) {
				throw new Error("No " + kind + " named " + name);
			}

			definitionsChanged(kind, name, context);
			return { removed: name };
		},

		listViews: (kind) => {
			const map = kind === "dashboard" ? scopes.dashboards : scopes.visualizations;
			return Array.from(map.values());
		},

		// unclassified ----------------------------------------------------

		getUnclassified: (args) => {
			const a = args || {};

			if (a.cluster) {
				const cluster = clusterer.get(a.cluster);

				if (!cluster) {
					throw new Error("No unclassified cluster " + a.cluster + " (it may have been absorbed)");
				}

				return clusterer.describe(cluster, a.examples || 20);
			}

			const list = clusterer.list({
				sort: a.sort,
				since: parseTime(a.since),
				source: a.source,
				min_count: a.min_count,
				envelope: a.envelope,
				kind: a.kind
			});
			const limit = a.limit || 20;
			const offset = a.cursor ? parseInt(a.cursor, 10) || 0 : 0;
			const stats = clusterer.stats();

			return {
				queue: { clusters: list.length, records: stats.pending, residual_records: stats.residual || undefined, buffered: stats.buffered, evicted_records: stats.evicted_records || undefined, evicted_clusters: stats.evicted_clusters || undefined },
				clusters: list.slice(offset, offset + limit).map((cluster) => {
					const described = clusterer.describe(cluster);

					if (!a.verbose) {
						delete described.spark_30m;
						delete described.labels;
						described.examples = described.examples.slice(-2).map((example) => {
							return example.body !== undefined ? example.body : example.raw;
						});
					}

					return described;
				}),
				next_cursor: offset + limit < list.length ? String(offset + limit) : null
			};
		},

		/** Turn a cluster into a count-only ignore classifier (SPEC.md §6). */
		ignoreCluster: (id, context, scope) => {
			const cluster = clusterer.get(id);

			if (!cluster) {
				throw new Error("No unclassified cluster " + id);
			}

			const described = clusterer.describe(cluster);

			if (cluster.residual) {
				return engine.defineClassifier({
					name: "ignore." + id,
					parent: cluster.residual.classifier,
					on: cluster.residual.field,
					template: described.suggested_template,
					description: "ignored residual " + cluster.residual.field + ": " + cluster.shape.slice(0, 100),
					tags: ["ignore"],
					scope: scope || "project"
				}, context);
			}

			const def = {
				name: "ignore." + id,
				template: described.suggested_template,
				store: "count",
				description: "ignored: " + cluster.shape.slice(0, 120),
				tags: ["ignore"],
				scope: scope || "project"
			};

			if (cluster.envelope) {
				def.parent = cluster.envelope;
			}

			return engine.defineClassifier(def, context);
		},

		// notifications ---------------------------------------------------

		/** Ingest-time redaction settings; `test` previews the effect on a sample text. */
		setRedaction: (change, context) => {
			const c = change || {};
			const settings = Object.keys(c).filter((key) => {
				return key !== "test";
			}).length ? redaction.configure(c) : redaction.settings();

			if (Object.keys(c).some((key) => {
				return key !== "test";
			})) {
				definitionsChanged("redaction", "settings", context);
			}

			return Object.assign({ available_builtin: Object.keys(redaction.BUILTINS) }, settings, c.test !== undefined ? { test: redaction.apply(String(c.test)) } : {});
		},

		setNotifications: (change, context) => {
			const result = notifier.configure(change || {});
			definitionsChanged("notifications", "settings", context);
			return result;
		},

		// overview --------------------------------------------------------

		stats: overview.stats,

		definitionsExport: (args) => {
			const a = args || {};
			const snap = snapshot();
			const pick = (data) => {
				const out = {};
				["parsers", "classifiers", "alarms", "visualizations", "dashboards"].forEach((section) => {
					if (data[section].length) {
						out[section] = data[section];
					}
				});

				if (a.include_sources && data.sources.length) {
					out.sources = data.sources;
				}

				return out;
			};

			if (a.scope) {
				return pick(snap[a.scope]);
			}

			const merged = emptyState();
			["parsers", "classifiers", "alarms", "sources", "visualizations", "dashboards"].forEach((section) => {
				merged[section] = snap.global[section].concat(snap.project[section]);
			});

			return pick(merged);
		},

		/** Import a pack. Order: parsers, classifiers (parents first), alarms, views. */
		definitionsImport: (pack, context) => {
			const scope = scopeOf(pack.scope);
			const result = { imported: {}, errors: [] };
			const count = (section) => {
				result.imported[section] = (result.imported[section] || 0) + 1;
			};

			const apply = (section, list, fn) => {
				(list || []).forEach((item) => {
					try {
						fn(Object.assign({}, item, { scope }));
						count(section);
					} catch (e) {
						result.errors.push(section + " " + (item && item.name) + ": " + e.message);
					}
				});
			};

			const parsers = orderParsers(pack.parsers || []);
			apply("parsers", parsers, (def) => {
				patterns.defineParser(Object.assign({}, def, { scope: undefined }));
				scopes.parsers.set(def.name, scope);
			});

			apply("classifiers", orderClassifiers(pack.classifiers || []), (def) => {
				classifiers.define(def);
			});
			apply("alarms", pack.alarms, (def) => {
				core.alarms.define(def);
			});
			apply("visualizations", pack.visualizations, (def) => {
				scopes.visualizations.set(def.name, def);
			});
			apply("dashboards", pack.dashboards, (def) => {
				scopes.dashboards.set(def.name, def);
			});

			if (pack.sources && context && context.allowSources) {
				apply("sources", pack.sources, (def) => {
					engine.addSource(def, context);
				});
			}

			result.retro = reclassifyQueue();
			definitionsChanged("pack", "import", context);
			return result;
		},

		// lifecycle -------------------------------------------------------

		start: (startOptions) => {
			const so = startOptions || {};
			core.state = createState({
				projectFile: settings.STATE_FILE,
				globalFile: settings.NO_GLOBAL ? null : settings.GLOBAL_STATE_FILE,
				onExternalChange: () => {
					log("state file changed on disk, reloading definitions");
					engine.reload();
					notifier.notify({ kind: "definitions", level: "info", content: "State file edited on disk; definitions reloaded.", meta: { kind: "definitions" } });
				},
				log
			});
			core.state.setSnapshot(snapshot);
			loadDefinitions(true);
			(so.sources || []).forEach((def) => {
				try {
					engine.addSource(def, { origin: "cli" });
				} catch (e) {
					counters.loadErrors.push("source " + def.name + ": " + e.message);
				}
			});
			core.alarms.start();

			if (so.watch !== false) {
				core.state.watch();
			}

			if (counters.loadErrors.length) {
				log("load errors: " + counters.loadErrors.join("; "));
			}
		},

		/** Re-read the state files and re-apply all definitions. */
		reload: () => {
			const before = new Set(classifiers.nodes().map((node) => {
				return node.name;
			}));
			if (loadDefinitions(false) === false) {
				return;
			}

			const after = new Set(classifiers.nodes().map((node) => {
				return node.name;
			}));
			const gone = Array.from(before).filter((name) => {
				return !after.has(name);
			});

			if (gone.length) {
				metrics.dropClassifiers(gone);
			}

			reclassifyQueue();
			emitter.emit("definitions", { kind: "reload" });
		},

		stop: () => {
			flushAllPending();
			core.alarms.stop();
			notifier.stop();
			core.sources.stopAll();

			if (core.state) {
				core.state.saveNow();
				core.state.close();
			}
		},

		flush: () => {
			flushAllPending();
			notifier.flushDigest();

			if (core.state) {
				core.state.saveNow();
			}
		},

		internals: { patterns, classifiers, clusterer, metrics }
	};

	// ---------------------------------------------------------- wiring

	core.alarms = createAlarms({
		historySize: settings.ALARM_HISTORY,
		now,
		onStateChange: () => {
			persist();
		},
		sourceActivity: (pattern) => {
			return core.sources.activity(pattern);
		},
		knownValues: (classifier, field) => {
			return classifiers.resolve(classifier).reduce((acc, name) => {
				return acc.concat(metrics.knownValues(name, field));
			}, []);
		},
		onFire: (firing) => {
			const content = "ALARM " + firing.alarm + ": " + firing.text + (firing.message ? " (" + firing.message + ")" : "") +
				(firing.sample && firing.sample.raw ? "\n  e.g. " + String(firing.sample.raw).slice(0, 300) : "");
			notifier.notify({
				kind: "alarm",
				level: "warning",
				content,
				meta: { kind: "alarm", alarm: firing.alarm, alarm_kind: firing.kind, value: String(firing.value) }
			});
			emitter.emit("alarm", firing);
		}
	});

	core.sources = createSources({
		allowCommands: !settings.NO_COMMANDS,
		now,
		onRecord: ingest,
		onStatus: (change) => {
			emitter.emit("source", change);

			if (change.change === "exited" || change.change === "error") {
				notifier.notify({
					kind: "source",
					level: "warning",
					content: "Source " + change.source + " " + change.change +
						(change.code !== undefined && change.code !== null ? " (code " + change.code + ")" : "") +
						(change.error ? ": " + change.error : "") +
						(change.stderr_tail ? "\n" + change.stderr_tail : ""),
					meta: { kind: "source", source: change.source, change: change.change }
				});
			}
		}
	});

	notifier.setDigestBuilder(createDigest(core, () => {
		return engine.stats().classified_ratio.last_5m;
	}).build);


	return engine;
};

module.exports = {
	createEngine
};