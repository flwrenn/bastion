import { decodeErrorResult, formatEther, hexToBytes, type Abi, type Hex } from 'viem';
import { FaucetTokenAbi } from '$lib/contracts/FaucetToken';
import { SmartAccountAbi } from '$lib/contracts/SmartAccount';
import { SmartAccountFactoryAbi } from '$lib/contracts/SmartAccountFactory';

const ETHERSCAN_BASE = 'https://sepolia.etherscan.io';

/** Returns a Sepolia Etherscan link for a transaction hash. */
export function etherscanTx(txHash: string): string {
	return `${ETHERSCAN_BASE}/tx/${txHash}`;
}

/** Returns a Sepolia Etherscan link for a block number. */
export function etherscanBlock(blockNumber: number): string {
	return `${ETHERSCAN_BASE}/block/${blockNumber}`;
}

/** Returns a Sepolia Etherscan link for an address. */
export function etherscanAddress(address: string): string {
	return `${ETHERSCAN_BASE}/address/${address}`;
}

/** Formats a wei string as a human-readable ETH value (up to 6 decimals). */
export function formatGasCost(wei: string): string {
	if (!wei || wei === '0') return '0 ETH';
	const eth = formatEther(BigInt(wei));
	// Trim trailing zeros but keep at least one decimal for clarity.
	const [whole, frac] = eth.split('.');
	if (!frac) return `${whole} ETH`;
	const trimmed = frac.slice(0, 6).replace(/0+$/, '');
	if (trimmed) return `${whole}.${trimmed} ETH`;
	return whole === '0' ? '<0.000001 ETH' : `${whole} ETH`;
}

const KNOWN_ERRORS: Abi = [...SmartAccountAbi, ...SmartAccountFactoryAbi, ...FaucetTokenAbi];

/** Revert data in words: a message, the name of an error of ours, or else the bytes as they are. */
export function formatRevertReason(data: Hex | undefined): string {
	if (!data || data === '0x') return '';
	let text: string;
	try {
		const { errorName, args = [] } = decodeErrorResult({ abi: KNOWN_ERRORS, data });
		text = errorName === 'Error' ? String(args[0]) : `${errorName}(${args.join(', ')})`;
	} catch {
		// Neither a standard error nor one of ours. Some contracts revert with bare text.
		text = new TextDecoder().decode(hexToBytes(data));
	}
	// Control characters would garble the row, and U+FFFD stands for bytes that are not text.
	// eslint-disable-next-line no-control-regex
	const garbled = /[\x00-\x08\x0e-\x1f\ufffd]/.test(text);
	const visible = /[\p{L}\p{N}\p{P}\p{S}]/u.test(text);
	return visible && !garbled ? text : data;
}

/** Truncates a hex string: 0xabcd…ef12 */
export function truncateHex(hex: string, head = 6, tail = 4): string {
	if (hex.length <= head + tail + 1) return hex;
	return hex.slice(0, head) + '\u2026' + hex.slice(-tail);
}
