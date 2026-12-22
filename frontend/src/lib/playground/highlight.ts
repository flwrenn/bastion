export type Token = { text: string; kind: 'plain' | 'keyword' | 'value' | 'comment' };

const PATTERN =
	/\b(?:if|return|function|internal|view|returns|storage|calldata|bytes\d*|uint\d*|address)\b|\b(?:false|true|0x[\da-f]+|\d+)\b/gi;

/** Split a line of Solidity into coloured pieces. Enough for this contract, not a parser. */
export function highlight(line: string): Token[] {
	if (line.trimStart().startsWith('//')) return [{ text: line, kind: 'comment' }];
	const tokens: Token[] = [];
	let cursor = 0;
	for (const match of line.matchAll(PATTERN)) {
		if (match.index > cursor) tokens.push({ text: line.slice(cursor, match.index), kind: 'plain' });
		const text = match[0];
		tokens.push({ text, kind: /^(?:\d|true|false)/.test(text) ? 'value' : 'keyword' });
		cursor = match.index + text.length;
	}
	if (cursor < line.length) tokens.push({ text: line.slice(cursor), kind: 'plain' });
	return tokens;
}
