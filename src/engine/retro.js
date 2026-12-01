const SAMPLE_MATCHES = 5;
const DIGEST_SHAPE_MAX = 160;

/*
 * Retroactive classification (SPEC.md §5.5): whenever definitions change, the
 * queue and stored events are classified again against the current tree.
 */

/**
 * @param {object} core shared engine context (see createEngine)
 * @param {object} pipeline see createPipeline
 */
const createRetro = (core, pipeline) => {
	const emitter = core.emitter;
	const clusterer = core.clusterer;
	const metrics = core.metrics;
	const counters = core.counters;
	const rates = core.rates;

	const flushAllPending = pipeline.flushAllPending;
	const classifyStored = pipeline.classifyStored;
	const recordEvent = pipeline.recordEvent;
	const recordUnclassified = pipeline.recordUnclassified;

	const queueRatio = () => {
		const stats = clusterer.stats();
		return { clusters: stats.clusters, records: stats.pending };
	};

	/**
	 * Retroactive classification (SPEC.md §5.5): re-run the current tree over
	 * every buffered unclassified record. Matches leave the queue as events
	 * with their original timestamps (no alarms). Records whose envelope
	 * context changed are re-clustered.
	 */
	const reclassifyQueue = () => {
		flushAllPending();
		const before = queueRatio();
		const absorbed = [];
		const moved = [];
		const byClassifier = new Map();
		const sample = [];
		const residualResolved = [];

		clusterer.records().forEach((record) => {
			const result = classifyStored(record);

			if (record.residual) {
				const stillResidual = result && result.classified && result.node.name === record.residual.classifier &&
					result.node.def.residual === record.residual.field;

				if (!stillResidual) {
					residualResolved.push(record);
				}

				return;
			}

			if (result && result.classified) {
				absorbed.push({ record, leaf: result.node.name });
				rates.classified.add(record.t);
				recordEvent(record, result, false);
				byClassifier.set(result.node.name, (byClassifier.get(result.node.name) || 0) + 1);

				if (sample.length < SAMPLE_MATCHES) {
					sample.push({ classifier: result.node.name, fields: result.fields, raw: record.raw.slice(0, 300) });
				}

				return;
			}

			const envelopeBefore = record.envelope ? record.envelope.name : null;
			const envelopeAfter = result ? result.envelope.name : null;
			const bodyAfter = result ? result.body : null;

			if (envelopeBefore !== envelopeAfter || (result && bodyAfter !== record.body)) {
				moved.push({ record, result });
			}
		});

		const residualSummary = residualResolved.length ? clusterer.absorb(residualResolved) : [];
		const fromClusters = clusterer.absorb(absorbed.map((item) => {
			return item.record;
		}));

		fromClusters.forEach((summary) => {
			if (summary.backlog <= 0) {
				return;
			}

			const owners = new Map();
			absorbed.forEach((item) => {
				if (item.record.clusterId === summary.id) {
					owners.set(item.leaf, (owners.get(item.leaf) || 0) + 1);
				}
			});

			const owner = Array.from(owners.entries()).sort((a, b) => {
				return b[1] - a[1];
			})[0];

			if (owner) {
				metrics.addBacklog(owner[0], summary.backlog);
			}
		});

		if (moved.length) {
			clusterer.absorb(moved.map((item) => {
				return item.record;
			}));
			moved.forEach((item) => {
				recordUnclassified(item.record, item.result, false);
			});
		}

		counters.classified += absorbed.length;
		counters.unclassified -= absorbed.length;

		const after = queueRatio();
		const backlog = fromClusters.reduce((acc, summary) => {
			return acc + summary.backlog;
		}, 0);

		if (absorbed.length || moved.length) {
			emitter.emit("queue", { absorbed: absorbed.length, moved: moved.length });
		}

		return {
			absorbed: absorbed.length,
			by_classifier: Object.fromEntries(byClassifier),
			from_clusters: fromClusters.slice(0, 20).map((summary) => {
				return { id: summary.id, shape: summary.shape.slice(0, DIGEST_SHAPE_MAX), matched: summary.matched, remaining: summary.remaining, backlog: summary.backlog || undefined };
			}),
			reclustered_under_envelope: moved.length || undefined,
			residual_resolved: residualResolved.length ? {
				records: residualResolved.length,
				clusters: residualSummary.filter((summary) => {
					return summary.deleted;
				}).length
			} : undefined,
			backlog: backlog || undefined,
			sample,
			queue: { before, after }
		};
	};

	/** Re-run classification for stored raw events (SPEC.md §5.5 `reclassify`). */
	const reclassifyEvents = (names) => {
		const events = metrics.events(names).filter((event) => {
			return event.raw !== undefined;
		});
		metrics.dropClassifiers(names);
		const outcome = { reprocessed: events.length, classified: 0, unclassified: 0, by_classifier: {} };

		events.forEach((event) => {
			const record = { raw: event.raw, t: event.ingest_t || event.t, source: event.source, labels: event.labels, assembled: event.assembled };
			const result = classifyStored(record);

			if (result && result.classified) {
				recordEvent(record, result, false);
				outcome.classified++;
				outcome.by_classifier[result.node.name] = (outcome.by_classifier[result.node.name] || 0) + 1;
				return;
			}

			recordUnclassified(record, result, false);
			outcome.unclassified++;
			counters.classified--;
			counters.unclassified++;
		});

		return outcome;
	};

	/** Queued envelope records whose raw line the given top-level classifier would match. */
	const shadowedBy = (node) => {
		if (!node || !node.compiled) {
			return null;
		}

		const counts = new Map();
		clusterer.records().forEach((record) => {
			if (record.envelope && node.compiled.match(record.raw)) {
				counts.set(record.envelope.name, (counts.get(record.envelope.name) || 0) + 1);
			}
		});

		const top = Array.from(counts.entries()).sort((a, b) => {
			return b[1] - a[1];
		})[0];

		return top ? { envelope: top[0], count: top[1] } : null;
	};

	return {
		reclassifyQueue,
		reclassifyEvents,
		shadowedBy
	};
};

module.exports = {
	createRetro
};
