import { expect, test } from "bun:test";
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { resolve } from "node:path";

test("gen:check detects the same stale file until gen rewrites it", async () => {
	const root = resolve(import.meta.dir, "..");
	const directory = await mkdtemp("/var/tmp/tochka-gen-");
	const schema = resolve(directory, "packages/tochka-sdk/src/_generated/schema.d.ts");
	const spec = JSON.stringify({
		openapi: "3.0.0",
		info: { title: "Test", version: "1" },
		servers: [{ url: "https://uapi.example.com" }, { url: "https://sandbox.example.com" }],
		paths: { "/item": { get: { responses: { 200: { description: "OK" } } } } },
	});
	const run = (script: string) => Bun.spawnSync(["bun", "run", script], { cwd: directory });

	try {
		await mkdir(resolve(directory, "specs"));
		await Promise.all([
			copyFile(resolve(root, "package.json"), resolve(directory, "package.json")),
			cp(resolve(root, "tools"), resolve(directory, "tools"), { recursive: true }),
			symlink(resolve(root, "node_modules"), resolve(directory, "node_modules")),
			writeFile(resolve(directory, "specs/openapi.json"), spec),
			writeFile(resolve(directory, "specs/pay-gateway.json"), spec),
		]);
		const generated = run("gen");
		expect(generated.exitCode, generated.stderr.toString()).toBe(0);
		const stale = `${await readFile(schema, "utf8")}\n// stale\n`;
		await writeFile(schema, stale);
		const checks = [run("gen:check"), run("gen:check")];
		expect(checks.map((check) => check.exitCode)).toEqual([1, 1]);
		for (const check of checks) expect(check.stderr.toString()).toContain("schema.d.ts");
		expect(await readFile(schema, "utf8")).toBe(stale);
		expect(run("gen").exitCode).toBe(0);
		expect(run("gen:check").exitCode).toBe(0);
	} finally {
		await rm(directory, { recursive: true, force: true });
	}
});
