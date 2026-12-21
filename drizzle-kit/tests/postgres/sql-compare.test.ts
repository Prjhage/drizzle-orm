import { ast, type SchemaDescription } from 'open-grammar/postgres/query';
import { isSameAst, isSameQuery, type SameAstOptions, type SqlParseError } from 'src/dialects/postgres/sql-compare';
import { describe, expect, test } from 'vitest';

/** A text as a schema has it, and the text that PostgreSQL 17 returns for it. */
type TextPair = readonly [schema: string, stored: string];

const columnTypes = {
	span: 'interval',
	spans: 'interval[]',
	price: 'numeric',
	data: 'jsonb',
	mood: 'mood',
	a: 'integer',
	b: 'integer',
	c: 'boolean',
	email: 'varchar(255)',
	Email: 'varchar',
	status: 'text',
	name: 'text',
	d: 'date',
	v: 'varchar(20)',
	list: 'integer[]',
	id: 'bigint',
};

const checks: readonly TextPair[] = [
	['a > 0 and b < 5', '((a > 0) AND (b < 5))'],
	['(a > 0 and b < 5) and c', '((a > 0) AND (b < 5) AND c)'],
	["email <> 'test@gmail.com'", "((email)::text <> 'test@gmail.com'::text)"],
	[`lower("Email") = 'x'`, `(lower(("Email")::text) = 'x'::text)`],
	["status in ('a', 'b')", "(status = ANY (ARRAY['a'::text, 'b'::text]))"],
	['a not in (1, 2)', '(a <> ALL (ARRAY[1, 2]))'],
	['a between 1 and 5', '((a >= 1) AND (a <= 5))'],
	['a not between 1 and 5', '((a < 1) OR (a > 5))'],
	["name like 'x%'", "(name ~~ 'x%'::text)"],
	["name not ilike 'x%'", "(name !~~* 'x%'::text)"],
	['a != 1', '(a <> 1)'],
	['cast(a as bigint) > id', '((a)::bigint > id)'],
	['A + B > 0', '((a + b) > 0)'],
	['price * 100 > 5', '((price * (100)::numeric) > (5)::numeric)'],
	['a::pg_catalog.int8 > id', '((a)::bigint > id)'],
	['c is not true or d is null', '((c IS NOT TRUE) OR (d IS NULL))'],
	["case when a > 0 then status = 'x' else c end", "CASE WHEN (a > 0) THEN (status = 'x'::text) ELSE c END"],
	['coalesce(a, b, 0) >= 0 and char_length(name) < 10', '((COALESCE(a, b, 0) >= 0) AND (char_length(name) < 10))'],
	['"t"."a" is null and t.b is null', '((a IS NULL) AND (b IS NULL))'],
	["d > date '2020-01-01'", "(d > '2020-01-01'::date)"],
	["mood = 'happy'", "(mood = 'happy'::mood)"],
	[
		'id > 9007199254740993 and a > -5 and price < -1.5',
		"((id > '9007199254740993'::bigint) AND (a > '-5'::integer) AND (price < '-1.5'::numeric))",
	],
	['a in (1)', '(a = 1)'],
	['a > 0 and (b < 5 and c)', '((a > 0) AND ((b < 5) AND c))'],
	['c or (a > 0 or b < 5)', '(c OR ((a > 0) OR (b < 5)))'],
	['c and a between 1 and 5', '(c AND ((a >= 1) AND (a <= 5)))'],
	['c or a not between 1 and 5', '(c OR ((a < 1) OR (a > 5)))'],
	['(a, b) = (1, 2) and c', '(((a = 1) AND (b = 2)) AND c)'],
	['(a, b) <> (1, 2)', '((a <> 1) OR (b <> 2))'],
	["pg_catalog.lower(name) = 'x'", "(lower(name) = 'x'::text)"],
	['case when c then a end > 0', '(CASE WHEN c THEN a ELSE NULL::integer END > 0)'],
];

const policies: readonly TextPair[] = [
	['exists (select 1 from t) and a > 0', '((EXISTS ( SELECT 1 FROM t t_1)) AND (a > 0))'],
	[
		'exists (select 1 from t where t.id > 0 and a > 0)',
		'(EXISTS ( SELECT 1 FROM t t_1 WHERE ((t_1.id > 0) AND (t_1.a > 0))))',
	],
	[
		"(select current_setting('x.y', true)) = name",
		"(( SELECT current_setting('x.y'::text, true) AS current_setting) = name)",
	],
	[
		'exists (select 1 from t as other where other.id = t.id)',
		'(EXISTS ( SELECT 1 FROM t other WHERE (other.id = t.id)))',
	],
	['name = current_user', '(name = CURRENT_USER)'],
];

const defaults: readonly (readonly [column: keyof typeof columnTypes, ...TextPair])[] = [
	['d', 'current_date::date', 'CURRENT_DATE'],
	['d', 'now()', 'now()'],
	['status', "'x'", "'x'::text"],
	['v', "'x'", "'x'::character varying"],
	['d', "'2026-01-01'", "'2026-01-01'::date"],
	['list', "'{}'", "'{}'::integer[]"],
	['list', 'array[1, 2]', 'ARRAY[1, 2]'],
	['a', '1 + 2', '(1 + 2)'],
	['id', "nextval('s'::regclass)", "nextval('s'::regclass)"],
	['c', 'TRUE', 'true'],
	['name', "upper('a') || 'b'", "(upper('a'::text) || 'b'::text)"],
	['price', '100', '100'],
	['data', `'{"some":"test"}'`, `'{"some": "test"}'::jsonb`],
	['span', "'1 day 3 second'", "'1 day 00:00:03'::interval"],
	['span', "'2 hours 30 min'", "'02:30:00'::interval"],
	['span', "'1 year 2 mons -3 days'", "'1 year 2 mons -3 days'::interval"],
	['spans', `'{"1 day 3 second",2 hours}'`, `'{"1 day 00:00:03",02:00:00}'::interval[]`],
];

const differentPairs: readonly (readonly [left: string, right: string, options: SameAstOptions])[] = [
	['a > 0', '(a >= 0)', {}],
	['a and b', '(a OR b)', {}],
	['"Email"', 'email', {}],
	['u.a', 'a', { table: 't' }],
	['(select f(1) as g)', '(select f(1))', {}],
	['a::integer', 'a', {}],
	['id::text', 'id', { columnTypes: { id: 'integer' } }],
	['id::text', 'id', {}],
	["'x'::text", "'y'::text", {}],
	['a + b', '(b + a)', {}],
	['now()', 'CURRENT_TIMESTAMP', {}],
	["'1 day'", "'2 days'", { type: 'interval' }],
	["'1 day'", "'24 hours'", { type: 'interval' }],
];

describe('isSameAst', () => {
	test.each(checks)('check: %s', (schema, stored) => {
		expect(isSameAst(schema, stored, ast.expression, { columnTypes, table: 't' })).toBe(true);
	});

	test.each(policies)('policy: %s', (schema, stored) => {
		expect(isSameAst(schema, stored, ast.expression, { columnTypes, table: 't' })).toBe(true);
	});

	test.each(defaults)('default of %s: %s', (column, schema, stored) => {
		expect(isSameAst(schema, stored, ast.expression, { type: columnTypes[column] })).toBe(true);
	});

	test.each(differentPairs)('%s is not %s', (left, right, options) => {
		expect(isSameAst(left, right, ast.expression, options)).toBe(false);
	});

	test('lists of nodes and texts without SQL', () => {
		expect(isSameAst('lower(a), (a + b)', 'LOWER(a), a + b', ast.expressionList)).toBe(true);
		expect(isSameAst('a, b', 'b, a', ast.expressionList)).toBe(false);
		expect(isSameAst('a, b', 'a', ast.expressionList)).toBe(false);
		expect(isSameAst('', '  ', ast.with, { type: 'text' })).toBe(true);
		expect(isSameAst('', 'with a as (select 1)', ast.with)).toBe(false);
		expect(isSameAst('', 'with', ast.with)).toBe(false);
	});

	test('the types reject a definition that gives no nodes', () => {
		// The function is not called, because only the compiler checks the definition.
		const compare = () => {
			// @ts-expect-error The result of the definition is a list of strings.
			isSameAst('a', 'a', ast.qualifiedName);
			// @ts-expect-error The result of the definition is an object without a kind.
			isSameAst('DAY', 'DAY', ast.intervalFields);
		};
		expect(compare).toBeTypeOf('function');
	});

	test('type names are compared by their canonical name', () => {
		expect(isSameAst('int', 'integer', ast.typeName)).toBe(true);
		expect(isSameAst('decimal(10, 2)', 'numeric(10,2)', ast.typeName)).toBe(true);
		expect(isSameAst('timestamptz(3)', 'timestamp(3) with time zone', ast.typeName)).toBe(true);
		expect(isSameAst('character varying(20)[]', 'varchar(20)[]', ast.typeName)).toBe(true);
		expect(isSameAst('numeric(6)', 'numeric(6,0)', ast.typeName)).toBe(true);
		expect(isSameAst('numeric(6)', 'numeric(6,1)', ast.typeName)).toBe(false);
		expect(isSameAst('varchar(20)', 'varchar(21)', ast.typeName)).toBe(false);
		expect(isSameAst('int', 'bigint', ast.typeName)).toBe(false);
	});

	test('the expression of an index is compared with the types of the columns', () => {
		const options = { columnTypes: { email: 'varchar' } };
		const definition = ast.indexElement.parts.expression;
		expect(isSameAst('lower(email)', 'lower((email)::text)', definition)).toBe(false);
		expect(isSameAst('lower(email)', 'lower((email)::text)', definition, options)).toBe(true);
		expect(isSameAst('lower(email)', 'upper(email)', definition, options)).toBe(false);
	});

	test('a renamed column', () => {
		expect(isSameAst('a is null and b is null', '"t"."a" is null and "t"."c" is null', ast.expression, {
			table: 't',
			renamedColumns: { b: 'c' },
		})).toBe(true);
		expect(isSameAst('a is null and b is null', 'a is null and c is null', ast.expression)).toBe(false);
	});

	test('texts that do not parse are compared as texts', () => {
		expect(isSameAst('a +', ' a + ', ast.expression)).toBe(true);
		expect(isSameAst('a +', 'a', ast.expression)).toBe(false);
	});

	test('each text that does not parse is reported', () => {
		const reportsOf = (left: string, right: string) => {
			const reports: SqlParseError[] = [];
			isSameAst(left, right, ast.expression, { onParseError: (error) => reports.push(error) });
			return reports;
		};
		expect(reportsOf('(age > 1', 'age > 1 )')).toStrictEqual([
			{ text: '(age > 1', message: 'syntax error at end of input', offset: 8 },
			{ text: 'age > 1 )', message: 'syntax error at or near ")"', offset: 8 },
		]);
		expect(reportsOf('age > 1', '(age > 1)')).toStrictEqual([]);
	});

	test('an error while the tree is built is reported', () => {
		const reports: SqlParseError[] = [];
		// The parser package can throw for a statement that it does not support, but no known text of an expression does it.
		const definition = {
			...ast.expression,
			build: () => {
				throw new Error('no builder');
			},
		};
		expect(isSameAst('a', 'a', definition, { onParseError: (error) => reports.push(error) })).toBe(true);
		expect(reports[0]).toStrictEqual({ text: 'a', message: 'no builder', offset: null });
	});

	test('a default is compared by its value for the types that Postgres stores as a value', () => {
		const isSame = (type: string, left: string, right: string) => isSameAst(left, right, ast.expression, { type });
		expect(isSame('jsonb', `'{"a": 1, "b": 2}'`, `'{"b":2,"a":1}'`)).toBe(true);
		expect(isSame('jsonb', `'{"a": 9007199254740993}'`, `'{"a": 9007199254740992}'`)).toBe(false);
		expect(isSame('json', `'{"a": 1}'`, `'{"a":1}'`)).toBe(true);
		expect(isSame('jsonb[]', String.raw`'{"{\"a\": 1, \"b\": 2}"}'`, String.raw`'{"{\"b\":2,\"a\":1}"}'`)).toBe(true);
		const timestamp = 'timestamp(4) with time zone';
		expect(isSame(timestamp, "'2025-05-23 09:53:53.115+00'", "'2025-05-23 12:53:53.115+03:00'")).toBe(true);
		expect(isSame('timestamptz', "'2026-12-21 14:19:34.46+00'", "'2026-12-21 14:19:34.460+00'")).toBe(true);
		expect(isSame('timestamptz', "'2026-12-21 14:19:34.123456+00'", "'2026-12-21 14:19:34.123457+00'")).toBe(false);
		expect(isSame('timestamptz[]', `'{"2025-05-23 09:53:53.115+00"}'`, `'{"2025-05-23 12:53:53.115+03:00"}'`)).toBe(
			true,
		);
		expect(isSame('time with time zone', "'12:00+00'", "'12:00:00+00'")).toBe(true);
		expect(isSame('time with time zone', "'12:00+00'", "'12:01+00'")).toBe(false);
	});
});

const viewQueries: readonly TextPair[] = [
	['select * from users', 'SELECT id, name, email, age, created_at, is_active, tags, data FROM users'],
	['select "id", "name" from "users"', 'SELECT id, name FROM users'],
	['select "users"."id" from "users" where "users"."id" > 10', 'SELECT id FROM users WHERE id > 10'],
	['select users.* from users', 'SELECT id, name, email, age, created_at, is_active, tags, data FROM users'],
	[
		'select u.*, o.total from users u join orders o on o.user_id = u.id',
		'SELECT u.id, u.name, u.email, u.age, u.created_at, u.is_active, u.tags, u.data, o.total FROM users u JOIN orders o ON o.user_id = u.id',
	],
	[
		'select users.*, orders.total from users, orders',
		'SELECT users.id, users.name, users.email, users.age, users.created_at, users.is_active, users.tags, users.data, orders.total FROM users, orders',
	],
	['select id, title from app.items', 'SELECT id, title FROM app.items'],
	[
		'select "users"."name", "orders"."total" from "users" inner join "orders" on "orders"."user_id" = "users"."id"',
		'SELECT users.name, orders.total FROM users JOIN orders ON orders.user_id = users.id',
	],
	[
		'select name, total from users left join orders on user_id = users.id',
		'SELECT users.name, orders.total FROM users LEFT JOIN orders ON orders.user_id = users.id',
	],
	[
		"select name from users where age in (1, 2, 3) and name like 'a%'",
		"SELECT name FROM users WHERE (age = ANY (ARRAY[1, 2, 3])) AND name ~~ 'a%'::text",
	],
	[
		'select name from users where age between 18 and 65 or email is null',
		'SELECT name FROM users WHERE age >= 18 AND age <= 65 OR email IS NULL',
	],
	["select 1 as a, 'a' as b, true as c, null as d", "SELECT 1 AS a, 'a'::text AS b, true AS c, NULL::text AS d"],
	["select '123'", `SELECT '123'::text AS "?column?"`],
	["select name || '!' from users", `SELECT name || '!'::text AS "?column?" FROM users`],
	['select count(*) from users', 'SELECT count(*) AS count FROM users'],
	[
		'select count(*), max(age) as oldest from users group by is_active having count(*) > 1',
		'SELECT count(*) AS count, max(age) AS oldest FROM users GROUP BY is_active HAVING count(*) > 1',
	],
	['select lower(name), age + 1 from users', 'SELECT lower(name) AS lower, age + 1 AS "?column?" FROM users'],
	[
		'select age::text, name::varchar(10), id::bigint as big from users',
		'SELECT age::text AS age, name::character varying(10) AS name, id::bigint AS big FROM users',
	],
	[
		"select id from users where created_at > '2026-01-01'",
		"SELECT id FROM users WHERE created_at > '2026-01-01 00:00:00+00'::timestamp with time zone",
	],
	[
		"select id from orders where placed_at > date '2026-01-01'",
		"SELECT id FROM orders WHERE placed_at > '2026-01-01'::date",
	],
	[
		'select coalesce(name, email), nullif(age, 0), greatest(age, 1) from users',
		'SELECT COALESCE(name, email::text) AS "coalesce", NULLIF(age, 0) AS "nullif", GREATEST(age, 1) AS "greatest" FROM users',
	],
	[
		'select case when age > 18 then name else email end from users',
		'SELECT CASE WHEN age > 18 THEN name::character varying ELSE email END AS email FROM users',
	],
	[
		"select case when age > 18 then 'adult' end from users",
		`SELECT CASE WHEN age > 18 THEN 'adult'::text ELSE NULL::text END AS "case" FROM users`,
	],
	[
		'select distinct status from orders order by status desc',
		'SELECT DISTINCT status FROM orders ORDER BY status DESC',
	],
	[
		'select id from users order by created_at desc nulls last limit 10 offset 5',
		'SELECT id FROM users ORDER BY created_at DESC NULLS LAST OFFSET 5 LIMIT 10',
	],
	[
		'select user_id, sum(total) from orders group by user_id',
		'SELECT user_id, sum(total) AS sum FROM orders GROUP BY user_id',
	],
	[
		'select id from users where exists (select 1 from orders where orders.user_id = users.id)',
		'SELECT id FROM users WHERE (EXISTS ( SELECT 1 FROM orders WHERE orders.user_id = users.id))',
	],
	[
		'select id from users where id in (select user_id from orders)',
		'SELECT id FROM users WHERE (id IN ( SELECT orders.user_id FROM orders))',
	],
	[
		'select id, (select count(*) from orders o where o.user_id = u.id) as orders from users u',
		'SELECT id, ( SELECT count(*) AS count FROM orders o WHERE o.user_id = u.id) AS orders FROM users u',
	],
	[
		'with recent as (select * from orders where total > 10) select user_id from recent',
		'WITH recent AS ( SELECT orders.id, orders.user_id, orders.total, orders.status, orders.placed_at FROM orders WHERE orders.total > 10::numeric ) SELECT user_id FROM recent',
	],
	[
		'select id from users union all select user_id from orders',
		'SELECT users.id FROM users UNION ALL SELECT orders.user_id AS id FROM orders',
	],
	[
		'select id from users union select user_id from orders order by 1',
		'SELECT users.id FROM users UNION SELECT orders.user_id AS id FROM orders ORDER BY 1',
	],
	[
		'select sub.id from (select id, name from users) sub',
		'SELECT id FROM ( SELECT users.id, users.name FROM users) sub',
	],
	[
		'select * from (select id, name from users) sub',
		'SELECT id, name FROM ( SELECT users.id, users.name FROM users) sub',
	],
	[
		'select row_number() over (partition by user_id order by total) from orders',
		'SELECT row_number() OVER (PARTITION BY user_id ORDER BY total) AS row_number FROM orders',
	],
	['select current_date, now()', 'SELECT CURRENT_DATE AS "current_date", now() AS now'],
	[
		'select localtime, localtimestamp, current_date, current_timestamp, current_user, session_user, current_catalog, current_schema, current_role, user from users',
		'SELECT LOCALTIME AS "localtime", LOCALTIMESTAMP AS "localtimestamp", CURRENT_DATE AS "current_date", CURRENT_TIMESTAMP AS "current_timestamp", CURRENT_USER AS "current_user", SESSION_USER AS "session_user", CURRENT_CATALOG AS "current_catalog", CURRENT_SCHEMA AS "current_schema", CURRENT_ROLE AS "current_role", USER AS "user" FROM users',
	],
	[
		'select current_time, localtime(2), localtimestamp(3), system_user from users',
		'SELECT CURRENT_TIME AS "current_time", LOCALTIME(2) AS "localtime", LOCALTIMESTAMP(3) AS "localtimestamp", SYSTEM_USER AS "system_user" FROM users',
	],
	['select localtime::text from users', 'SELECT (LOCALTIME)::text AS "localtime" FROM users'],
	["select tags[1], data->>'a' from users", `SELECT tags[1] AS tags, data ->> 'a'::text AS "?column?" FROM users`],
	[
		"select id from users where name ilike '%x%' and not is_active",
		"SELECT id FROM users WHERE name ~~* '%x%'::text AND NOT is_active",
	],
	[
		'select id from users where age is not null and age <> 5',
		'SELECT id FROM users WHERE age IS NOT NULL AND age <> 5',
	],
	['select extract(year from created_at) from users', 'SELECT EXTRACT(year FROM created_at) AS "extract" FROM users'],
	[
		'select users.id, i.title from users cross join app.items i',
		'SELECT users.id, i.title FROM users CROSS JOIN app.items i',
	],
	[
		"select o.id from orders o where o.status = any (array['a', 'b'])",
		"SELECT id FROM orders o WHERE status = ANY (ARRAY['a'::text, 'b'::text])",
	],
	['select id as user_id, name "userName" from users', 'SELECT id AS user_id, name AS "userName" FROM users'],
	[
		'select -age as a, age * 2 + 1 as b, (age + 1) * 2 as c from users',
		'SELECT - age AS a, age * 2 + 1 AS b, (age + 1) * 2 AS c FROM users',
	],
	["values (1, 'a'), (2, 'b')", "VALUES (1,'a'::text), (2,'b'::text)"],
	[
		'select users.name, orders.total from users join orders using (id)',
		'SELECT users.name, orders.total FROM users JOIN orders USING (id)',
	],
	[
		'select u.name, x.total from users u, lateral (select total from orders o where o.user_id = u.id limit 1) x',
		'SELECT u.name, x.total FROM users u, LATERAL ( SELECT o.total FROM orders o WHERE o.user_id = u.id LIMIT 1) x',
	],
	[
		'select sum(total) over w from orders window w as (partition by user_id)',
		'SELECT sum(total) OVER w AS sum FROM orders WINDOW w AS (PARTITION BY user_id)',
	],
	[
		'select status, count(*) from orders group by 1 order by 2 desc',
		'SELECT status, count(*) AS count FROM orders GROUP BY status ORDER BY (count(*)) DESC',
	],
	[
		'select upper(name) as label from users order by label',
		'SELECT upper(name) AS label FROM users ORDER BY (upper(name))',
	],
	[
		"select id from users where tags @> array['a'] and data ? 'k'",
		"SELECT id FROM users WHERE tags @> ARRAY['a'::text] AND data ? 'k'::text",
	],
	[
		"select id from users where created_at > now() - interval '1 day'",
		"SELECT id FROM users WHERE created_at > (now() - '1 day'::interval)",
	],
	['select public.users.id from public.users', 'SELECT id FROM users'],
	[
		"select id from users where age not in (1, 2) and name in ('a')",
		"SELECT id FROM users WHERE (age <> ALL (ARRAY[1, 2])) AND name = 'a'::text",
	],
	['select g from generate_series(1, 3) g', 'SELECT g FROM generate_series(1, 3) g(g)'],
	['select 1.50 as a, -1 as b, 1e3 as c', "SELECT 1.50 AS a, '-1'::integer AS b, '1000'::numeric AS c"],
	['select id from users where (age, id) = (1, 2)', 'SELECT id FROM users WHERE age = 1 AND id = 2'],
	[
		'select user_id, total from orders where total > (select avg(total) from orders)',
		'SELECT user_id, total FROM orders WHERE total > (( SELECT avg(orders_1.total) AS avg FROM orders orders_1))',
	],
	[
		"select substring(name from 2 for 3), trim(name), position('a' in name) from users",
		`SELECT SUBSTRING(name FROM 2 FOR 3) AS "substring", TRIM(BOTH FROM name) AS btrim, POSITION(('a'::text) IN (name)) AS "position" FROM users`,
	],
	['select a.id from users a join users b on a.id = b.id', 'SELECT a.id FROM users a JOIN users b ON a.id = b.id'],
	[
		'with a as (select id from users), b as (select id from a) select * from b',
		'WITH a AS ( SELECT users.id FROM users ), b AS ( SELECT a.id FROM a ) SELECT id FROM b',
	],
	[
		'select distinct on (user_id) user_id, total from orders order by user_id, total desc',
		'SELECT DISTINCT ON (user_id) user_id, total FROM orders ORDER BY user_id, total DESC',
	],
	["select now() at time zone 'utc'", "SELECT (now() AT TIME ZONE 'utc'::text) AS timezone"],
	["select id from users where age = '5'", 'SELECT id FROM users WHERE age = 5'],
	['select id from users where age::integer > 5', 'SELECT id FROM users WHERE age > 5'],
	['select id from users where age > 1.5', 'SELECT id FROM users WHERE age::numeric > 1.5'],
];

const unknownViewQueries: readonly TextPair[] = [
	[
		'select * from users join orders using (id)',
		'SELECT users.id, users.name, users.email, users.age, users.created_at, users.is_active, users.tags, users.data, orders.user_id, orders.total, orders.status, orders.placed_at FROM users JOIN orders USING (id)',
	],
	['select name from users natural join orders', 'SELECT users.name FROM users JOIN orders USING (id)'],
	[
		'select u.id from users as u(id, nm)',
		'SELECT id FROM users u(id, nm, email, age, created_at, is_active, tags, data)',
	],
	[
		"select id from users where email similar to '%a'",
		"SELECT id FROM users WHERE email::text ~ similar_to_escape('%a'::text)",
	],
	['select id, name from users where id = 1 for update', 'SELECT id, name FROM users WHERE id = 1 FOR UPDATE OF users'],
];

const tables: SchemaDescription = {
	schemas: [
		{
			name: 'public',
			relations: [
				{
					name: 'users',
					kind: 'table',
					columns: [
						{ name: 'id' },
						{ name: 'name' },
						{ name: 'email' },
						{ name: 'age' },
						{ name: 'created_at' },
						{ name: 'is_active' },
						{ name: 'tags' },
						{ name: 'data' },
					],
				},
				{
					name: 'orders',
					kind: 'table',
					columns: [{ name: 'id' }, { name: 'user_id' }, { name: 'total' }, { name: 'status' }, { name: 'placed_at' }],
				},
			],
		},
		{
			name: 'app',
			relations: [{ name: 'items', kind: 'table', columns: [{ name: 'id' }, { name: 'order_id' }, { name: 'title' }] }],
		},
	],
};

const differentViewQueries: readonly TextPair[] = [
	[
		'select * from users where id > 100',
		'SELECT id, name, email, age, created_at, is_active, tags, data FROM users WHERE id > 101',
	],
	['select * from users', 'SELECT id, name FROM users'],
	['select id from users', 'SELECT id FROM orders'],
	['select id from users', 'SELECT id AS user_id FROM users'],
	['select age::text from users', 'SELECT age FROM users'],
	['select id from users order by id', 'SELECT id FROM users ORDER BY id DESC'],
	[
		"select id from users where created_at > '2026-01-01'",
		"SELECT id FROM users WHERE created_at > '2026-01-02 00:00:00+00'::timestamp with time zone",
	],
	[
		'select id from users union select user_id from orders',
		'SELECT users.id FROM users UNION ALL SELECT orders.user_id AS id FROM orders',
	],
];

describe('isSameQuery', () => {
	test.each(viewQueries)('%s', (schema, stored) => {
		expect(isSameQuery(schema, stored, { schema: tables })).toBe(true);
	});

	// Postgres stores these queries in a form that the comparison does not build.
	test.each(unknownViewQueries)('cannot tell: %s', (schema, stored) => {
		expect(isSameQuery(schema, stored, { schema: tables })).toBe(null);
	});

	test.each(differentViewQueries)('%s is not %s', (left, right) => {
		expect(isSameQuery(left, right, { schema: tables })).toBe(false);
	});

	test('the result is null for a name or a text that cannot be read', () => {
		expect(isSameQuery('select * from users', 'SELECT id FROM users')).toBe(null);
		expect(isSameQuery('select id from users, orders', 'SELECT users.id FROM users, orders')).toBe(null);
		expect(isSameQuery('select id from users where', 'SELECT id FROM users', { schema: tables })).toBe(null);
		expect(isSameQuery('select 1; select 2', 'SELECT 1', { schema: tables })).toBe(null);
		expect(isSameQuery('create view v as select 1', 'SELECT 1', { schema: tables })).toBe(null);
	});

	test('only a text that does not parse is reported', () => {
		const reportsOf = (left: string, right: string) => {
			const reports: SqlParseError[] = [];
			isSameQuery(left, right, { schema: tables, onParseError: (error) => reports.push(error) });
			return reports;
		};
		expect(reportsOf('select id from users where', 'SELECT (id FROM users')).toStrictEqual([
			{ text: 'select id from users where', message: 'syntax error at end of input', offset: 26 },
			{ text: 'SELECT (id FROM users', message: 'syntax error at or near "FROM"', offset: 11 },
		]);
		expect(reportsOf('create view v as select 1', 'SELECT 1')).toStrictEqual([]);
		expect(reportsOf('select missing from users', 'SELECT id FROM users')).toStrictEqual([]);
		expect(reportsOf('', 'SELECT id FROM users')).toStrictEqual([]);
	});

	test('a name with its relation needs no list of columns', () => {
		expect(isSameQuery('select v.id from v', 'SELECT id FROM v')).toBe(true);
		expect(isSameQuery('select v.id, w.id as w_id from v, w', 'SELECT v.id, w.id AS w_id FROM v, w')).toBe(true);
	});

	test('two spellings of one time are equal', () => {
		const query = (text: string) => `select id from users where created_at > '${text}'`;
		expect(isSameQuery(query('2026-01-01 00:00:00+00'), query('2026-01-01 02:00:00+02'))).toBe(true);
		expect(isSameQuery(query('2026-01-01'), query('2026-01-01 00:00:00+02'))).toBe(true);
		expect(isSameQuery(query('2026-01-01 00:00:00+00'), query('2026-01-01 00:00:00+02'))).toBe(false);
	});
});
