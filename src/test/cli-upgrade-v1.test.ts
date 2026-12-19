import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { link, mkdir, readFile, stat, symlink, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { $ } from "bun";
import { upgradeV1Project } from "../core/upgrade-v1.ts";
import { FileSystem } from "../file-system/operations.ts";
import { CLI_AGENT_NUDGE_VERSION } from "../guidelines/index.ts";
import { legacyTaskGeneration } from "../utils/task-generation.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const oldBlock =
	"<!-- BACKLOG.MD GUIDELINES START -->\n<!-- backlog.md-instructions-version: 1.57.4 -->\nOld\n<!-- BACKLOG.MD GUIDELINES END -->\n";
const currentVersion = `<!-- backlog.md-instructions-version: ${CLI_AGENT_NUDGE_VERSION} -->`;
const config = "project_name: Receipts\nfilesystem_only: true\nstatuses: [Open, Released]\n";
const finished = "---\nid: TASK-2\ntitle: Shipped\nstatus: Released\ndependencies: [TASK-1]\n---\nSee [[TASK-1]].\n";

describe("Backlog 1.x first use", () => {
	let root: string;
	const file = (path: string) => join(root, path);
	const read = (path: string) => readFile(file(path), "utf8");
	const cli = (...args: string[]) => $`bun ${getTestCliPath()} ${args}`.cwd(root).quiet();

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("upgrade-v1");
	});
	afterEach(async () => safeCleanup(root));

	it("lists a workspace without marking the caller as upgraded", async () => {
		await Bun.write(file("backlog/config.yml"), config);
		await Bun.write(file("backlog-workspace.yml"), "projects: {}\n");
		await cli("workspace", "list");
		expect(await read("backlog/config.yml")).toBe(config);
	});

	it("keeps the on-disk version when saving a stale settings snapshot", async () => {
		const fs = new FileSystem(root);
		const path = file("backlog/config.yml");
		await Bun.write(path, `${config}data_schema_version: 1\n`);
		const stale = await fs.loadConfig();
		if (!stale) throw new Error("Missing config");
		await cli("task", "list");
		await fs.saveConfig({ ...stale, defaultPort: 7342 });
		expect(Bun.YAML.parse(await read("backlog/config.yml"))).toMatchObject({
			data_schema_version: 2,
			default_port: 7342,
		});
	});

	it("does not mark an incomplete re-init", async () => {
		const source = `${config}data_schema_version: 1\n`;
		await Bun.write(file("backlog/config.yml"), source);
		await mkdir(file("CLAUDE.md"));
		expect((await cli("init", "Receipts", "--defaults", "--no-git").nothrow()).exitCode).toBe(1);
		expect(await read("backlog/config.yml")).toBe(source);
	});

	it("marks a fresh board during init and preserves its version when management is disabled", async () => {
		await cli("init", "Receipts", "--defaults", "--no-git");
		const settings = await read("backlog/config.yml");
		expect(Bun.YAML.parse(settings)).toMatchObject({ data_schema_version: 2 });
		const instructions = await read("AGENTS.md");
		await Bun.write(file("backlog/config.yml"), `${settings}manage_agent_instructions: false\n`);
		await cli("init", "Receipts", "--defaults", "--no-git");
		expect(await read("AGENTS.md")).toBe(instructions);
	});

	it.each(["", "data_schema_version: 1\n"])("upgrades data despite current instructions: %s", async (version) => {
		await Bun.write(file("backlog/config.yml"), config + version);
		await Bun.write(file("AGENTS.md"), oldBlock.replace("1.57.4", CLI_AGENT_NUDGE_VERSION));
		await Bun.write(file("backlog/archive/tasks/task-2 - Shipped.md"), finished);
		await cli("task", "list");
		expect(await read("backlog/completed/task-2 - Shipped.md")).toBe(finished);
		expect(Bun.YAML.parse(await read("backlog/config.yml"))).toMatchObject({ data_schema_version: 2 });
	});

	it("leaves disabled instructions alone during migration, UI startup, settings saves and re-init", async () => {
		await Bun.write(file("backlog/config.yml"), `${config}manage_agent_instructions: false\n`);
		await Bun.write(file("CLAUDE.md"), oldBlock);
		await Bun.write(file("backlog/archive/tasks/task-2 - Shipped.md"), finished);
		await cli("task", "list");
		expect(await read("backlog/completed/task-2 - Shipped.md")).toBe(finished);
		expect(await Bun.file(file("AGENTS.md")).exists()).toBe(false);
		const bytes = Buffer.from([255]);
		await Bun.write(file("AGENTS.md"), bytes);
		await upgradeV1Project(root, "ui");
		await upgradeV1Project(root, "mcp");
		await cli("config", "set", "defaultPort", "6421");
		await cli("init", "Receipts", "--defaults", "--no-git");
		await cli("agent-instructions");
		expect(await readFile(file("AGENTS.md"))).toEqual(bytes);
		expect(await read("CLAUDE.md")).toBe(oldBlock);
		expect(Bun.YAML.parse(await read("backlog/config.yml"))).toMatchObject({
			data_schema_version: 2,
			manage_agent_instructions: false,
		});
	});

	it.each([
		"data_schema_version: 3",
		"data_schema_version: '2'",
		"data_schema_version: 1.5",
		"data_schema_version: 2.0",
		"data_schema_version: null",
		"manage_agent_instructions: 'false'",
		"manage_agent_instructions: null",
	])("rejects %s before writing", async (setting) => {
		const source = `${config}${setting}\n`;
		await Bun.write(file("backlog/config.yml"), source);
		const path = "backlog/archive/tasks/task-2 - Shipped.md";
		await Bun.write(file(path), finished);
		for (const args of [
			["task", "list"],
			["init", "Receipts", "--defaults", "--no-git"],
		]) {
			const result = await cli(...args).nothrow();
			expect(result.exitCode).toBe(1);
			expect(result.stderr.toString()).toContain(setting.split(":")[0] ?? setting);
		}
		expect(await read(path)).toBe(finished);
		expect(await read("backlog/config.yml")).toBe(source);
		expect(await Bun.file(file("AGENTS.md")).exists()).toBe(false);
	});

	it.each(["config", "task"])("rejects invalid UTF-8 in a %s comment before any upgrade writes", async (kind) => {
		const settings = "backlog/config.yml";
		const task = "backlog/tasks/task-1 - Sample.md";
		const comment = Buffer.from([35, 32, 255, 10]);
		const yaml = Buffer.concat([
			Buffer.from(`${config}projects: [Storefront]\n`),
			kind === "config" ? comment : Buffer.alloc(0),
		]);
		const card = Buffer.concat([
			Buffer.from("---\nid: TASK-1\ntitle: Sample\nproject: Storefront\n"),
			kind === "task" ? comment : Buffer.alloc(0),
			Buffer.from("---\nBody\n"),
		]);
		await Bun.write(file(settings), yaml);
		await Bun.write(file(task), card);
		await Bun.write(file("AGENTS.md"), oldBlock);
		const result = await cli("task", "list").nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toMatch(/UTF-8/i);
		expect(await readFile(file(settings))).toEqual(yaml);
		expect(await readFile(file(task))).toEqual(card);
		expect(await read("AGENTS.md")).toBe(oldBlock);
	});

	it("refuses a legacy archive copy before editing the source and retries with a hard link", async () => {
		const source = "backlog/archive/tasks/task-2 - Shipped.md";
		const target = "backlog/completed/task-2 - Shipped.md";
		const original = finished.replace("dependencies:", "project: Sample\ndependencies:");
		await Bun.write(file("backlog/config.yml"), config);
		await Bun.write(file(source), original);
		const identity = await stat(file(source), { bigint: true });
		const hardLink = spyOn(fsPromises, "link").mockRejectedValue(
			Object.assign(new Error("No link"), { code: "EXDEV" }),
		);
		try {
			await expect(upgradeV1Project(root)).rejects.toThrow("hard link");
			expect(await read(source)).toBe(original);
			expect((await stat(file(source), { bigint: true })).ino).toBe(identity.ino);
			expect(await Bun.file(file(target)).exists()).toBe(false);
			expect(await Bun.file(file("AGENTS.md")).exists()).toBe(false);
		} finally {
			hardLink.mockRestore();
		}
		await upgradeV1Project(root);
		const migrated = await read(target);
		expect(migrated).not.toContain("task_generation:");
		expect(migrated).toContain("labels:");
		expect(legacyTaskGeneration(await stat(file(target), { bigint: true }))).toBe(legacyTaskGeneration(identity));
		expect(await Bun.file(file(source)).exists()).toBe(false);
		expect(await read("AGENTS.md")).toContain(currentVersion);
		expect(await upgradeV1Project(root)).toBeUndefined();
		expect(await read(target)).toBe(migrated);
	});

	it("does not assign a generation on first read but records one on an ordinary edit", async () => {
		const task = "backlog/tasks/task-1 - Sample.md";
		const other = "backlog/tasks/task-2 - Other.md";
		const untouched = "---\nid: TASK-2\ntitle: Other\nstatus: Open\n---\nBody\n";
		await Bun.write(file("backlog/config.yml"), config);
		await Bun.write(file(other), untouched);
		await Bun.write(file(task), "---\nid: TASK-1\ntitle: Sample\nstatus: Open\nproject: Storefront\n---\nBody\n");
		const identity = () => stat(file(task), { bigint: true }).then(legacyTaskGeneration);
		const original = await identity();
		await cli("task", "list");
		expect(await identity()).toBe(original);
		const upgraded = await read(task);
		expect(upgraded).not.toContain("task_generation:");
		expect(upgraded).toContain("labels:");
		expect(upgraded).toEndWith("---\nBody\n");
		await cli("task", "list");
		expect(await read(task)).toBe(upgraded);
		expect(await read(other)).toBe(untouched);
		await cli("task", "edit", "1", "--add-label", "checked");
		expect(await read(task)).toContain("task_generation:");
		if (original) expect(await read(task)).toContain(original);
	});

	it("refuses invalid UTF-8 before appending instructions or moving records", async () => {
		const bytes = Buffer.from([35, 32, 255, 10]);
		await Bun.write(file("AGENTS.md"), bytes);
		await Bun.write(file("backlog/config.yml"), config);
		const archived = "backlog/archive/tasks/task-2 - Shipped.md";
		await Bun.write(file(archived), finished);
		const result = await cli("task", "list").nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toMatch(/AGENTS\.md.*UTF-8/);
		expect(await readFile(file("AGENTS.md"))).toEqual(bytes);
		expect(await read(archived)).toBe(finished);
	});

	it("keeps exact integers through first init, normal settings writes and repeated init", async () => {
		const opaque = "external_id: 9007199254740993";
		const settings = "backlog/config.yml";
		await Bun.write(file(settings), `${config}projects: [Storefront]\n${opaque}\n`);
		await Bun.write(
			file("backlog/tasks/task-1 - Sample.md"),
			"---\nid: TASK-1\ntitle: Sample\nproject: Storefront\n---\n",
		);
		await cli("init", "Receipts", "--defaults", "--no-git");
		expect(await read(settings)).toContain(opaque);
		await cli("config", "set", "defaultPort", "7342");
		const saved = await read(settings);
		expect(saved).toContain(opaque);
		expect(Bun.YAML.parse(saved)).toMatchObject({ default_port: 7342, labels: ["Storefront"] });
		await cli("init", "Receipts", "--defaults", "--no-git");
		expect(await read(settings)).toBe(saved);
	});

	it.each(["list", "init"])("rejects damaged CLAUDE instructions before migration via %s", async (command) => {
		const bytes = Buffer.concat([Buffer.from(oldBlock), Buffer.from([255])]);
		await Bun.write(file("CLAUDE.md"), bytes);
		await Bun.write(file("AGENTS.md"), oldBlock);
		await Bun.write(file("backlog/config.yml"), config);
		const archived = "backlog/archive/tasks/task-2 - Shipped.md";
		await Bun.write(file(archived), finished);
		const args = command === "init" ? ["init", "Receipts", "--defaults", "--no-git"] : ["task", "list"];
		const result = await cli(...args).nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toMatch(/CLAUDE\.md.*UTF-8/);
		expect(await readFile(file("CLAUDE.md"))).toEqual(bytes);
		expect(await read("AGENTS.md")).toBe(oldBlock);
		expect(await read(archived)).toBe(finished);
	});

	it("reads a current shared AGENTS marker without allowing init to rewrite it", async () => {
		const current = oldBlock.replace("1.57.4", CLI_AGENT_NUDGE_VERSION);
		await Bun.write(file("backlog/config.yml"), config);
		await Bun.write(file("shared.md"), current);
		await link(file("shared.md"), file("AGENTS.md"));
		await cli("task", "list");
		expect((await cli("init", "Receipts", "--defaults", "--no-git").nothrow()).exitCode).toBe(1);
		expect(await read("shared.md")).toBe(current);
		expect(await read("AGENTS.md")).toBe(current);
	});

	it("keeps opaque integers in settings, tasks and documents", async () => {
		const opaque = "external_id: 9007199254740993";
		const task = "backlog/tasks/task-1 - Sample.md";
		const doc = "backlog/docs/doc-1 - Sample.md";
		await Bun.write(file("backlog/config.yml"), `${config}projects: [Storefront]\n${opaque}\n`);
		await Bun.write(file(task), `---\nid: TASK-1\ntitle: Sample\nproject: Storefront\n${opaque}\n---\n`);
		await Bun.write(file(doc), `---\nid: doc-1\ntitle: Sample\ntags: [receipt]\n${opaque}\n---\n`);
		await cli("task", "list");
		for (const path of [task, doc, "backlog/config.yml"]) {
			const text = await read(path);
			expect(text).toContain(opaque);
			expect(text).toContain("labels:");
		}
	});

	it("merges an indentless tag sequence with existing labels once", async () => {
		const doc = "backlog/docs/doc-1 - Sample.md";
		await Bun.write(file("backlog/config.yml"), config);
		await Bun.write(
			file(doc),
			"---\nid: doc-1\ntitle: Sample\ntags:\n- receipt\n- shared\nlabels: [shared]\n---\nBody\n",
		);
		await cli("task", "list");
		const first = await read(doc);
		expect(first).not.toContain("tags:");
		expect(first).toEndWith("---\nBody\n");
		expect(Bun.YAML.parse(first.split("---")[1] ?? "")).toMatchObject({ labels: ["shared", "receipt"] });
		await cli("task", "list");
		expect(await read(doc)).toBe(first);
	});

	it.each(["AGENTS.md", "backlog/config.yml", "backlog/tasks/task-1 - Sample.md"])(
		"refuses a shared file at %s without marking the upgrade complete",
		async (path) => {
			const outside = await createTestDirOutsideRepository("upgrade-shared");
			try {
				const target = join(outside, "original");
				const records = {
					"AGENTS.md": oldBlock,
					"backlog/config.yml": `${config}projects: [Storefront]\n`,
					"backlog/tasks/task-1 - Sample.md": "---\nid: TASK-1\ntitle: Sample\nproject: Storefront\n---\n",
				};
				for (const [name, text] of Object.entries(records)) {
					await Bun.write(name === path ? target : file(name), text);
				}
				await mkdir(dirname(file(path)), { recursive: true });
				if (process.platform === "win32") await link(target, file(path));
				else await symlink(target, file(path));
				const result = await cli("task", "list").nothrow();
				expect(result.exitCode).toBe(1);
				expect(result.stderr.toString()).toContain("external or shared link");
				for (const [name, text] of Object.entries(records)) {
					expect(await read(name)).toBe(text);
					if (path === name) expect(await readFile(target, "utf8")).toBe(text);
				}
			} finally {
				await safeCleanup(outside);
			}
		},
	);

	it.each(["docs/nested", "tasks", "completed"])("rejects an external directory at %s before writing", async (dir) => {
		const outside = await createTestDirOutsideRepository("upgrade-outside");
		try {
			const link = file(`backlog/${dir}`);
			await mkdir(dirname(link), { recursive: true });
			await Bun.write(file("backlog/config.yml"), config);
			const archived = "backlog/archive/tasks/task-2 - Shipped.md";
			await Bun.write(file(archived), finished);
			const record = join(outside, dir === "tasks" ? "task-1 - Sample.md" : "doc-1 - Sample.md");
			const id = dir === "tasks" ? "TASK-1" : "doc-1";
			const text = `---\nid: ${id}\ntitle: Sample\nproject: Storefront\ntags: [receipt]\n---\n`;
			await Bun.write(record, text);
			await symlink(outside, link, process.platform === "win32" ? "junction" : "dir");
			const result = await cli("task", "list").nothrow();
			expect(result.exitCode).toBe(1);
			expect(await readFile(record, "utf8")).toBe(text);
			expect(await Bun.file(join(outside, "task-2 - Shipped.md")).exists()).toBe(false);
			expect(await read(archived)).toBe(finished);
			expect(await Bun.file(file("AGENTS.md")).exists()).toBe(false);
		} finally {
			await safeCleanup(outside);
		}
	});

	it("turns categories and document tags into searchable labels before resolving a workspace", async () => {
		await Bun.write(file("AGENTS.md"), oldBlock);
		await Bun.write(
			file("backlog/config.yml"),
			`${config}projects: [Storefront, Checkout]\nlabels: [urgent]\ncustom: keep\n`,
		);
		const task = "backlog/tasks/task-1 - Receipt.md";
		const doc = "backlog/docs/finance/doc-1 - Payments.md";
		await Bun.write(
			file(task),
			"---\nid: TASK-1\ntitle: Receipt\nstatus: Open\nproject: Storefront\nlabels: [urgent]\n---\n",
		);
		await Bun.write(
			file("backlog/drafts/draft-1 - Draft.md"),
			"---\nid: DRAFT-1\ntitle: Draft\nstatus: Draft\nproject: Checkout\n---\n",
		);
		await Bun.write(
			file(doc),
			"---\r\nid: doc-1\r\ntitle: Payments\r\nlabels: [Prior, Finance]\r\ntags: [receipt, finance]\r\ncustom: 'keep'\r\n---\r\nSee [[TASK-1]].\r\n",
		);
		// A refused edit must not consume the upgrade or rewrite the record it promised to leave alone.
		const beforeEdit = await read(task);
		const refused = await cli("task", "edit", "1", "--label", "").nothrow();
		expect(refused.exitCode).toBe(1);
		expect(refused.stderr.toString()).toContain("--clear-labels");
		expect(await read(task)).toBe(beforeEdit);
		expect(await read("AGENTS.md")).toBe(oldBlock);

		const result = await cli("task", "list", "--labels", "Storefront", "--json");
		expect(result.json().tasks).toMatchObject([{ id: "TASK-1", labels: ["urgent", "Storefront"] }]);
		const drafts = await cli("draft", "list", "--json");
		expect(drafts.json().drafts).toMatchObject([{ id: "DRAFT-1", labels: ["Checkout"] }]);
		const docs = await cli("doc", "list", "--labels", "receipt", "--json");
		expect(docs.json().documents).toMatchObject([{ id: "doc-1", labels: ["Prior", "Finance", "receipt"] }]);
		expect(await read(doc)).toEndWith("custom: 'keep'\r\n---\r\nSee [[TASK-1]].\r\n");
		expect(await read("backlog/config.yml")).toContain("custom: keep");
		expect(await read("AGENTS.md")).toContain(currentVersion);
		// Restoring the old block must not undo a user's later label edit.
		await cli("task", "edit", "1", "--remove-label", "Storefront");
		const before = await Promise.all([read(doc), read(task)]);
		await Bun.write(file("AGENTS.md"), oldBlock);
		await cli("task", "list");
		expect(await read("AGENTS.md")).toContain(currentVersion);
		expect(await Promise.all([read(doc), read(task)])).toEqual(before);
	});

	it("keeps CRM metadata and history across a 1.x upgrade and a repeated startup", async () => {
		const settings = {
			board_projects: [{ key: "alpha", name: "Sample", code: "ALP" }],
			web_show_tracker: false,
			web_show_users: true,
			web_show_releases: false,
			web_show_stage_durations: false,
		};
		const metadata = {
			project_key: "alpha",
			task_author: "@sample-a",
			task_analyst: "@sample-b",
			task_developer: "@sample-c",
			task_tester: "@sample-d",
			jira_key: "DEMO-1",
			jira_title: "Example",
			task_generation: "00000000-0000-4000-8000-000000000001",
			status_history: [{ status: "Released", entered_at: "2025-01-01T10:00:00.000Z" }],
			activity_history: [{ kind: "summary", at: "2025-01-01T10:00:00.000Z", text: "Checked sample." }],
			workflow_history: [{ at: "2025-01-01T10:00:00.000Z", checked: { ac: [1] } }],
			work_options: ["sample"],
		};
		const yaml = (values: Record<string, unknown>) =>
			Object.entries(values)
				.map(([key, value]) => `${key}: ${JSON.stringify(value)}\n`)
				.join("");
		const custom = "# Local instructions\nKeep this paragraph.\n";
		await Bun.write(file("AGENTS.md"), custom + oldBlock.replace("1.57.4", "1.57.4-\u04218"));
		const uuid = "TASK-00000000-0000-4000-8000-000000000002";
		const queued = `backlog/task-uuid/${uuid.toLowerCase()} - Sample.md`;
		const pending = `---\nid: ${uuid}\ntitle: Sample\nstatus: Open\nproject_key: alpha\n---\n[[TASK-2]]\n`;
		await Bun.write(file(queued), pending);
		await Bun.write(file("backlog/config.yml"), `${config}projects: [Checkout]\n${yaml(settings)}`);
		const archived = "backlog/archive/tasks/task-2 - Shipped.md";
		const completed = "backlog/completed/task-2 - Shipped.md";
		await Bun.write(
			file(archived),
			finished.replace("dependencies:", `${yaml(metadata)}project: Checkout\ndependencies:`),
		);
		await cli("task", "list", "--completed", "--json");
		const snapshot = () => Promise.all([read(completed), read("backlog/config.yml"), read("AGENTS.md"), read(queued)]);
		const first = await snapshot();
		const header = Bun.YAML.parse(first[0].split("---")[1] ?? "");
		expect(header).toMatchObject({ ...metadata, id: "TASK-2", dependencies: ["TASK-1"], labels: ["Checkout"] });
		expect(header).not.toHaveProperty("project");
		expect(first[0]).toEndWith("---\nSee [[TASK-1]].\n");
		expect(Bun.YAML.parse(first[1])).toMatchObject({ ...settings, labels: ["Checkout"] });
		expect(first[2]).toContain(currentVersion);
		expect(first[2]).toStartWith(custom);
		expect(first[3]).toBe(pending);
		expect(await Bun.file(file(archived)).exists()).toBe(false);
		await cli("task", "list", "--completed", "--json");
		expect(await snapshot()).toEqual(first);
	});

	it("routes concurrent creates using the upgraded config and assigns the next IDs once", async () => {
		await Bun.write(file("backlog/config.yml"), `${config}projects: [Checkout]\n`);
		await Bun.write(
			file("backlog/tasks/task-1 - Original.md"),
			"---\nid: TASK-1\ntitle: Original\nstatus: Open\nproject: Checkout\n---\n",
		);
		const created = await Promise.all(
			Array.from({ length: 10 }, (_, i) => cli("task", "create", `Worker ${i}`).nothrow()),
		);
		for (const result of created) expect(result.exitCode).toBe(0);
		const tasks = (await cli("task", "list", "--sort", "id", "--json")).json().tasks;
		expect(tasks.map((task: { id: string }) => task.id)).toEqual(Array.from({ length: 11 }, (_, i) => `TASK-${i + 1}`));
	});

	it("protects completed history on the first command in a root-config MCP project", async () => {
		const custom =
			"# Project rules\nA quote: <!-- BACKLOG.MD GUIDELINES START --> in prose.\n<!-- groma:start -->\nGroma\n<!-- groma:end -->\n";
		await Bun.write(file("AGENTS.md"), custom);
		await Bun.write(file("backlog.config.yml"), `${config}backlog_directory: .backlog\n`);
		const parked = finished.replaceAll("TASK-2", "TASK-3").replace("Released", "Open");
		await Bun.write(file(".backlog/archive/tasks/task-2 - Shipped.md"), finished);
		await Bun.write(file(".backlog/archive/tasks/task-3 - Parked.md"), parked);
		const deletion = await cli("task", "delete", "2").nothrow();
		expect(deletion.exitCode).toBe(1);
		expect(deletion.stderr.toString()).toContain("--force");
		expect(await read(".backlog/completed/task-2 - Shipped.md")).toBe(finished);
		expect(await read(".backlog/archive/tasks/task-3 - Parked.md")).toBe(parked);
		expect(await read("AGENTS.md")).toStartWith(custom);
		expect(await read("AGENTS.md")).toContain(currentVersion);
	});

	it.each(["yaml", "utf8"])("keeps readable documents available and retries after %s repair", async (kind) => {
		await Bun.write(file("backlog/config.yml"), config);
		const broken = "backlog/docs/doc-2 - Broken.md";
		await Bun.write(file("backlog/docs/doc-1 - Good.md"), "---\nid: doc-1\ntitle: Good\n---\nVisible\n");
		const bytes =
			kind === "yaml"
				? Buffer.from("---\nid: doc-2\ntitle: [broken\ntags: [receipt]\n---\n")
				: Buffer.concat([Buffer.from("---\nid: doc-2\ntitle: Broken\ntags: [receipt]\n---\n"), Buffer.from([255])]);
		await Bun.write(file(broken), bytes);

		const result = await cli("doc", "view", "doc-1", "--plain");
		expect(result.stdout.toString()).toContain("Visible");
		expect(result.stderr.toString()).toContain("doc-2 - Broken.md");
		expect(await readFile(file(broken))).toEqual(bytes);
		expect(await read("backlog/config.yml")).toBe(config);
		expect(await Bun.file(file("AGENTS.md")).exists()).toBe(false);

		await Bun.write(file(broken), "---\nid: doc-2\ntitle: Fixed\ntags: [receipt]\n---\n");
		const docs = await cli("doc", "list", "--labels", "receipt", "--json");
		expect(docs.json().documents).toMatchObject([{ id: "doc-2", labels: ["receipt"] }]);
		expect(Bun.YAML.parse(await read("backlog/config.yml"))).toMatchObject({ data_schema_version: 2 });
		expect(await read("AGENTS.md")).toContain(currentVersion);
	});

	it("leaves a conflicting completed ID and the upgrade marker untouched until the conflict is resolved", async () => {
		const archived = "backlog/archive/tasks/task-2 - Shipped.md";
		const existing = "backlog/completed/task-02 - Different.md";
		await Bun.write(file("backlog/config.yml"), config);
		await Bun.write(file(archived), finished);
		await Bun.write(file(existing), finished.replace("Shipped", "Different"));
		const result = await cli("task", "list").nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("TASK-2");
		expect(await read(archived)).toBe(finished);
		expect(await read(existing)).toContain("Different");
		const doctor = await cli("doctor").nothrow();
		expect(doctor.stdout.toString()).toContain("Repair preview");
		expect(await Bun.file(file("AGENTS.md")).exists()).toBe(false);
		await unlink(file(existing));
		const completed = await cli("task", "list", "--completed", "--json");
		expect(completed.json().tasks).toMatchObject([{ id: "TASK-2" }]);
		expect(await read("AGENTS.md")).toContain(currentVersion);
	});

	it("keeps explicitly configured offline mounts alongside a legacy category", async () => {
		await Bun.write(file("backlog/config.yml"), `${config}projects: [Checkout, offline/, 'api\\']\n`);
		await Bun.write(
			file("backlog/tasks/task-1 - Receipt.md"),
			"---\nid: TASK-1\ntitle: Receipt\nstatus: Open\nproject: Checkout\n---\n",
		);
		await cli("--project", ".", "task", "list");
		const updated = Bun.YAML.parse(await read("backlog/config.yml"));
		expect(updated).toMatchObject({ projects: ["offline/", "api\\"], labels: ["Checkout"] });
	});

	it("rejects a move when the archive filename claims another completed ID", async () => {
		const archived = "backlog/archive/tasks/task-1 - Shipped.md";
		const existing = "backlog/completed/task-01 - First.md";
		await Bun.write(file("backlog/config.yml"), config);
		await Bun.write(file(archived), finished);
		await Bun.write(file(existing), finished.replace("TASK-2", "TASK-1"));
		const result = await cli("task", "list").nothrow();
		expect(result.exitCode).toBe(1);
		expect(result.stderr.toString()).toContain("TASK-1");
		expect(await read(archived)).toBe(finished);
		expect(await Bun.file(file("AGENTS.md")).exists()).toBe(false);
	});

	it("keeps configured children and skips further data upgrades even if instructions change", async () => {
		const workspace = `${config}projects: [api, ./offline]\n`;
		await Bun.write(file("backlog/config.yml"), workspace);
		await Bun.write(file("api/backlog/config.yml"), "project_name: API\nfilesystem_only: true\n");
		await Bun.write(file("AGENTS.md"), oldBlock.replace(/<!-- backlog.md-instructions-version: .* -->\n/, ""));
		await cli("--project", ".", "task", "list");
		expect(await read("backlog/config.yml")).toBe(`${workspace}data_schema_version: 2\n`);
		expect(await read("AGENTS.md")).toContain(currentVersion);
		const archived = "backlog/archive/tasks/task-2 - Shipped.md";
		await Bun.write(file(archived), finished);
		await cli("--project", ".", "task", "list");
		expect(await read(archived)).toBe(finished);
		await Bun.write(file("AGENTS.md"), oldBlock);
		await cli("--project", ".", "task", "list");
		expect(await read("AGENTS.md")).toContain(currentVersion);
		await unlink(file("AGENTS.md"));
		await cli("--project", ".", "task", "list");
		expect(await read(archived)).toBe(finished);
	});
});
