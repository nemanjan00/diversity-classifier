const DIGEST_SHAPE_MAX = 160;

/*
 * The `stats` overview: counters, rates, queue, classifiers, alarms, sources.
 */

/**
 * @param {object} core shared engine context (see createEngine)
 */
const createOverview = (core) => {
	const now = core.now;
	const classifiers = core.classifiers;
	const clusterer = core.clusterer;
	const metrics = core.metrics;
	const notifier = core.notifier;
	const counters = core.counters;
	const rates = core.rates;

	const stats = () => {
		const queue = clusterer.stats();
		const recent = rates.records.sum(300);
		const recentClassified = rates.classified.sum(300);
		const nodes = classifiers.nodes();
		const disabled = nodes.filter((node) => {
			return node.error;
		});

		return {
			uptime_s: Math.round((now() - counters.startedAt) / 1000),
			records: {
				total: counters.records,
				classified: counters.classified,
				unclassified: counters.unclassified,
				envelope_only: counters.envelopeOnly || undefined,
				rate_1m: Math.round(rates.records.sum(60) / 60 * 100) / 100
			},
			classified_ratio: {
				all_time: counters.records ? Math.round(counters.classified / counters.records * 1000) / 1000 : null,
				last_5m: recent ? Math.round(recentClassified / recent * 1000) / 1000 : null
			},
			queue: {
				clusters: queue.clusters,
				records: queue.pending,
				residual_records: queue.residual || undefined,
				buffered: queue.buffered,
				evicted: queue.evicted_records || undefined,
				top: clusterer.list({ sort: "count" }).slice(0, 5).map((cluster) => {
					return { id: cluster.id, count: cluster.count, shape: cluster.shape.slice(0, DIGEST_SHAPE_MAX) };
				})
			},
			classifiers: nodes.length,
			top_classifiers: nodes.map((node) => {
				const stats = metrics.stats(node.name);
				return { name: node.name, count: stats ? stats.count : 0, rate_1m: Math.round(metrics.rate(node.name, 60) * 100) / 100 };
			}).sort((a, b) => {
				return b.count - a.count;
			}).slice(0, 10),
			events: metrics.totals(),
			alarms: core.alarms.list().filter((alarm) => {
				return alarm.state === "firing";
			}).map((alarm) => {
				return { name: alarm.name, last_fired: alarm.last_fired };
			}),
			sources: core.sources.list().map((entry) => {
				return { name: entry.name, state: entry.state, records: entry.records, last_record: entry.last_record, error: entry.error };
			}),
			disabled_definitions: disabled.length ? disabled.map((node) => {
				return { classifier: node.name, error: node.error };
			}) : undefined,
			load_errors: counters.loadErrors.length ? counters.loadErrors : undefined,
			notifications: notifier.settings()
		};
	};

	return {
		stats
	};
};

module.exports = {
	createOverview
};
