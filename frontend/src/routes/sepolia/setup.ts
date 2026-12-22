import { env } from '$env/dynamic/public';

/** Pimlico sends and sponsors every operation, so without a key nothing can leave the page. */
export function canSend(): boolean {
	return Boolean(env.PUBLIC_PIMLICO_API_KEY);
}

/**
 * Without PUBLIC_INDEXER_URL the feed tries localhost, which is right only while the page is
 * served from there too. A hosted page would be probing the visitor's own machine.
 */
export function hasIndexer(): boolean {
	return (
		Boolean(env.PUBLIC_INDEXER_URL) ||
		['localhost', '127.0.0.1', '[::1]'].includes(location.hostname)
	);
}
