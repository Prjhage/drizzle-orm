import type { AstNode } from 'open-grammar/postgres/query';
import { isSameMoment } from './moments';

/** What a field of a node can hold. */
type FieldValue = AstNode | string | number | boolean | null | readonly FieldValue[];

/** True for the fields `start` and `end`, which hold the position of a node in the text. */
const isPosition = (field: string): boolean => field === 'start' || field === 'end';

/** A text that is equal for two nodes with the same content. The positions and the order of the fields do not count. */
export const serializeNode = (node: AstNode): string =>
	JSON.stringify(node, (_field, value) => {
		if (typeof value !== 'object' || value === null || Array.isArray(value)) return value;
		const fields = Object.entries(value).filter(([field]) => !isPosition(field));
		return Object.fromEntries(fields.sort(([left], [right]) => (left < right ? -1 : 1)));
	});

/** The fields of a node with their values, by field name. */
const fieldsOf = (node: AstNode): Map<string, FieldValue> => new Map(Object.entries(node));

/** True for an integer literal or a numeric literal. */
const isNumber = (node: AstNode): boolean => node.kind === 'integerLiteral' || node.kind === 'numericLiteral';

/** The value of a number literal or of a string that holds a number, or null for any other node: "'1000'" -> 1000. */
function numberOf(node: AstNode): number | null {
	if (node.kind === 'integerLiteral' || node.kind === 'numericLiteral') return Number(node.value);
	const isNumberText = node.kind === 'stringLiteral'
		&& /^\s*[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?\s*$/i.test(node.value);
	return isNumberText ? Number(node.value) : null;
}

/** True if the two nodes have the same number, text or moment, or if they have the same kind and equal fields. */
function isSameNode(left: AstNode, right: AstNode): boolean {
	// Postgres stores a number in the type that its place needs, so it can write "1e3" as "'1000'::numeric" and "'5'"
	// as "5". A number is therefore equal to a string with the same number: "1e3" is equal to "'1000'".
	if (isNumber(left) || isNumber(right)) {
		const number = numberOf(left);
		return number !== null && number === numberOf(right);
	}
	if (left.kind === 'stringLiteral' && right.kind === 'stringLiteral') {
		return left.value === right.value || isSameMoment(left.value, right.value);
	}
	if (left.kind !== right.kind) return false;
	const rightFields = fieldsOf(right);
	return [...fieldsOf(left)].every(([field, value]) => {
		// A cast of the whole expression changes the type of the output column, so it counts.
		const isOutputExpression = left.kind === 'target' && field === 'expression';
		return isPosition(field) || isSameQueryTree(value, rightFields.get(field) ?? null, isOutputExpression);
	});
}

/**
 * True if the two values of one field mean the same in a query. A cast that only one side has makes no difference,
 * unless it is the whole expression of an output column.
 */
export function isSameQueryTree(left: FieldValue, right: FieldValue, isOutputExpression = false): boolean {
	if (typeof left !== 'object' || left === null || typeof right !== 'object' || right === null) return left === right;
	if ('kind' in left && 'kind' in right) {
		// Postgres adds a cast where an operator or a function needs another type. If only one side has a cast, the
		// function compares the expression inside it: "(a)::numeric" is equal to "a".
		if (!isOutputExpression && left.kind === 'cast' && right.kind !== 'cast') {
			return isSameQueryTree(left.expression, right);
		}
		if (!isOutputExpression && right.kind === 'cast' && left.kind !== 'cast') {
			return isSameQueryTree(left, right.expression);
		}
		return isSameNode(left, right);
	}
	if ('kind' in left || 'kind' in right) return false;
	return left.length === right.length && left.every((item, index) => isSameQueryTree(item, right[index]));
}
