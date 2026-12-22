/** Class strings shared by the controls on the Sepolia pages. */

const button =
	'inline-flex min-h-11 items-center justify-center gap-2 rounded-[9px] px-5 py-2 text-[15px] font-semibold';

export const primary = `${button} bg-ink text-white hover:bg-cobalt-deep disabled:bg-line disabled:text-soft`;

export const secondary = `${button} bg-white text-ink inset-ring inset-ring-[#b8c5da] hover:bg-cobalt-wash hover:text-cobalt hover:inset-ring-cobalt disabled:bg-white disabled:text-mute disabled:inset-ring-line`;

export const danger = `${button} bg-white text-bad inset-ring inset-ring-[#dcb4ab] hover:bg-bad-wash hover:inset-ring-bad disabled:bg-white disabled:text-mute disabled:inset-ring-line`;

export const input =
	'min-h-11 w-full rounded-[9px] bg-white px-3.5 py-2 text-[15px] text-ink inset-ring inset-ring-[#8593ad] placeholder:text-mute';

/** The one raised surface of a page. Hairlines divide it; it holds no nested cards. */
export const surface = 'rounded-[18px] bg-white shadow-[0_0_0_1px_#dce1ed,0_6px_26px_#00000008]';

export const textLink =
	'font-semibold text-cobalt underline decoration-1 underline-offset-[3px] hover:text-cobalt-deep hover:decoration-2';
