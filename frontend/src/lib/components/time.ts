const minutePrecision = new Intl.DateTimeFormat(undefined, {
	dateStyle: 'medium',
	timeStyle: 'short'
});

export function formatTime(unix: number): string {
	return minutePrecision.format(unix * 1000);
}

/** Names a shared date once, such as `Dec 22, 2026, 7:32 – 8:32 PM`. */
export function formatWindow(from: number, until: number): string {
	return minutePrecision.formatRange(from * 1000, until * 1000);
}

/** The largest units of a duration, such as `6 d 23 h` or `42 min`. */
export function timeLeft(seconds: number): string {
	const s = Math.max(0, Math.ceil(seconds));
	if (s < 60) return `${s} s`;
	const parts = [
		{ value: Math.floor(s / 86400), unit: 'd' },
		{ value: Math.floor((s % 86400) / 3600), unit: 'h' },
		{ value: Math.floor((s % 3600) / 60), unit: 'min' }
	];
	return parts
		.filter(({ value }) => value > 0)
		.slice(0, 2)
		.map(({ value, unit }) => `${value} ${unit}`)
		.join(' ');
}
