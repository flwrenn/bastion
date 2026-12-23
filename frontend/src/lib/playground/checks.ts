/**
 * The checks in `_validateSessionKey`, in the order the contract runs them. A check reads
 * fixed positions, whatever the message is, so a refusal tells only what it found there.
 */
export const CHECKS = [
	{
		name: 'Known key',
		question: 'Did the owner register the key that signed this?',
		refusal: 'The account does not know this key.'
	},
	{
		name: 'Single call',
		question: 'Is this one ordinary call?',
		refusal: 'A temporary key may only make one ordinary call at a time.'
	},
	{
		name: 'Right contract',
		question: 'Is it aimed at the contract this key was given?',
		refusal: 'The bytes that hold the target are not exactly the address this key was given.'
	},
	{
		name: 'No ETH',
		question: 'Does it try to send any money?',
		refusal: 'The bytes that hold the amount of ETH are not zero.'
	},
	{
		name: 'Honest layout',
		question: 'Does the inner call start where it should?',
		refusal: 'The bytes that hold the offset do not point to where the inner call must start.'
	},
	{
		name: 'Real length',
		question: 'Is there room for a whole instruction?',
		refusal: 'The bytes that hold the length say less than four, or more than the message has left.'
	},
	{
		name: 'Right function',
		question: 'Is it the function this key was given?',
		refusal: 'The bytes that hold the inner function do not name the one this key was given.'
	}
] as const;

/** Position of a check in {@link CHECKS}. */
export type CheckIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6;
