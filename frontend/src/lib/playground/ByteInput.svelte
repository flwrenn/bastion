<script lang="ts">
	import { tick } from 'svelte';
	import type { Hex } from 'viem';
	import HexByte from './HexByte.svelte';

	let {
		at,
		byte,
		changed,
		drawn = false,
		onwrite,
		onselect,
		onsend
	}: {
		/** Position in the message. */
		at: number;
		byte: string;
		changed: boolean;
		/** Show the digits in the strip's own lettering instead of as text. */
		drawn?: boolean;
		onwrite: (at: number, hex: Hex) => void;
		onselect?: () => void;
		onsend: () => void;
	} = $props();

	/** The first digit typed, until the second makes a byte. */
	let half = $state('');
	let input: HTMLInputElement;

	function oninput() {
		const digits = input.value.toLowerCase().replace(/[^0-9a-f]/g, '');
		half = digits.length === 1 ? digits : '';
		input.value = digits;
		if (digits.length === 2) {
			onwrite(at, `0x${digits}`);
			step(1);
		}
	}

	/** A lone digit counts as its byte: 7 is 07. */
	function finish() {
		if (half) onwrite(at, `0x${half.padStart(2, '0')}`);
		else input.value = byte;
		half = '';
	}

	/** Go to a neighbour among the bytes on show. */
	function step(direction: 1 | -1) {
		const inputs = [...input.closest('[data-bytes]')!.querySelectorAll('input')];
		const next = inputs[inputs.indexOf(input) + direction] ?? input;
		next.focus();
		next.select();
	}

	async function nudge(by: 1 | -1) {
		const value = (parseInt(half || byte, 16) + by + 256) % 256;
		half = '';
		onwrite(at, `0x${value.toString(16).padStart(2, '0')}`);
		await tick();
		input.select();
	}

	const keys: Record<string, () => void> = {
		ArrowRight: () => step(1),
		ArrowLeft: () => step(-1),
		ArrowUp: () => nudge(1),
		ArrowDown: () => nudge(-1),
		Enter: () => {
			finish();
			onsend();
		}
	};

	function onkeydown(event: KeyboardEvent) {
		if (!keys[event.key] || event.altKey || event.ctrlKey || event.metaKey) return;
		event.preventDefault();
		keys[event.key]();
	}

	/** Pasted bytes, such as an address, fill the message from here on. Other text does nothing. */
	function onpaste(event: ClipboardEvent) {
		event.preventDefault();
		const text = event.clipboardData?.getData('text').trim().replace(/^0x/i, '') ?? '';
		if (!/^(?:[0-9a-f]{2})+$/i.test(text)) return;
		half = '';
		onwrite(at, `0x${text}`);
	}
</script>

<span class="cell" class:drawn class:changed>
	{#if drawn}<HexByte byte={half ? `${half}_` : byte} {changed} />{/if}
	<input
		bind:this={input}
		value={half || byte}
		aria-label="Byte {at}"
		maxlength="2"
		autocomplete="off"
		autocapitalize="off"
		spellcheck="false"
		{oninput}
		{onkeydown}
		{onpaste}
		onblur={finish}
		onclick={() => input.select()}
		onfocus={() => {
			input.select();
			onselect?.();
		}}
	/>
</span>

<style>
	.cell {
		position: relative;
		display: inline-flex;
	}

	input {
		width: 2.9ch;
		min-height: 30px;
		padding: 0;
		border-radius: 5px;
		/* Below 16px, a phone zooms into the field. */
		font: 16px/1.45 var(--font-mono);
		text-align: center;
		background: var(--color-paper);
	}

	.changed input {
		background: var(--color-change);
		text-decoration: underline;
		text-underline-offset: 2px;
	}

	.drawn {
		align-items: center;
		align-self: stretch;
		margin: 0 -0.5cqw;
		padding: 0 0.5cqw;
		border-radius: 7px;
		background: #ffffff1f;
	}

	.drawn:hover {
		background: #ffffff33;
	}

	.drawn:focus-within {
		background: #0b1c4899;
		box-shadow: 0 0 0 2px var(--color-change);
	}

	/* The drawn digits show the value, and the cell shows the focus. */
	.drawn input {
		position: absolute;
		inset: 0;
		width: 100%;
		opacity: 0;
		cursor: text;
	}
</style>
