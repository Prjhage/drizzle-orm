import { ast, type Expression, parseAst, type StringLiteral, type TypeName } from 'open-grammar/postgres/query';
import { canonicalMoment, canonicalTime } from './moments';
import { lastPartOf } from './names';

interface IntervalUnit {
	readonly names: readonly string[];
	readonly part: 'months' | 'days' | 'microseconds';
	/** How many months, days or microseconds one unit has. */
	readonly factor: number;
}

const intervalUnits: readonly IntervalUnit[] = [
	{ names: ['year', 'yr', 'y'], part: 'months', factor: 12 },
	{ names: ['month', 'mon'], part: 'months', factor: 1 },
	{ names: ['week', 'w'], part: 'days', factor: 7 },
	{ names: ['day', 'd'], part: 'days', factor: 1 },
	{ names: ['hour', 'hr', 'h'], part: 'microseconds', factor: 3_600_000_000 },
	{ names: ['minute', 'min', 'm'], part: 'microseconds', factor: 60_000_000 },
	{ names: ['second', 'sec', 's'], part: 'microseconds', factor: 1_000_000 },
	{ names: ['millisecond', 'ms'], part: 'microseconds', factor: 1000 },
	{ names: ['microsecond', 'us'], part: 'microseconds', factor: 1 },
];

/** The unit with this name in singular or plural and in any letter case, or undefined if no unit has the name. */
function intervalUnitOf(word: string): IntervalUnit | undefined {
	/** The unit that has exactly this name in its list of names. */
	const unitOfName = (name: string) => intervalUnits.find((unit) => unit.names.includes(name));
	const name = word.toLowerCase();
	// The plural comes second, because `ms` is a unit of its own and not the plural of `m`.
	return unitOfName(name) ?? unitOfName(name.replace(/s$/, ''));
}

/** One part of an interval: a time such as `-01:02:03.5`, or a number with a unit such as `2 hours`. */
const intervalPart = /\s*(?:([+-]?)(\d+):(\d+)(?::(\d+(?:\.\d+)?))?|([+-]?\d+(?:\.\d+)?)\s*([a-z]+))/giy;

/**
 * Postgres stores the value of an interval and not its text, so it returns `1 day 3 second` as `1 day 00:00:03`.
 * The function writes the months, the days and the microseconds of both texts: `1 day 3 second` ->
 * `interval 0 1 3000000`. A text of another form, such as `P1D`, does not change.
 */
function canonicalInterval(text: string): string {
	const total = { months: 0, days: 0, microseconds: 0 };
	let end = 0;
	for (const match of text.matchAll(intervalPart)) {
		const [part, sign, hours, minutes, seconds = '0', amount, unitName] = match;
		end = match.index + part.length;
		if (unitName === undefined) {
			const time = Number(hours) * 3_600_000_000 + Number(minutes) * 60_000_000
				+ Math.round(Number(seconds) * 1_000_000);
			total.microseconds += sign === '-' ? -time : time;
			continue;
		}
		const unit = intervalUnitOf(unitName);
		if (unit === undefined) return text;
		total[unit.part] += Math.round(Number(amount) * unit.factor);
	}
	const isWholeTextRead = end > 0 && text.slice(end).trim() === '';
	return isWholeTextRead ? `interval ${total.months} ${total.days} ${total.microseconds}` : text;
}

type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };

/** The same JSON value with sorted keys in every object, also in the objects inside arrays and other objects. */
function withSortedKeys(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(withSortedKeys);
	if (typeof value !== 'object' || value === null) return value;
	return Object.fromEntries(
		Object.entries(value)
			.sort(([left], [right]) => (left < right ? -1 : 1))
			.map(([key, item]) => [key, withSortedKeys(item)]),
	);
}

/**
 * Postgres stores the value of a `jsonb` and not its text, so the white space and the order of the keys can change.
 * The function removes the white space and sorts the keys: `{"b": "x", "a": "y"}` -> `{"a":"y","b":"x"}`. A text that
 * is no JSON does not change.
 */
function canonicalJson(text: string): string {
	try {
		// Each number becomes its text, because a JavaScript number loses the last digits of a large number.
		const value: JsonValue = JSON.parse(
			text,
			(_key, item, context?: { source?: string }) =>
				typeof item === 'number' && context?.source !== undefined ? { '\u0000number': context.source } : item,
		);
		return JSON.stringify(withSortedKeys(value));
	} catch {
		return text;
	}
}

/** The array text with each element changed by `change`, for example each interval in `{"1 day",2 hours}`. */
const mapArrayText = (text: string, change: (element: string) => string): string =>
	text.replace(
		/"((?:[^"\\]|\\.)*)"|[^{},"\s][^{},"]*/g,
		(element, quoted: string | undefined) =>
			change(quoted === undefined ? element.trim() : quoted.replace(/\\(.)/g, '$1')),
	);

/**
 * The types of which two spellings of a literal are one value, with the function that gives one spelling. Postgres
 * stores the value and not the text of these types, except `json`, of which it keeps the text.
 */
const canonicalTexts: ReadonlyMap<string, (text: string) => string> = new Map([
	['json', canonicalJson],
	['jsonb', canonicalJson],
	['timestamptz', canonicalMoment],
	['timetz', canonicalTime],
	['interval', canonicalInterval],
]);

const numberTypes: ReadonlySet<string> = new Set(['int2', 'int4', 'int8', 'numeric', 'float4', 'float8']);

/** A string literal of the type in one spelling, so that two spellings of one value are equal. */
export function canonicalLiteral(literal: StringLiteral, type: TypeName): Expression {
	const typeName = lastPartOf(type.name);
	const isArray = type.arrayBounds.length > 0;
	const canonicalText = canonicalTexts.get(typeName);
	if (canonicalText !== undefined) {
		return {
			...literal,
			value: isArray ? mapArrayText(literal.value, canonicalText) : canonicalText(literal.value),
		};
	}
	return numberTypes.has(typeName) && !isArray ? numberOfText(literal) : literal;
}

// Postgres stores a negative number, and an integer outside the range of int4, as a string with a cast. The function
// turns the string into a number: "'-5'" -> "-5".
function numberOfText(literal: StringLiteral): Expression {
	const number = parseAst(literal.value, ast.expression).ast;
	return number?.kind === 'integerLiteral' || number?.kind === 'numericLiteral' ? number : literal;
}
