<script lang="ts">
	import { prefersReducedMotion } from 'svelte/motion';
	import {
		etherscanTx,
		etherscanBlock,
		etherscanAddress,
		formatGasCost,
		truncateHex,
		type UserOperation
	} from '$lib/indexer.svelte';
	import ExternalLink from '$lib/components/ExternalLink.svelte';
	import Status from '$lib/components/Status.svelte';

	let { operations }: { operations: UserOperation[] } = $props();

	const link = 'text-cobalt underline-offset-[3px] hover:underline';
	const shortTime = new Intl.DateTimeFormat(undefined, {
		month: 'short',
		day: 'numeric',
		hour: 'numeric',
		minute: '2-digit',
		second: '2-digit'
	});

	/** True when the paymaster field indicates a sponsored (non-zero) paymaster. */
	function isSponsored(paymaster: string): boolean {
		return !!paymaster && paymaster !== '0x' && paymaster !== '0x' + '0'.repeat(40);
	}

	/**
	 * Best-effort decode of revert reason bytes into a human-readable string.
	 * Handles the standard Solidity Error(string) selector (0x08c379a0) plus
	 * plain UTF-8 bytes. Falls back to raw hex when the decoded string would
	 * contain control characters.
	 */
	function formatRevertReason(hex: string | undefined): string {
		if (!hex || hex === '0x') return '';
		const raw = hex.startsWith('0x') ? hex.slice(2) : hex;

		// Solidity Error(string): 0x08c379a0 + abi.encode(string)
		if (raw.startsWith('08c379a0') && raw.length >= 8 + 128) {
			try {
				// Skip selector (4 bytes) + offset word (32 bytes); next word = length
				const lenHex = raw.slice(8 + 64, 8 + 128);
				const strLen = parseInt(lenHex, 16);
				const dataHex = raw.slice(8 + 128, 8 + 128 + strLen * 2);
				const bytes = new Uint8Array(dataHex.match(/.{2}/g)?.map((b) => parseInt(b, 16)) ?? []);
				const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
				// eslint-disable-next-line no-control-regex -- deliberate control-character detection for revert-reason sanitization
				if (!/[\x00-\x08\x0e-\x1f]/.test(text)) return text;
			} catch {
				// fall through to raw hex
			}
		}

		// Plain UTF-8 sniff
		try {
			const bytes = new Uint8Array(raw.match(/.{2}/g)?.map((b) => parseInt(b, 16)) ?? []);
			const text = new TextDecoder('utf-8', { fatal: false }).decode(bytes);
			// eslint-disable-next-line no-control-regex -- deliberate control-character detection for revert-reason sanitization
			if (text.length > 0 && !/[\x00-\x08\x0e-\x1f]/.test(text)) return text;
		} catch {
			// fall through
		}

		return hex;
	}

	/** Marks a row that arrives while the feed is open. Rows of the first page do not play it. */
	function arrive(_node: Element) {
		return {
			duration: prefersReducedMotion.current ? 0 : 1600,
			css: (t: number) =>
				`background-color: color-mix(in srgb, var(--color-cobalt-wash) ${(1 - t) * 100}%, transparent)`
		};
	}
</script>

<!--
	One table in three forms. From `xl` it is a plain table. Below that each row becomes a grid:
	four columns on two lines, then two columns on four lines for phones. Changing `display`
	drops the table semantics in some browsers, so the roles are spelled out.
-->
<!-- svelte-ignore a11y_no_redundant_roles -->
<table role="table" class="block w-full text-left text-[15px] xl:table">
	<thead role="rowgroup" class="sr-only xl:not-sr-only xl:table-header-group">
		<tr role="row">
			{#each ['Time', 'Status', 'Sender', 'Paymaster', 'Gas Cost', 'Block', 'UserOp Hash', 'Tx'] as name (name)}
				<th role="columnheader" class:text-right={name === 'Gas Cost' || name === 'Block'}>
					{name}
				</th>
			{/each}
		</tr>
	</thead>
	<tbody role="rowgroup" class="block xl:table-row-group">
		{#each operations as op (op.userOpHash)}
			{@const reason = op.success ? '' : formatRevertReason(op.revertReason)}
			<tr role="row" in:arrive>
				<td role="cell" class="time whitespace-nowrap text-soft">
					{#if op.blockTimestamp}
						<time
							datetime={new Date(op.blockTimestamp * 1000).toISOString()}
							title={new Date(op.blockTimestamp * 1000).toLocaleString()}
						>
							{shortTime.format(op.blockTimestamp * 1000)}
						</time>
					{:else}
						—
					{/if}
				</td>

				<td role="cell" class="status">
					<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
						{#if op.success}
							<Status tone="ok">Success</Status>
						{:else}
							<Status tone="bad">Reverted</Status>
						{/if}
						{#if op.accountDeployed}
							<span
								class="badge bg-cobalt-wash text-cobalt"
								title="Account deployed in this UserOp"
							>
								Deployed
							</span>
						{/if}
					</div>
					{#if reason}
						<p class="mt-0.5 line-clamp-2 text-sm wrap-anywhere text-soft" title={reason}>
							{reason}
						</p>
					{/if}
				</td>

				<td role="cell" class="sender">
					<span class="label">From</span>
					<ExternalLink
						href={etherscanAddress(op.sender)}
						title={op.sender}
						class="font-mono text-[0.93em] {link}"
					>
						{truncateHex(op.sender)}
					</ExternalLink>
				</td>

				<td role="cell" class="paymaster">
					{#if isSponsored(op.paymaster)}
						<div class="flex flex-wrap items-center gap-x-2 gap-y-1">
							<ExternalLink
								href={etherscanAddress(op.paymaster)}
								title={op.paymaster}
								class="font-mono text-[0.93em] {link}"
							>
								{truncateHex(op.paymaster)}
							</ExternalLink>
							<span class="badge order-first bg-ok-wash text-ok xl:order-none">Sponsored</span>
						</div>
					{:else}
						<span class="text-mute">
							<span class="xl:hidden">No paymaster</span><span class="hidden xl:inline">—</span>
						</span>
					{/if}
				</td>

				<td role="cell" class="gas whitespace-nowrap">{formatGasCost(op.actualGasCost)}</td>

				<td role="cell" class="block-number">
					<span class="label">Block</span>
					<ExternalLink href={etherscanBlock(op.blockNumber)} class={link}>
						{op.blockNumber}
					</ExternalLink>
				</td>

				<td role="cell" class="hash">
					<span class="label">UserOp</span>
					<span class="font-mono text-[0.93em]" title={op.userOpHash}>
						{truncateHex(op.userOpHash)}
					</span>
				</td>

				<td role="cell" class="tx">
					<span class="label">Tx</span>
					<ExternalLink
						href={etherscanTx(op.txHash)}
						title={op.txHash}
						class="font-mono text-[0.93em] {link}"
					>
						{truncateHex(op.txHash)}
					</ExternalLink>
				</td>
			</tr>
		{/each}
	</tbody>
</table>

<style>
	.badge {
		border-radius: 5px;
		padding: 0.05rem 0.4rem;
		font-size: 0.8125rem;
		font-weight: 600;
	}

	.label {
		color: var(--color-mute);
		font-size: 0.875rem;
	}

	tbody tr {
		border-top: 1px solid var(--color-line);
	}

	tbody tr:hover {
		background: var(--color-paper);
	}

	@media (width < 80rem) {
		tbody tr {
			display: grid;
			grid-template-columns: minmax(0, 1fr) auto auto;
			grid-template-areas:
				'status time time'
				'sender gas gas'
				'paymaster paymaster block'
				'hash tx tx';
			gap: 0.3rem 0.9rem;
			padding: 0.85rem 1.25rem;
		}

		.time {
			grid-area: time;
		}
		.status {
			grid-area: status;
		}
		.sender {
			grid-area: sender;
		}
		.paymaster {
			grid-area: paymaster;
		}
		.gas {
			grid-area: gas;
		}
		.block-number {
			grid-area: block;
		}
		.hash {
			grid-area: hash;
		}
		.tx {
			grid-area: tx;
		}

		.time,
		.gas,
		.block-number,
		.tx {
			text-align: right;
		}
	}

	@media (40rem <= width < 80rem) {
		tbody tr {
			grid-template-columns: 1.1fr 1.2fr 0.75fr 0.95fr;
			grid-template-areas:
				'status sender gas time'
				'hash paymaster block tx';
			font-size: 0.875rem;
		}

		.gas,
		.block-number {
			text-align: left;
		}
	}

	@media (width >= 80rem) {
		th,
		td {
			padding: 0.65rem 0.75rem;
		}

		td {
			vertical-align: top;
		}

		th {
			position: sticky;
			top: 0;
			z-index: 1;
			background: white;
			box-shadow: inset 0 -1px var(--color-line);
			color: var(--color-soft);
			font-size: 0.875rem;
			font-weight: 600;
			white-space: nowrap;
		}

		th:first-child,
		td:first-child {
			padding-left: 2rem;
		}

		th:last-child,
		td:last-child {
			padding-right: 2rem;
		}

		/* The sticky header draws this line itself. */
		tbody tr:first-child {
			border-top: 0;
		}

		.label {
			display: none;
		}

		.gas,
		.block-number {
			text-align: right;
		}

		.status {
			max-width: 15rem;
		}
	}
</style>
