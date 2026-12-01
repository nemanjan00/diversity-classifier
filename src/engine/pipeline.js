const maskValues = require("../redaction").maskValues;
const MASK = require("../redaction").MASK;

/*
 * The ingest pipeline (SPEC.md §3): redact, classify, join envelope multiline,
 * then record an event (and its residual) or queue the record as unclassified.
 * Live records fire alarms and emit; stored ones (retro, moves) do not.
 */

/**
 * @param {object} core shared engine context (see createEngine)
 */
const createPipeline = (core) => {
	const emitter = core.emitter;
	const classifiers = core.classifiers;
	const clusterer = core.clusterer;
	const metrics = core.metrics;
	const notifier = core.notifier;
	const redaction = core.redaction;
	const counters = core.counters;
	const rates = core.rates;

	const multiline = { pending: new Map(), regexes: new Map() };

	const sourceCounters = (name) => {
		if (!counters.bySource.has(name)) {
			counters.bySource.set(name, { classified: 0, unclassified: 0 });
		}

		return counters.bySource.get(name);
	};

	// ------------------------------------------------------------------ ingest

	/** Field-level redaction: classifiers in the path may list fields to mask (value and raw occurrences). */
	const redactFields = (result, raw) => {
		const names = result.path.reduce((acc, name) => {
			const node = classifiers.get(name);
			return node && node.def.redact ? acc.concat(node.def.redact) : acc;
		}, []);

		if (!names.length) {
			return { fields: result.fields, raw };
		}

		const fields = Object.assign({}, result.fields);
		const values = [];
		Object.keys(fields).forEach((key) => {
			const hit = names.some((name) => {
				return key === name || key.indexOf(name + ".") === 0;
			});

			if (hit && fields[key] !== undefined && fields[key] !== null) {
				values.push(fields[key]);
				fields[key] = MASK;
			}
		});

		return { fields, raw: maskValues(raw, values) };
	};

	/**
	 * @param {object} record
	 * @param {object} result classification result
	 * @param {boolean} live fire core.alarms / emit
	 * @param {string[]} [alreadyCounted] path nodes whose aggregates already include this record (moving an event)
	 */
	const recordEvent = (record, result, live, alreadyCounted) => {
		const leaf = result.node;
		const redacted = redactFields(result, record.raw);
		const event = metrics.record({
			t: result.time || record.t,
			ingest_t: record.t,
			source: record.source,
			labels: record.labels || {},
			classifier: leaf.name,
			path: result.path,
			fields: redacted.fields,
			raw: redacted.raw,
			assembled: record.assembled
		}, leaf.def.store, { alreadyCounted });

		if (live) {
			core.alarms.onEvent(event);
			emitter.emit("event", event);
		}

		return event;
	};

	/**
	 * Residual clustering (SPEC.md §6): a classifier with `residual: field`
	 * whose children did not match sends that field's value to the queue as a
	 * residual cluster. The event itself is already recorded on the classifier.
	 */
	const addResidual = (record, result, live) => {
		const node = result.node;
		const field = node.def.residual;

		if (!field) {
			return;
		}

		const value = result.fields[field];

		if (value === undefined || value === null || value === "") {
			return;
		}

		const entry = {
			raw: record.raw,
			t: record.t,
			source: record.source,
			labels: record.labels || {},
			envelope: null,
			body: null,
			assembled: record.assembled,
			residual: { classifier: node.name, field, value: String(value) }
		};
		const added = clusterer.add(entry);

		if (live) {
			notifier.touchDigest();
			emitter.emit("residual", { record: entry, cluster: added.cluster.id, isNew: added.isNew });
		}
	};

	/** Move a parent's stored events to children that now match them (new route defined). */
	const rerouteEvents = (parentName) => {
		const events = metrics.events([parentName]).filter((event) => {
			return event.classifier === parentName && event.raw !== undefined;
		});
		const moved = {};

		events.forEach((event) => {
			const record = { raw: event.raw, t: event.ingest_t || event.t, source: event.source, labels: event.labels, assembled: event.assembled };
			const result = classifyStored(record);

			if (!result || !result.classified || result.node.name === parentName || result.path.indexOf(parentName) === -1) {
				return;
			}

			metrics.removeEvents([event]);
			recordEvent(record, result, false, event.path);
			moved[result.node.name] = (moved[result.node.name] || 0) + 1;
		});

		return moved;
	};

	const recordUnclassified = (record, result, live) => {
		const entry = {
			raw: record.raw,
			t: record.t,
			source: record.source,
			labels: record.labels || {},
			envelope: result ? result.envelope : null,
			body: result ? result.body : null,
			assembled: record.assembled
		};
		const added = clusterer.add(entry);

		if (live) {
			core.alarms.onUnclassified(entry);
			notifier.touchDigest();
			emitter.emit("unclassified", { record: entry, cluster: added.cluster.id, isNew: added.isNew });
		}

		return added;
	};

	/**
	 * Classify a stored record (queue entry or event). Records assembled by
	 * an envelope's multiline rule are continued from that envelope with
	 * their joined body; others go through the full tree.
	 */
	const classifyStored = (record) => {
		if (record.assembled) {
			const continued = classifiers.continueFrom(record.assembled.envelope, record.assembled.fields, record);

			if (continued) {
				return continued;
			}
		}

		const result = classifiers.classify(record);

		if (result && result.multiline) {
			return classifiers.continueFrom(result.node.name, result.fields, record);
		}

		return result;
	};

	const multilineRegex = (node) => {
		const cfg = node.def.multiline;
		const cached = multiline.regexes.get(node.name);

		if (cached && cached.cfg === cfg) {
			return cached.re;
		}

		const re = new RegExp(cfg.start || cfg.continue);
		multiline.regexes.set(node.name, { cfg, re });
		return re;
	};

	const flushPending = (key) => {
		const pending = multiline.pending.get(key);

		if (!pending) {
			return;
		}

		clearTimeout(pending.timer);
		multiline.pending.delete(key);
		const fields = Object.assign({}, pending.fields);
		fields[pending.bodyField] = pending.bodies.join("\n");
		const record = Object.assign({}, pending.record, {
			raw: pending.raws.join("\n"),
			assembled: { envelope: pending.envelope, fields }
		});
		finalize(record, classifyStored(record));
	};

	const flushAllPending = (source) => {
		Array.from(multiline.pending.keys()).forEach((key) => {
			if (!source || multiline.pending.get(key).record.source === source) {
				flushPending(key);
			}
		});
	};

	/** Envelope multiline (SPEC.md §5.4): join continuation bodies per stream + group_by key. */
	const pushMultiline = (record, result) => {
		const node = result.node;
		const cfg = node.def.multiline;
		const bodyField = node.def.body;
		const body = result.fields[bodyField] === undefined || result.fields[bodyField] === null ? "" : String(result.fields[bodyField]);
		const groupValues = cfg.group_by.map((field) => {
			return result.fields[field] === undefined ? "" : String(result.fields[field]);
		});
		const key = [node.name, record.source, JSON.stringify(record.labels || {})].concat(groupValues).join("\u0001");
		const re = multilineRegex(node);
		const isContinuation = cfg.start ? !re.test(body) : re.test(body);
		const pending = multiline.pending.get(key);

		const schedule = (entry) => {
			clearTimeout(entry.timer);
			entry.timer = setTimeout(() => {
				flushPending(key);
			}, cfg.flush_ms);

			if (entry.timer.unref) {
				entry.timer.unref();
			}
		};

		if (isContinuation && pending && pending.bodies.length < cfg.max_lines) {
			pending.bodies.push(body);
			pending.raws.push(record.raw);
			schedule(pending);
			return;
		}

		if (pending) {
			flushPending(key);
		}

		const entry = { envelope: node.name, bodyField, fields: result.fields, record, bodies: [body], raws: [record.raw], timer: null };
		multiline.pending.set(key, entry);
		schedule(entry);
	};

	/** One record from a source. record: { raw, t, source, labels } */
	const ingest = (input) => {
		const raw = redaction.apply(input.raw);
		const record = raw === input.raw ? input : Object.assign({}, input, { raw });
		const result = classifiers.classify(record);

		if (result && result.multiline) {
			pushMultiline(record, result);
			return;
		}

		finalize(record, result);
	};

	/** Count and route a complete (possibly assembled) record. */
	const finalize = (record, result) => {
		counters.records++;
		rates.records.add(record.t);
		const perSource = sourceCounters(record.source);

		if (result && result.classified) {
			counters.classified++;
			perSource.classified++;
			rates.classified.add(record.t);
			recordEvent(record, result, true);
			addResidual(record, result, true);
			return;
		}

		counters.unclassified++;
		perSource.unclassified++;

		if (result) {
			counters.envelopeOnly++;
		}

		recordUnclassified(record, result, true);
	};

	return {
		ingest,
		finalize,
		recordEvent,
		recordUnclassified,
		rerouteEvents,
		classifyStored,
		flushAllPending
	};
};

module.exports = {
	createPipeline
};
