import {
	type AstNode,
	type ColumnReference,
	type Expression,
	nodeFrom,
	type NodeOfKind,
	type QualifiedName,
	type RewriteRules,
} from 'open-grammar/postgres/query';
import { canonicalLiteral } from './literals';
import { lastPartOf, withoutCatalogSchema } from './names';
import { canonicalTypeName, isSameType } from './types';

export interface ExpressionContext {
	/** The table that owns the expression. */
	readonly table: string | undefined;
	/** The types of the columns by column name. */
	readonly columnTypes: ReadonlyMap<string, NodeOfKind<'typeName'>>;
	/** The new names of the renamed columns by old name. Postgres renames a column in the expressions that use it. */
	readonly renamedColumns: ReadonlyMap<string, string>;
	/** The tables of the expression by the aliases that Postgres made for them. */
	readonly tablesByAlias: ReadonlyMap<string, string>;
}

// The comment of a rule gives the reason for the rule and then an example of what the rule does: input -> output.
// The examples are written as SQL text, although the rules work on trees. A rule runs on the trees of both texts, so
// that two texts with the same meaning end as the same tree.

// The function builds the node "left operator right" with the position of the node `source`.
const comparison = (
	source: Expression,
	operator: string,
	left: Expression,
	right: Expression,
): NodeOfKind<'binaryExpression'> => nodeFrom(source, 'binaryExpression', { operator: [operator], left, right });

// The parser reads a chain of AND as one node, also with parentheses inside it. The rules for BETWEEN and for a
// comparison of rows can put an AND node inside such a chain. The function moves the operands of the inner node into
// the chain: "c AND (a >= 1 AND a <= 5)" -> "c AND a >= 1 AND a <= 5".
const flattenNestedAnd = (node: NodeOfKind<'and'>): Expression => ({
	...node,
	operands: node.operands.flatMap((operand) => (operand.kind === 'and' ? operand.operands : [operand])),
});

// The function does the same for OR: "c OR (a < 1 OR a > 5)" -> "c OR a < 1 OR a > 5".
const flattenNestedOr = (node: NodeOfKind<'or'>): Expression => ({
	...node,
	operands: node.operands.flatMap((operand) => (operand.kind === 'or' ? operand.operands : [operand])),
});

// Postgres stores a comparison of two rows as a comparison of each pair of items. The function does the same:
// "(a, b) = (1, 2)" -> "a = 1 AND b = 2" and "(a, b) <> (1, 2)" -> "a <> 1 OR b <> 2".
function rowComparisonAsItemComparisons(node: NodeOfKind<'binaryExpression'>): Expression {
	const { left, right } = node;
	if (left.kind !== 'row' || right.kind !== 'row' || left.items.length !== right.items.length) return node;
	const operator = node.operator.join('.');
	if (operator !== '=' && operator !== '<>') return node;
	const operands = left.items.map((item, index) => comparison(node, operator, item, right.items[index]));
	return nodeFrom(node, operator === '=' ? 'and' : 'or', { operands });
}

// Postgres stores IN with one value as a comparison, and IN with several values as a comparison with an array.
// The function does the same: "a IN (1)" -> "a = 1", "a IN (1, 2)" -> "a = ANY (ARRAY[1, 2])" and
// "a NOT IN (1, 2)" -> "a <> ALL (ARRAY[1, 2])".
function inListAsComparison(node: NodeOfKind<'inList'>): Expression {
	const operator = node.isNegated ? '<>' : '=';
	if (node.values.length === 1) return comparison(node, operator, node.expression, node.values[0]);
	return nodeFrom(node, 'arrayComparison', {
		expression: node.expression,
		operator: [operator],
		quantifier: node.isNegated ? 'all' : 'any',
		array: nodeFrom(node, 'arrayConstructor', { elements: node.values }),
	});
}

// Postgres stores BETWEEN as two comparisons. The function does the same:
// "a BETWEEN 1 AND 5" -> "a >= 1 AND a <= 5" and "a NOT BETWEEN 1 AND 5" -> "a < 1 OR a > 5".
function betweenAsTwoComparisons(node: NodeOfKind<'between'>): Expression {
	const { expression, lower, upper } = node;
	if (node.isSymmetric) return node;
	return node.isNegated
		? nodeFrom(node, 'or', {
			operands: [comparison(node, '<', expression, lower), comparison(node, '>', expression, upper)],
		})
		: nodeFrom(node, 'and', {
			operands: [comparison(node, '>=', expression, lower), comparison(node, '<=', expression, upper)],
		});
}

// Postgres stores LIKE and ILIKE as operators. The function does the same:
// "name LIKE 'x%'" -> "name ~~ 'x%'" and "name NOT ILIKE 'x%'" -> "name !~~* 'x%'".
function likeAsOperator(node: NodeOfKind<'like'>): Expression {
	if (node.escape !== null) return node;
	const operator = `${node.isNegated ? '!' : ''}~~${node.isCaseInsensitive ? '*' : ''}`;
	return comparison(node, operator, node.expression, node.pattern);
}

// Postgres stores a CASE without ELSE with `ELSE NULL`. The function removes it:
// "CASE WHEN c THEN a ELSE NULL END" -> "CASE WHEN c THEN a END".
const withoutElseNull = (node: NodeOfKind<'case'>): Expression =>
	node.defaultResult?.kind === 'nullLiteral' ? { ...node, defaultResult: null } : node;

// Postgres writes a function of the schema `pg_catalog` without the schema. The function does the same:
// "pg_catalog.lower(name)" -> "lower(name)".
const withoutFunctionCatalog = (node: NodeOfKind<'functionCall'>): Expression => ({
	...node,
	name: withoutCatalogSchema(node.name),
});

// Postgres writes the name of a function as the alias of an output column of a subquery. The function removes an alias
// that is equal to the name of the function or of the column:
// "SELECT lower(a) AS lower" -> "SELECT lower(a)" and "SELECT a AS a" -> "SELECT a".
function withoutAddedOutputAlias(node: NodeOfKind<'target'>): AstNode {
	const { expression, alias } = node;
	const hasName = expression.kind === 'columnReference' || expression.kind === 'functionCall';
	return hasName && alias === lastPartOf(expression.name) ? { ...node, alias: null } : node;
}

// Postgres knows the type of every expression. Where it changes a type by itself, it writes the change as a cast,
// and the text of the schema has no such cast. To add these casts to the text of the schema, the comparison would
// need the type rules of Postgres. So it removes the casts from both texts instead, in the two cases where the cast
// changes nothing:
// 1. The cast is around a literal: "'x'::text" -> "'x'" and "'-5'::integer" -> "-5".
// 2. The cast gives a column the type that the column already has: "lower((email)::text)" -> "lower(email)" for a
//    `varchar` column `email`. Postgres writes `text` here because `lower` takes `text`, and a cast between
//    `varchar` and `text` does not change the value, so `isSameType` counts them as one type.
// The function removes the cast in these two cases and keeps every other cast, for example "a::text" for an integer
// column `a`.
function withoutAddedCast(node: NodeOfKind<'cast'>, { columnTypes }: ExpressionContext): Expression {
	const { expression, type } = node;
	switch (expression.kind) {
		case 'stringLiteral':
			return canonicalLiteral(expression, type);
		case 'integerLiteral':
		case 'numericLiteral':
		case 'booleanLiteral':
		case 'nullLiteral':
			return expression;
		case 'columnReference': {
			const columnType = columnTypes.get(lastPartOf(expression.name));
			return columnType !== undefined && isSameType(type, columnType) ? expression : node;
		}
		default:
			return node;
	}
}

// Postgres writes a column of the table that owns the expression without the table. The function does the same:
// "t.a" -> "a" for an expression of the table `t`.
const withoutOwnTable = (name: QualifiedName, table: string | undefined): QualifiedName =>
	name.length > 1 && name[name.length - 2] === table ? name.slice(-1) : name;

// Postgres gives a table of a subquery an alias if the owner of the expression has the same name, for example `t_1` for
// the table `t` in a policy on `t`. The function writes the table in place of the alias: "t_1.id" -> "t.id".
function withTableOfAddedAlias(name: QualifiedName, tablesByAlias: ReadonlyMap<string, string>): QualifiedName {
	const table = name.length > 1 ? tablesByAlias.get(name[name.length - 2]) : undefined;
	return table === undefined ? name : [...name.slice(0, -2), table, lastPartOf(name)];
}

// The function returns the new name of a renamed column, and the same name for any other column.
const newNameOf = (column: string, { renamedColumns }: ExpressionContext): string =>
	renamedColumns.get(column) ?? column;

// Postgres writes a renamed column with its new name. The function does the same, after it replaces an added alias and
// removes the table that owns the expression: "t.a" -> "b" for a column `a` of the table `t` with the new name `b`.
function comparableColumn(node: ColumnReference, context: ExpressionContext): Expression {
	const name = withoutOwnTable(withTableOfAddedAlias(node.name, context.tablesByAlias), context.table);
	return { ...node, name: name.length === 1 ? [newNameOf(name[0], context)] : name };
}

/** The table name if Postgres made the alias of the relation, which is the name with a number: `t_1` for `t`. */
export function tableOfAddedAlias({ name, alias }: NodeOfKind<'relation'>): string | null {
	const table = lastPartOf(name);
	if (alias === null || alias.columns.length > 0 || !alias.name.startsWith(`${table}_`)) return null;
	return /^\d+$/.test(alias.name.slice(table.length + 1)) ? table : null;
}

/** The rules that rewrite the trees of both texts to one form, by the kind of the node that they change. */
export const expressionRules = (context: ExpressionContext): RewriteRules => ({
	and: flattenNestedAnd,
	or: flattenNestedOr,
	binaryExpression: rowComparisonAsItemComparisons,
	inList: inListAsComparison,
	between: betweenAsTwoComparisons,
	like: likeAsOperator,
	case: withoutElseNull,
	functionCall: withoutFunctionCatalog,
	typeName: canonicalTypeName,
	target: withoutAddedOutputAlias,
	// The function removes a cast that changes nothing: "'x'::text" -> "'x'".
	cast: (node) => withoutAddedCast(node, context),
	// The function writes a column in the form for the comparison: "t.a" -> "a" for an expression of the table `t`.
	columnReference: (node) => comparableColumn(node, context),
	// The function removes an alias that Postgres made: "FROM t t_1" -> "FROM t".
	relation: (node) => (tableOfAddedAlias(node) === null ? node : { ...node, alias: null }),
});
