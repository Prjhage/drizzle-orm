import { drizzle } from 'drizzle-orm/node-sqlite';
import { migrate } from 'drizzle-orm/node-sqlite/migrator';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { expect, test } from 'vitest';

function setup(script: string, onTestFinished: (cleanup: () => void) => void) {
	const migrationsFolder = mkdtempSync(join(tmpdir(), 'drizzle-node-sqlite-'));
	onTestFinished(() => rmSync(migrationsFolder, { recursive: true, force: true }));
	const folder = join(migrationsFolder, '20240101010101_initial');
	mkdirSync(folder);
	writeFileSync(join(folder, 'migration.sql'), script);

	const client = new DatabaseSync(':memory:');
	onTestFinished(() => client.close());
	const db = drizzle({ client });
	return { client, run: () => migrate(db, { migrationsFolder }) };
}

test('node-sqlite applies all statements in a migration chunk exactly once', ({ onTestFinished }) => {
	const { client, run } = setup(
		"CREATE TABLE items (name TEXT); INSERT INTO items VALUES ('a;b');",
		onTestFinished,
	);
	run();
	run();
	expect(client.prepare('SELECT name FROM items').all()).toEqual([{ name: 'a;b' }]);
	expect(client.prepare('SELECT * FROM __drizzle_migrations').all()).toHaveLength(1);
});

test('node-sqlite rolls back the entire migration if a later statement fails', ({ onTestFinished }) => {
	const { client, run } = setup(
		'CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1); INSERT INTO items VALUES (1);',
		onTestFinished,
	);
	expect(run).toThrow(/Failed query/);
	expect(client.prepare("SELECT name FROM sqlite_master WHERE name = 'items'").get()).toBeUndefined();
	expect(client.prepare('SELECT * FROM __drizzle_migrations').all()).toHaveLength(0);
});

test('node-sqlite accepts a comment-only chunk after a breakpoint', ({ onTestFinished }) => {
	const { client, run } = setup(
		'CREATE TABLE items (id INTEGER);\n--> statement-breakpoint\n-- No further statements',
		onTestFinished,
	);
	run();
	expect(client.prepare('SELECT * FROM items').all()).toEqual([]);
	expect(client.prepare('SELECT * FROM __drizzle_migrations').all()).toHaveLength(1);
});
