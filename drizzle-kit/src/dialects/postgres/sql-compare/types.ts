import { ast, parseAst, type TypeName } from 'open-grammar/postgres/query';
import { serializeNode } from './equality';
import { withoutCatalogSchema } from './names';

/** The types between which Postgres casts a string without a change of the value. */
const stringTypes: ReadonlySet<string> = new Set(['text', 'varchar', 'bpchar']);

// `format_type` writes the scale 0 of a numeric type. The function removes it: "numeric(6,0)" -> "numeric(6)".
function withoutZeroScale(type: TypeName): TypeName {
	const [precision, scale] = type.modifiers;
	const hasZeroScale = type.name.at(-1) === 'numeric' && type.modifiers.length === 2
		&& scale.kind === 'integerLiteral' && scale.value === 0;
	return hasZeroScale ? { ...type, modifiers: [precision] } : type;
}

/**
 * The type without the schema `pg_catalog` and without the scale 0, because one type can have both spellings:
 * "pg_catalog.int8" -> "int8" and "numeric(6,0)" -> "numeric(6)". The parser already reads "bigint" as "int8".
 */
export function canonicalTypeName(type: TypeName): TypeName {
	return { ...withoutZeroScale(type), name: withoutCatalogSchema(type.name) };
}

/** Reads the text of a type. The result is null for a text with a syntax error. */
export function parseTypeName(text: string): TypeName | null {
	const type = parseAst(text, ast.typeName).ast;
	return type === null ? null : canonicalTypeName(type);
}

// True for `text`, `varchar` and `bpchar` without a schema and without array brackets.
const isStringType = (type: TypeName): boolean =>
	type.name.length === 1 && type.arrayBounds.length === 0 && stringTypes.has(type.name[0]);

/**
 * True if a cast from one type to the other type does not change a value. The string types are the same type here,
 * because Postgres casts a `varchar` column to `text` to compare it: it writes "(email)::text" for the column `email`.
 */
export function isSameType(left: TypeName, right: TypeName): boolean {
	if (isStringType(left) && isStringType(right)) return true;
	if (left.name.length > 1 && right.name.length > 1) return serializeNode(left) === serializeNode(right);
	// Postgres writes the schema of a type only if the search path does not have it. The function removes the schema:
	// "app.mood" -> "mood".
	const withoutSchema = (type: TypeName): TypeName => ({ ...type, name: type.name.slice(-1) });
	return serializeNode(withoutSchema(left)) === serializeNode(withoutSchema(right));
}
