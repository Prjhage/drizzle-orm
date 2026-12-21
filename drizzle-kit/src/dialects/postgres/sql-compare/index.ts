import {
	type AstDefinition,
	type AstNode,
	parse,
	parseAst,
	type ParsedAst,
	rewrite,
	type SchemaDescription,
	type TypeName,
	utils,
} from 'open-grammar/postgres/query';
import { isSameQueryTree, serializeNode } from './equality';
import { type ExpressionContext, expressionRules, tableOfAddedAlias } from './expression-rules';
import { canonicalLiteral } from './literals';
import { isSameType, parseTypeName } from './types';
import { resolveViewQuery } from './view-query';

// Postgres does not keep the text of an expression or a view. It writes a new text from the stored tree, and this
// text has another form than the schema. The functions here compare the two texts by meaning, in these steps:
// 1. Parse both texts.
// 2. For the query of a view, resolve the names (`view-query.ts`).
// 3. Rewrite both trees to one form (`expression-rules.ts`).
// 4. Compare the trees without their positions (`equality.ts`).

/** A text that the parser cannot read. */
export interface SqlParseError {
	readonly text: string;
	/** The message of the parser, for example "syntax error at end of input". */
	readonly message: string;
	/** The offset in the text where the error starts, or null if the parser does not give it. */
	readonly offset: number | null;
}

export interface SameAstOptions {
	/** The type of the column that owns the expression. A cast of the whole expression to this type makes no difference. */
	readonly type?: string;
	/** The types of the columns that the expression can name, by column name. A cast of a column to its own type makes no difference. */
	readonly columnTypes?: Readonly<Record<string, string>>;
	/** The table that owns the expression. A column with this table before its name is the column without it. */
	readonly table?: string;
	/** The new names of renamed columns of the table, by old name. Postgres renames a column in the expressions that use it. */
	readonly renamedColumns?: Readonly<Record<string, string>>;
	/** Gets each of the two texts that does not parse. */
	readonly onParseError?: (error: SqlParseError) => void;
}

export interface SameQueryOptions {
	/** The tables of the database with their columns in order. It gives the columns of `*` and the table of a column without a qualifier. */
	readonly schema?: SchemaDescription;
	/** Gets each of the two texts that does not parse. */
	readonly onParseError?: (error: SqlParseError) => void;
}

/** Returns the AST of the text, which is null for a text without SQL, or reports the error and returns undefined. */
function readAst<Tree>(
	source: string,
	read: (source: string) => ParsedAst<Tree>,
	onParseError: SameAstOptions['onParseError'],
): Tree | null | undefined {
	let parsed: ParsedAst<Tree>;
	try {
		parsed = read(source);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		onParseError?.({ text: source, message, offset: null });
		return undefined;
	}
	const [error] = parsed.errors;
	if (error === undefined) return parsed.ast;
	onParseError?.({ text: source, message: error.message, offset: error.start });
	return undefined;
}

// The function rewrites a tree with the rules of `expression-rules.ts`, so that two texts with the same meaning give
// the same tree: "a IN (1)" -> "a = 1".
function comparableTree(tree: AstNode, context: Omit<ExpressionContext, 'tablesByAlias'>): AstNode {
	// A subquery can use a column before the FROM clause that gives the alias, so the aliases are collected first.
	const tablesByAlias = new Map<string, string>();
	utils.ast.walk(tree, {
		relation: (node) => {
			const table = tableOfAddedAlias(node);
			if (table !== null && node.alias !== null) tablesByAlias.set(node.alias.name, table);
		},
	});
	return rewrite(tree, expressionRules({ ...context, tablesByAlias }));
}

// Postgres drops a cast to the type that the expression already has. The function removes a cast to the type of the
// column: "current_date::date" -> "current_date" for a `date` column. Postgres stores a literal as a value of the type
// of the column. The function gives the literal one spelling for that type: "'-5'" -> "-5" for an `integer` column.
function withoutCastToOwner(tree: AstNode, type: TypeName): AstNode {
	const value = tree.kind === 'cast' && isSameType(tree.type, type) ? tree.expression : tree;
	return value.kind === 'stringLiteral' ? canonicalLiteral(value, type) : value;
}

type ParsedText = AstNode | readonly AstNode[] | null;

/**
 * True if the two texts mean the same, for example the default of a column as the schema has it and as `pg_get_expr`
 * gives it. A literal with a cast is equal to the literal without it, so a change of only the type of a literal is not
 * seen. A text with an error is equal only to the same text. Two lists are equal if they have equal nodes in the same
 * order.
 *
 * @example
 * isSameAst("email <> 'x'", "((email)::text <> 'x'::text)", ast.expression, { columnTypes: { email: 'varchar' } }); // true
 * isSameAst('int', 'integer', ast.typeName); // true
 */
export function isSameAst(
	left: string,
	right: string,
	definition: AstDefinition<ParsedText>,
	options: SameAstOptions = {},
): boolean {
	/** Parses one of the two texts with the definition. */
	const read = (source: string) => parseAst(source, definition);
	const leftAst = readAst(left, read, options.onParseError);
	const rightAst = readAst(right, read, options.onParseError);
	if (leftAst === undefined || rightAst === undefined) return left.trim() === right.trim();

	const type = options.type === undefined ? null : parseTypeName(options.type);
	const columnTypes = new Map<string, TypeName>();
	for (const [column, text] of Object.entries(options.columnTypes ?? {})) {
		const columnType = parseTypeName(text);
		if (columnType !== null) columnTypes.set(column, columnType);
	}
	const renamedColumns = new Map(Object.entries(options.renamedColumns ?? {}));
	const context = { table: options.table, columnTypes, renamedColumns };

	/** A text that is equal for two parsed texts with the same meaning, or an empty text for null. */
	const keyOf = (parsed: ParsedText): string => {
		if (parsed === null) return '';
		if (!('kind' in parsed)) return parsed.map((node) => serializeNode(comparableTree(node, context))).join();
		const tree = comparableTree(parsed, context);
		return serializeNode(type === null ? tree : withoutCastToOwner(tree, type));
	};
	return keyOf(leftAst) === keyOf(rightAst);
}

/**
 * True if the two queries mean the same, for example the query of a view as the schema has it and as `pg_get_viewdef`
 * gives it. The result is null, which means that the comparison cannot tell, if a text has a syntax error or is no
 * single query, or if the schema description does not say what a name means.
 *
 * @example
 * isSameQuery('select * from users', 'SELECT id, name FROM users', { schema }); // true
 * isSameQuery('select id from users where id > 1', 'SELECT id FROM users WHERE id > 2'); // false
 * isSameQuery('select * from users', 'SELECT id FROM users'); // null
 */
export function isSameQuery(left: string, right: string, options: SameQueryOptions = {}): boolean | null {
	/** The tree of a query in the form for the comparison, or null if the function cannot build this form. */
	const treeOf = (source: string): AstNode | null => {
		const statement = readAst(source, parse, options.onParseError);
		if (!statement || statement.kind === 'createView' || statement.kind === 'createMaterializedView') {
			return null;
		}
		const query = resolveViewQuery(statement, options.schema);
		if (query === null) return null;
		return comparableTree(query, { table: undefined, columnTypes: new Map(), renamedColumns: new Map() });
	};
	const leftTree = treeOf(left);
	const rightTree = treeOf(right);
	if (leftTree === null || rightTree === null) return null;
	return isSameQueryTree(leftTree, rightTree);
}
