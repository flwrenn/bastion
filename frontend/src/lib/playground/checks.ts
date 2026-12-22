/** The checks in `_validateSessionKey`, in the order the contract runs them. */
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
		refusal: 'The message names a contract this key was not given.'
	},
	{
		name: 'No ETH',
		question: 'Does it try to send any money?',
		refusal: 'A temporary key may not send ETH.'
	},
	{
		name: 'Honest layout',
		question: 'Does the inner call start where it should?',
		refusal: 'The inner call does not start where the account expects it.'
	},
	{
		name: 'Real length',
		question: 'Is there room for a whole instruction?',
		refusal: 'The message declares a length that cannot hold an instruction.'
	},
	{
		name: 'Right function',
		question: 'Is it the function this key was given?',
		refusal: 'The message asks for a function this key was not given.'
	}
] as const;

/** Position of a check in {@link CHECKS}. */
export type CheckIndex = 0 | 1 | 2 | 3 | 4 | 5 | 6;
