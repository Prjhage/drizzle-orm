import type { AstNode } from 'open-grammar/postgres/query';

/** True for the fields `start` and `end`, which hold the position of a node in the text. */
const isPosition = (field: string): boolean => field === 'start' || field === 'end';

/** A text that is equal for two nodes with the same content. The positions and the order of the fields do not count. */
export const serializeNode = (node: AstNode): string =>
	JSON.stringify(node, (_field, value) => {
		if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
		const fields = Object.entries(value).filter(([field]) => !isPosition(field));
		return Object.fromEntries(fields.sort(([left], [right]) => (left < right ? -1 : 1)));
	});
