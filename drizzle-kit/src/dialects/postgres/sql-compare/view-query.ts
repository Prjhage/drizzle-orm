import {
	type AllColumns,
	type AstNode,
	type ColumnReference,
	type FromItem,
	type FunctionSource,
	type GroupingElement,
	nodeFrom,
	type QualifiedName,
	type Relation,
	rewrite,
	type SchemaDescription,
	type Select,
	type SelectStatement,
	type Target,
	utils,
} from 'open-grammar/postgres/query';
import { outputNameOf } from './output-name';

// A set operation takes the names of its columns from its first query, and Postgres writes these names in each query.
// The aliases in the other queries have no meaning, so the function removes them:
// "SELECT t.b AS q FROM t" -> "SELECT t.b FROM t".
function withoutOutputAliases(query: SelectStatement): SelectStatement {
	if (query.kind === 'setOperation') {
		return { ...query, left: withoutOutputAliases(query.left), right: withoutOutputAliases(query.right) };
	}
	if (query.kind !== 'select') return query;
	return { ...query, targets: query.targets.map((target) => ({ ...target, alias: null })) };
}

/** True for a join that shows a column of both sides one time, so `*` does not give the columns of each relation. */
const mergesColumns = (item: FromItem): boolean =>
	item.kind === 'join'
	&& (item.isNatural || item.using.length > 0 || mergesColumns(item.left) || mergesColumns(item.right));

// Postgres writes the alias of a function in FROM also as the name of its column. The function removes the column name:
// "generate_series(1, 3) g(g)" -> "generate_series(1, 3) g".
function withoutAddedColumnAlias(node: FunctionSource): FunctionSource {
	const { alias } = node;
	const hasAddedColumn = alias !== null && alias.columns.length === 1 && alias.columns[0] === alias.name;
	return hasAddedColumn ? { ...node, alias: { ...alias, columns: [] } } : node;
}

/**
 * Postgres writes the schema of a table only if the search path does not have it. The function does the same:
 * "public.t" -> "t" for a search path with `public`.
 */
const withoutSearchedSchema = (name: QualifiedName, searchPath: readonly string[]): QualifiedName =>
	name.length === 2 && searchPath.includes(name[0]) ? name.slice(1) : name;

/**
 * The query in the form that Postgres stores for a view: every column has the name of its relation before it, `*` is
 * the list of its columns, and every output column has its name as the alias. The result is null if the query and the
 * schema description do not say what a name means, or if Postgres stores the query in a form that is not built here.
 */
export function resolveViewQuery(statement: AstNode, schema: SchemaDescription | undefined): AstNode | null {
	const analysis = utils.names.analyze(statement, { schema });
	const searchPath = schema?.searchPath ?? ['public'];

	// The rules cannot stop the rewrite, so they note here that the result is not complete.
	let isResolved = true;
	// The function notes that the result is not complete and returns the value without a change.
	const unresolved = <Value>(value: Value): Value => {
		isResolved = false;
		return value;
	};

	// The analysis knows only the nodes of the statement, so each rule asks it about the node before the rewrite.

	// `pg_get_viewdef` omits the relation of a column if the query has only one relation. The function adds it:
	// "SELECT id FROM users" -> "SELECT users.id FROM users".
	function withRelation(node: ColumnReference, original: ColumnReference): ColumnReference {
		const resolution = analysis.resolve(original);
		switch (resolution.kind) {
			case 'output':
			case 'wholeRow':
				return node;
			case 'column': {
				const relation = resolution.relation.referenceName;
				if (relation === null) return unresolved(node);
				return { ...node, name: [relation, resolution.column, ...resolution.fields] };
			}
			case 'unknown': {
				if (node.name.length === 2) return node;
				// Without a list of columns, a name belongs to the only relation of a query without an outer query.
				const scope = analysis.scopeOf(original);
				const isOnlyRelation = scope !== null && scope.parent === null && scope.relations.length === 1;
				const relation = isOnlyRelation ? scope.relations[0].referenceName : null;
				if (node.name.length !== 1 || relation === null) return unresolved(node);
				return { ...node, name: [relation, node.name[0]] };
			}
			default:
				return unresolved(node);
		}
	}

	// Postgres stores `*` as the list of its columns. The function does the same:
	// "SELECT * FROM users" -> "SELECT users.id AS id, users.name AS name FROM users".
	function columnsOf(target: Target, allColumns: AllColumns, select: Select): readonly Target[] {
		const resolution = analysis.resolve(allColumns);
		if (resolution.kind !== 'allColumns' || select.from.some(mergesColumns)) return unresolved([]);
		return resolution.relations.flatMap((relation) => {
			const { referenceName } = relation;
			if (referenceName === null || !relation.isComplete || relation.kind === 'join') return unresolved([]);
			return relation.columns.map((column) =>
				nodeFrom(target, 'target', {
					expression: nodeFrom(target, 'columnReference', { name: [referenceName, column] }),
					alias: column,
				})
			);
		});
	}

	// Postgres stores a query without `*` and without the numbers of output columns. The function does the same:
	// "SELECT * FROM t ORDER BY 1" -> "SELECT t.a AS a FROM t ORDER BY t.a" for a table `t` with the column `a`.
	function resolvedSelect(node: Select, original: Select): Select {
		const targets = original.targets.flatMap((target, index) =>
			target.expression.kind === 'allColumns'
				? columnsOf(target, target.expression, original)
				: [node.targets[index]]
		);

		// Postgres stores the expression of an output column in place of its number or its name. The function does the
		// same: "SELECT t.a AS z, t.b FROM t ORDER BY z, 2" -> "SELECT t.a AS z, t.b FROM t ORDER BY t.a, t.b".
		function withoutOutputReference<Item extends GroupingElement>(item: Item, before: GroupingElement) {
			if (before.kind === 'integerLiteral') return targets[before.value - 1]?.expression ?? unresolved(item);
			if (before.kind !== 'columnReference') return item;
			const resolution = analysis.resolve(before);
			if (resolution.kind !== 'output' || resolution.target === null) return item;
			return node.targets[original.targets.indexOf(resolution.target)]?.expression ?? unresolved(item);
		}

		return {
			...node,
			targets,
			groupBy: node.groupBy.map((item, index) => withoutOutputReference(item, original.groupBy[index])),
			orderBy: node.orderBy.map((item, index) => ({
				...item,
				expression: withoutOutputReference(item.expression, original.orderBy[index].expression),
			})),
		};
	}

	const query = rewrite(statement, {
		columnReference: withRelation,
		select: resolvedSelect,
		target: (node, original) => {
			// The rule of `select` replaces a target with `*`.
			if (node.alias !== null || original.expression.kind === 'allColumns') return node;
			return { ...node, alias: outputNameOf(original.expression) ?? unresolved(null) };
		},
		setOperation: (node) => ({ ...node, right: withoutOutputAliases(node.right) }),
		functionSource: withoutAddedColumnAlias,
		relation: (node: Relation) => {
			// Postgres stores a column alias list with a name for each column of the table. For a table with the
			// columns `a`, `b` and `c`, it writes "FROM t AS u(x)" as "FROM t u(x, b, c)". The rule does not build
			// this form.
			if (node.alias !== null && node.alias.columns.length > 0) return unresolved(node);
			return { ...node, name: withoutSearchedSchema(node.name, searchPath) };
		},
		// Postgres writes "a NATURAL JOIN b" as "a JOIN b USING (id)". The rule does not build this form.
		join: (node) => (node.isNatural ? unresolved(node) : node),
		// Postgres writes "email SIMILAR TO '%a'" as "(email)::text ~ similar_to_escape('%a'::text)". The rule does not
		// build this form.
		similarTo: unresolved,
		// Postgres writes "FOR UPDATE" with the names of the tables, as "FOR UPDATE OF t". The rule does not build this
		// form.
		lockingClause: unresolved,
	});
	return isResolved ? query : null;
}
