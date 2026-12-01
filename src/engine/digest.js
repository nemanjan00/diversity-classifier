const DIGEST_TOP = 10;
const DIGEST_SHAPE_MAX = 160;

/*
 * The unclassified digest (SPEC.md §9): new and grown clusters since the last
 * one, as a single notification the notifier sends when the queue goes quiet.
 */

/**
 * @param {object} core shared engine context (see createEngine)
 * @param {function(): ?number} classifiedLast5m classified ratio over the last five minutes
 */
const createDigest = (core, classifiedLast5m) => {
	const clusterer = core.clusterer;

	const build = (digestSettings) => {
		const all = clusterer.all();
		const fresh = all.filter((cluster) => {
			return cluster.notifiedCount === 0;
		});
		const grown = all.filter((cluster) => {
			return cluster.notifiedCount > 0 && cluster.count >= cluster.notifiedCount * digestSettings.growthFactor;
		});

		if (!fresh.length && !grown.length) {
			return null;
		}

		const report = fresh.concat(grown).sort((a, b) => {
			return b.count - a.count;
		});
		report.forEach((cluster) => {
			cluster.notifiedCount = cluster.count;
		});

		const stats = clusterer.stats();
		const ratio = classifiedLast5m();
		const lines = report.slice(0, DIGEST_TOP).map((cluster) => {
			const shape = cluster.shape.length > DIGEST_SHAPE_MAX ? cluster.shape.slice(0, DIGEST_SHAPE_MAX) + "…" : cluster.shape;
			const tag = cluster.notifiedCount === cluster.count && fresh.indexOf(cluster) !== -1 ? "new" : "grew";
			const where = cluster.residual ? " (" + cluster.residual.classifier + " · unmatched " + cluster.residual.field + ")" : (cluster.envelope ? " (" + cluster.envelope + ")" : "");
			return "  [" + cluster.id + "] " + tag + " ×" + cluster.count + where + "  " + shape;
		});
		const more = report.length > DIGEST_TOP ? "\n  … and " + (report.length - DIGEST_TOP) + " more" : "";
		const header = "Unclassified: " + fresh.length + " new, " + grown.length + " grown cluster(s). Queue: " +
		stats.clusters + " clusters / " + stats.pending + " records" +
		(ratio !== null ? "; classified last 5m: " + Math.round(ratio * 1000) / 10 + "%" : "") + ".";

		return {
			kind: "unclassified",
			level: "info",
			content: header + "\n" + lines.join("\n") + more + "\nInspect with get_unclassified; absorb with test_classifier → define_classifier.",
			meta: { kind: "unclassified", new_clusters: String(fresh.length), grown_clusters: String(grown.length), queue_clusters: String(stats.clusters) }
		};
	};

	return {
		build
	};
};

module.exports = {
	createDigest
};
