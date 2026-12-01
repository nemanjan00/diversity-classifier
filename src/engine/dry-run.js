const childBody = require("../classifier").childBody;

const SAMPLE_MATCHES = 5;
const NEAR_MISSES = 5;

/*
 * Dry run (SPEC.md §5.6): match a classifier definition against given lines or
 * the queue without storing it, with near misses explained.
 */

/**
 * @param {object} core shared engine context (see createEngine)
 */
const createDryRun = (core) => {
	const classifiers = core.classifiers;
	const clusterer = core.clusterer;

	/**
	 * Dry run (SPEC.md §5.6).
	 * @param {object} input classifier definition (not stored)
	 * @param {{ lines?: string[], cluster?: string, limit?: number }} opts
	 */
	const testClassifier = (input, opts) => {
		const o = opts || {};
		const prepared = classifiers.prepare(Object.assign({}, input, { name: input.name || "__test__" }));
		const def = prepared.def;
		const compiled = prepared.compiled;
		const chain = [];
		let cursor = def.parent ? classifiers.get(def.parent) : null;

		while (cursor) {
			chain.unshift(cursor);
			cursor = cursor.parentNode;
		}

		const textFor = (record) => {
			const assembled = record.assembled;

			if (assembled && def.parent === assembled.envelope && !def.on) {
				const envelopeNode = classifiers.get(assembled.envelope);
				const body = envelopeNode ? assembled.fields[envelopeNode.def.body] : undefined;

				if (body !== undefined && body !== null) {
					return { text: childBody(body), inherited: assembled.fields };
				}
			}

			const raw = record.raw;
			let fields = {};
			let text = raw;
			let parentNode = null;
			const ok = chain.every((node) => {
				if (!node.compiled) {
					return false;
				}

				const nodeText = parentNode ? (node.def.on ? fields[node.def.on] : (parentNode.def.envelope ? childBody(fields[parentNode.def.body]) : raw)) : raw;

				if (nodeText === undefined || nodeText === null) {
					return false;
				}

				const m = node.compiled.match(String(nodeText));

				if (!m) {
					return false;
				}

				fields = Object.assign({}, fields, m.fields);
				parentNode = node;
				return true;
			});

			if (!ok) {
				return null;
			}

			if (parentNode) {
				if (def.on) {
					text = fields[def.on];
				} else if (parentNode.def.envelope) {
					text = childBody(fields[parentNode.def.body]);
				}
			}

			return text === undefined || text === null ? null : { text: String(text), inherited: fields };
		};

		let samples = null;
		let fromQueue = false;

		if (o.lines && o.lines.length) {
			samples = o.lines.map((raw) => {
				return { raw: String(raw) };
			});
		} else if (o.cluster) {
			if (!clusterer.get(o.cluster)) {
				throw new Error("No unclassified cluster " + o.cluster);
			}

			samples = clusterer.recordsOf(o.cluster);
			fromQueue = true;
		} else {
			samples = clusterer.records();
			fromQueue = true;
		}

		const matches = [];
		const nearMisses = [];
		const parentMisses = [];
		const clustersHit = new Map();

		samples.forEach((record) => {
			const target = textFor(record);

			if (!target) {
				if (parentMisses.length < NEAR_MISSES) {
					parentMisses.push(record.raw.slice(0, 300));
				}

				return;
			}

			const m = compiled.match(target.text);

			if (m) {
				matches.push({ record, fields: Object.assign({}, target.inherited, m.fields) });

				if (record.clusterId) {
					clustersHit.set(record.clusterId, (clustersHit.get(record.clusterId) || 0) + 1);
				}

				return;
			}

			if (nearMisses.length < NEAR_MISSES && (compiled.prefilter(target.text) || o.lines)) {
				nearMisses.push(Object.assign({ text: target.text.slice(0, 300) }, compiled.diagnose(target.text)));
			}
		});

		return {
			tested: samples.length,
			matched: matches.length,
			source: fromQueue ? (o.cluster ? "cluster " + o.cluster : "unclassified queue") : "given lines",
			would_absorb: fromQueue ? matches.length : undefined,
			clusters_hit: clustersHit.size ? Object.fromEntries(clustersHit) : undefined,
			prefilter_literal: compiled.literal || null,
			field_types: Object.assign({}, chain.reduce((acc, node) => {
				return Object.assign(acc, node.compiled ? node.compiled.fieldTypes : {});
			}, {}), compiled.fieldTypes),
			sample_matches: matches.slice(0, o.limit || SAMPLE_MATCHES).map((match) => {
				return { fields: match.fields, raw: match.record.raw.slice(0, 300) };
			}),
			near_misses: nearMisses.length ? nearMisses : undefined,
			parent_did_not_match: parentMisses.length ? parentMisses : undefined
		};
	};

	return {
		testClassifier
	};
};

module.exports = {
	createDryRun
};
