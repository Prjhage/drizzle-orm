import type { Expression, SqlValueFunction } from 'open-grammar/postgres/query';
import { lastPartOf } from './names';

/** The name of an output column, or null for a column without a name, which Postgres calls `?column?`. */
interface OutputName {
	readonly name: string;
	/** A weak name gives way to the type name of a cast around the expression. */
	readonly isWeak: boolean;
}

/** The name of an expression kind that always gives the same name, or null for a kind that gives no name. */
const namesByKind: { readonly [Kind in Expression['kind']]?: string | null } = {
	integerLiteral: null,
	numericLiteral: null,
	stringLiteral: null,
	booleanLiteral: null,
	nullLiteral: null,
	bitStringLiteral: null,
	parameter: null,
	binaryExpression: null,
	unaryExpression: null,
	and: null,
	or: null,
	not: null,
	nullTest: null,
	booleanTest: null,
	distinctFrom: null,
	like: null,
	similarTo: null,
	between: null,
	inList: null,
	inSubquery: null,
	subqueryComparison: null,
	arrayComparison: null,
	nullIf: 'nullif',
	coalesce: 'coalesce',
	greatest: 'greatest',
	least: 'least',
	exists: 'exists',
	arraySubquery: 'array',
	arrayConstructor: 'array',
	row: 'row',
	grouping: 'grouping',
	extract: 'extract',
	position: 'position',
	substring: 'substring',
	overlay: 'overlay',
	normalize: 'normalize',
	atTimeZone: 'timezone',
	atLocal: 'timezone',
};

const trimNames = { both: 'btrim', leading: 'ltrim', trailing: 'rtrim' };

/** The name of the function as Postgres writes it: `currentDate` -> `current_date` and `localTime` -> `localtime`. */
const nameOfValueFunction = (node: SqlValueFunction): string =>
	node.function.replace(/(?<!^local)[A-Z]/g, '_$&').toLowerCase();

/** The name `inner` if it is strong, `name` as a weak name if it is weak or null, or undefined if it is undefined. */
const orWeakName = (inner: OutputName | null | undefined, name: string): OutputName | undefined => {
	if (inner === undefined) return undefined;
	return inner === null || inner.isWeak ? { name, isWeak: true } : inner;
};

/**
 * The name that the expression gives its output column, null if it gives no name, or undefined if the rule for the
 * expression is not known here.
 */
function nameOf(expression: Expression): OutputName | null | undefined {
	/** A name that stays when the expression has a cast around it. */
	const strong = (name: string): OutputName => ({ name, isWeak: false });
	switch (expression.kind) {
		case 'columnReference':
		case 'functionCall':
			return strong(lastPartOf(expression.name));
		case 'sqlValueFunction':
			return strong(nameOfValueFunction(expression));
		case 'trim':
			return strong(trimNames[expression.side]);
		case 'collate':
			return nameOf(expression.expression);
		case 'indirection': {
			const field = expression.path.filter((step) => step.kind === 'fieldSelection').at(-1);
			return field === undefined ? nameOf(expression.base) : strong(field.name);
		}
		case 'cast':
			return orWeakName(nameOf(expression.expression), lastPartOf(expression.type.name));
		case 'case':
			return orWeakName(expression.defaultResult === null ? null : nameOf(expression.defaultResult), 'case');
		case 'scalarSubquery': {
			const { query } = expression;
			if (query.kind !== 'select' || query.targets.length !== 1) return undefined;
			const [target] = query.targets;
			if (target.expression.kind === 'allColumns') return undefined;
			if (target.alias !== null) return strong(target.alias);
			const inner = nameOf(target.expression);
			return inner && strong(inner.name);
		}
		default: {
			const name = namesByKind[expression.kind];
			return typeof name === 'string' ? strong(name) : name;
		}
	}
}

/**
 * The name that Postgres gives an output column without an alias, which it stores as the alias. The function takes the
 * expression of the column and returns the name: "count(*)" -> "count" and "1" -> "?column?".
 * The result is null if the rule for the expression is not known here.
 */
export function outputNameOf(expression: Expression): string | null {
	const output = nameOf(expression);
	return output === undefined ? null : (output?.name ?? '?column?');
}
