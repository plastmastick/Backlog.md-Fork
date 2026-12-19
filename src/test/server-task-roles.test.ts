import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { mkdir, readdir, stat, utimes } from "node:fs/promises";
import { dirname, join } from "node:path";
import { $ } from "bun";
import { FileSystem } from "../file-system/operations.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import { BacklogServer } from "../server/index.ts";
import type { Task } from "../types/index.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const CLI_PATH = getTestCliPath();
const ASSIGNEE = ["@demo-owner"];
const ROLES = {
	taskAuthor: "@demo-author",
	taskAnalyst: "Demo  Analyst",
	taskDeveloper: "123",
	taskTester: "@demo-tester",
};
const YAML_ROLES = {
	task_author: ROLES.taskAuthor,
	task_analyst: ROLES.taskAnalyst,
	task_developer: ROLES.taskDeveloper,
	task_tester: ROLES.taskTester,
};
const EMPTY_ROLES = { taskAuthor: null, taskAnalyst: null, taskDeveloper: null, taskTester: null };
const BODY = [
	"## Description",
	"",
	"<!-- SECTION:DESCRIPTION:BEGIN -->",
	"Keep this description.",
	"<!-- SECTION:DESCRIPTION:END -->",
	"",
	"## Acceptance Criteria",
	"",
	"<!-- AC:BEGIN -->",
	"- [ ] #1 Keep this criterion.",
	"<!-- AC:END -->",
	"",
	"## Extra Section",
	"",
	"Keep this section too.",
].join("\n");
const EXTRA = "# Opaque metadata\nexternal: {owner: 'routing', code: 007}\n";

describe("BacklogServer task roles", () => {
	let root: string;
	let filesystem: FileSystem;
	let server: BacklogServer;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("server-task-roles");
		filesystem = new FileSystem(root);
		await filesystem.ensureBacklogStructure();
		await filesystem.saveConfig({
			projectName: "Server task roles",
			statuses: ["To Do", "In Progress", "Done"],
			labels: [],
			prefixes: { task: "task" },
			dateFormat: "YYYY-MM-DD",
			filesystemOnly: true,
			remoteOperations: false,
			autoCommit: false,
		});
		server = new BacklogServer(root);
		await server.start(0, false);
	});

	afterEach(async () => {
		await server?.stop();
		await safeCleanup(root);
	});

	function request(path: string, method = "GET", body?: unknown): Promise<Response> {
		return fetch(`http://127.0.0.1:${server.getPort()}${path}`, {
			method,
			...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		});
	}

	it("preflights the entire mixed completion batch before writing any file", async () => {
		const ids: string[] = [];
		for (const checked of [true, false]) {
			const response = await request("/api/tasks", "POST", {
				title: checked ? "Ready" : "Pending",
				acceptanceCriteriaItems: [{ text: "Review", checked }],
			});
			expect(response.status).toBe(201);
			ids.push((await response.json()).id);
		}
		const files = () => Promise.all(ids.map(savedMarkdown));
		const before = await files();
		const move = { taskIds: ids, targetStatus: "Done" };
		const rejected = await request("/api/tasks/move", "POST", move);
		expect(rejected.status).toBe(409);
		expect(await rejected.json()).toMatchObject({ code: "UNCHECKED_CRITERIA" });
		expect(await files()).toEqual(before);
		const confirmed = await request("/api/tasks/move", "POST", { ...move, force: true });
		expect(confirmed.status).toBe(200);
		expect(await confirmed.json()).toMatchObject({ success: true, failures: [] });
		for (const id of ids) expect((await filesystem.loadTask(id))?.status).toBe("Done");
	});

	async function savedMarkdown(id: string): Promise<string> {
		const record = await filesystem.loadTask(id);
		if (!record?.filePath) throw new Error(`Missing saved task ${id}`);
		return await Bun.file(record.filePath).text();
	}

	function expectNoRoleKeys(source: string): void {
		const { frontmatter } = parseMarkdown(source);
		for (const key of Object.keys(YAML_ROLES)) expect(frontmatter).not.toHaveProperty(key);
	}

	it("persists only known type colors and can reset a color without changing a task or other settings", async () => {
		const made = await request("/api/tasks", "POST", { title: "Sample card", type: "bug" });
		expect(made.status).toBe(201);
		const { id } = (await made.json()) as Task;
		const task = await savedMarkdown(id);
		const route = "/api/config";
		const original = await (await request(route)).json();
		const set = await request(route, "PUT", { taskTypeColors: { BUG: "#11AAFF", feature: "#182433" } });
		expect(set.status).toBe(200);
		const colors = { bug: "#11aaff", feature: "#182433" };
		expect(await set.json()).toMatchObject({
			taskTypeColors: colors,
			projectName: original.projectName,
			statuses: original.statuses,
		});
		for (const taskTypeColors of [{ other: "#ffffff" }, { bug: "url(sample)" }, { bug: "#123456", BUG: "#234567" }]) {
			expect((await request(route, "PUT", { taskTypeColors })).status).toBe(400);
		}
		await request(route, "PUT", { defaultPort: 7341 });
		expect(await (await request(route)).json()).toMatchObject({ taskTypeColors: colors, defaultPort: 7341 });
		const get = await $`bun ${CLI_PATH} config get task_type_colors`.cwd(root).quiet().nothrow();
		expect(get.exitCode, get.stderr.toString()).toBe(0);
		expect(JSON.parse(get.stdout.toString())).toEqual(colors);
		const reset = await $`bun ${CLI_PATH} config set task_type_colors ${'{"feature":"#182433"}'}`
			.cwd(root)
			.quiet()
			.nothrow();
		expect(reset.exitCode, reset.stderr.toString()).toBe(0);
		const resetConfig = await (await request(route)).json();
		expect(resetConfig.taskTypeColors).toEqual({ feature: "#182433" });
		expect(resetConfig.defaultPort).toBe(7341);
		expect(await savedMarkdown(id)).toBe(task);
	});

	it("lists the existing participants and updates only one known participant's descriptive role", async () => {
		const source = '["@sample-first", "@Sample-Second", "@sample-second"]\n';
		const directory = join(filesystem.backlogDir, "participants.json");
		await Bun.write(directory, source);
		const made = await request("/api/tasks", "POST", { title: "Sample card", taskAnalyst: "@sample-first" });
		expect(made.status).toBe(201);
		const { id } = (await made.json()) as Task;
		const task = await savedMarkdown(id);
		const roles = "/api/participant-roles";
		const route = "/api/config";
		const setRole = (login: string, role: unknown) => request(route, "PUT", { participantRole: { login, role } });
		expect(await (await request(roles)).json()).toEqual(
			JSON.parse(source).map((login: string) => ({ login, role: null })),
		);
		const concurrent = await Promise.all([
			setRole("@Sample-FIRST", "PO"),
			setRole("@sample-SECOND", "QA"),
			request(route, "PUT", { taskTypeColors: { bug: "#123456" } }),
		]);
		expect(concurrent.map(({ status }) => status)).toEqual([200, 200, 200]);
		for (const [login, role] of [
			["@unknown", "PM"],
			["@sample-first", "Owner"],
			["@sample-first", ""],
			["@unknown", null],
		] as const) {
			expect((await setRole(login, role)).status).toBe(400);
		}
		expect((await request(route, "PUT", { defaultPort: 7342 })).status).toBe(200);
		expect(await (await request(roles)).json()).toEqual([
			{ login: "@sample-first", role: "PO" },
			{ login: "@Sample-Second", role: "QA" },
			{ login: "@sample-second", role: "QA" },
		]);
		expect((await setRole("@sample-first", null)).status).toBe(200);
		expect(await (await request(route)).json()).toMatchObject({
			defaultPort: 7342,
			taskTypeColors: { bug: "#123456" },
			participantRoles: { "@sample-second": "QA" },
		});
		expect(await (await request("/api/participants")).json()).toEqual(["@sample-first", "@Sample-Second"]);
		expect(await Bun.file(directory).text()).toBe(source);
		expect(await savedMarkdown(id)).toBe(task);
	});

	it.each([
		["task_type_colors", { taskTypeColors: { bug: "#16354a" } }, { bug: "#16354a" }],
		["participant_roles", { participantRole: { login: "@sample-first", role: "QA" } }, { "@sample-first": "QA" }],
	] as const)("replaces a blank YAML %s with a map on the first update", async (key, patch, expected) => {
		const file = Bun.file(filesystem.configFilePath);
		await Bun.write(file, `${await file.text()}\n${key}: # Start empty\ncustom_setting: {mode: sample, count: 2}\n`);
		await Bun.write(join(filesystem.backlogDir, "participants.json"), '["@sample-first"]');
		const updated = await request("/api/config", "PUT", patch);
		expect(updated.status, await updated.clone().text()).toBe(200);
		const config = await (await request("/api/config")).json();
		expect(config[key === "task_type_colors" ? "taskTypeColors" : "participantRoles"]).toEqual(expected);
		const saved = await file.text();
		expect(saved).toContain("# Start empty");
		expect(saved).toContain("custom_setting: {mode: sample, count: 2}");
		expect(config.projectName).toBe("Server task roles");
	});

	it("saves and resets a color for the configured type constructor", async () => {
		const route = "/api/config";
		const file = Bun.file(filesystem.configFilePath);
		await Bun.write(file, `${await file.text()}\ntypes: [constructor]\n`);
		const response = await request(route, "PUT", { taskTypeColors: { constructor: "#16354a" } });
		expect(response.status, await response.clone().text()).toBe(200);
		expect((await (await request(route)).json()).taskTypeColors).toEqual({ constructor: "#16354a" });
		expect((await request(route, "PUT", { taskTypeColors: {} })).status).toBe(200);
		const saved = await (await request(route)).json();
		expect(saved.taskTypeColors).toEqual({});
		expect(saved.types).toEqual(["constructor"]);
		expect(await file.text()).not.toContain("task_type_colors:");
	});

	it("does not expose participant roles or accept role writes in a workspace or selected project", async () => {
		const file = Bun.file(filesystem.configFilePath);
		await Bun.write(join(filesystem.backlogDir, "participants.json"), '["@sample-first"]');
		const set = await request("/api/config", "PUT", { participantRole: { login: "@sample-first", role: "QA" } });
		expect(set.status).toBe(200);
		expect((await request("/users")).status).toBe(200);
		const previous = await file.text();
		const workspace = await createTestDirOutsideRepository("participant-roles-workspace");
		await server.stop();
		try {
			const workspaceFiles = new FileSystem(workspace);
			await workspaceFiles.ensureBacklogStructure();
			const workspaceConfig = `${previous.trimEnd()}\nprojects: [sample]\n`;
			await Bun.write(workspaceFiles.configFilePath, workspaceConfig);
			const child = new FileSystem(join(workspace, "sample"));
			await child.ensureBacklogStructure();
			await Bun.write(child.configFilePath, previous);
			const { readWorkspaceProjects } = await import("../file-system/workspace.ts");
			server = new BacklogServer({
				root: workspace,
				file: join(workspace, "workspace.yml"),
				projects: await readWorkspaceProjects(workspace),
			});
			await server.start(0, false);
			for (const base of ["", "/projects/sample"]) {
				const missing = base ? 404 : 400;
				expect((await request(`${base}/users`)).status).toBe(missing);
				expect((await request(`${base}/api/participant-roles`)).status).toBe(missing);
				const rejected = await request(`${base}/api/config`, "PUT", {
					participantRole: { login: "@sample-first", role: "PO" },
				});
				expect(rejected.status).toBe(missing);
			}
			for (const base of ["/projects/@root", "/projects/sample"]) {
				const blocked = await request(`${base}/api/config`, "PUT", { webShowUsers: false });
				expect(blocked.status).toBe(403);
				expect(await blocked.json()).toHaveProperty("error");
				const overview = await request(`${base}/api/overview?records=true`);
				expect(overview.status).toBe(200);
				const data = await overview.json();
				expect(data.config.projectName).toBe("Server task roles");
				expect(data.config).not.toHaveProperty("participantRoles");
			}
			expect(await (await request("/projects/sample/api/config")).json()).not.toHaveProperty("participantRoles");
			expect(await file.text()).toBe(previous);
			expect(await Bun.file(child.configFilePath).text()).toBe(previous);
			expect(await Bun.file(workspaceFiles.configFilePath).text()).toBe(workspaceConfig);
			const port = await request("/projects/sample/api/config", "PUT", { defaultPort: 7342 });
			expect(port.status).toBe(200);
			expect(await port.json()).not.toHaveProperty("participantRoles");
			expect((await filesystem.loadConfig({ useCache: false }))?.participantRoles).toEqual({ "@sample-first": "QA" });
		} finally {
			await server.stop();
			await safeCleanup(workspace);
		}
	});

	it("ignores removed options in API and CLI while preserving unknown YAML on edit", async () => {
		const file = join(filesystem.tasksDir, "task-7 - Sample legacy.md");
		const body = "\n\n    work_options: body\r\n";
		const original = `---\nid: TASK-7\ntitle: Sample legacy\nstatus: To Do\nlabels: [llm-qa]\ntask_analyst: sample\nwork_options: [llm-dev]\nother: {work_options: keep}\n---${body}`;
		await Bun.write(file, original);
		const route = "/api/tasks/TASK-7";
		const detail = await (await request(route)).json();
		expect(detail).toMatchObject({ labels: ["llm-qa"], taskAnalyst: "sample" });
		expect(detail).not.toHaveProperty("workOptions");
		const list = (await (await request("/api/tasks")).json()) as Task[];
		expect(list).toHaveLength(1);
		expect(list[0]).not.toHaveProperty("workOptions");
		const cli = (...args: string[]) => $`bun ${CLI_PATH} ${args}`.cwd(root).quiet().nothrow();
		const json = await cli("task", "view", "TASK-7", "--json");
		expect(JSON.parse(json.stdout.toString()).task).not.toHaveProperty("workOptions");
		const plain = await cli("task", "view", "TASK-7", "--plain");
		expect(plain.exitCode).toBe(0);
		expect(plain.stdout.toString()).not.toContain("llm-dev");
		for (const flag of ["--work-options=llm-dev", "--clear-work-options"]) {
			const refused = await cli("task", "edit", "TASK-7", flag);
			expect(refused.exitCode).not.toBe(0);
			expect(refused.stderr.toString()).toContain("unknown option");
		}
		expect((await request(route, "PUT", { workOptions: [] })).status).toBe(200);
		expect(
			(await request(route, "PUT", { expectedRevision: "stale", priority: "high", workOptions: null })).status,
		).toBe(409);
		expect(await Bun.file(file).text()).toBe(original);
		const edit = await request(route, "PUT", { priority: "high", workOptions: "ignored" });
		expect(edit.status).toBe(200);
		expect(await edit.json()).not.toHaveProperty("workOptions");
		const saved = await savedMarkdown("TASK-7");
		expect(saved.endsWith(`---${body}`)).toBe(true);
		const { frontmatter } = parseMarkdown(saved);
		expect(frontmatter).toMatchObject({
			work_options: ["llm-dev"],
			priority: "high",
			labels: ["llm-qa"],
			task_analyst: "sample",
			other: { work_options: "keep" },
		});
	});

	it("ignores legacy options on creation and both draft promotion routes", async () => {
		for (const method of ["PUT", "POST"]) {
			const title = `Sample ${method}`;
			const response = await request("/api/tasks", "POST", { title, status: "Draft", workOptions: false });
			expect(response.status).toBe(201);
			const draft = (await response.json()) as Task;
			expect(draft).not.toHaveProperty("workOptions");
			const path = (await filesystem.loadDraft(draft.id))?.filePath;
			if (!path) throw new Error("Missing draft");
			const text = await Bun.file(path).text();
			expect(text).not.toContain("work_options:");
			const route = method === "PUT" ? `/api/tasks/${draft.id}` : `/api/drafts/${draft.id}/promote`;
			const promoted = await request(route, method, { status: "To Do", workOptions: [42] });
			expect(promoted.status).toBe(200);
			expect(await promoted.json()).not.toHaveProperty("workOptions");
			const task = (await filesystem.listTasks()).find((item) => item.title === title);
			if (!task) throw new Error("Missing promoted task");
			const { frontmatter } = parseMarkdown(await savedMarkdown(task.id));
			expect(frontmatter).not.toHaveProperty("work_options");
		}
	});

	async function confirmAssignment(path: string, input: { assignee: string[]; [key: string]: unknown }) {
		const conflict = await request(path, "PUT", input);
		expect(conflict.status).toBe(409);
		const challenge = await conflict.json();
		expect(challenge.code).toBe("TASK_ASSIGNED");
		expect(typeof challenge.revision).toBe("string");
		const response = await request(path, "PUT", { ...input, takeOver: challenge.revision });
		expect(response.status, await response.clone().text()).toBe(200);
		return response;
	}

	it("records normalized assignments, a status transition and explicit summaries through API and CLI", async () => {
		const created = await request("/api/tasks", "POST", { title: "Sample history", assignee: ASSIGNEE, ...ROLES });
		expect(created.status).toBe(201);
		const { id } = (await created.json()) as Task;
		const path = `/api/tasks/${id}`;
		const response = await confirmAssignment(path, {
			status: "In Progress",
			taskAuthor: " @sample-next ",
			taskDeveloper: null,
			assignee: ["@sample-next"],
			functionalSummary: "Reviewed the sample. Confirmed the behavior.",
		});
		expect(response.status).toBe(200);
		const updated = (await response.json()) as Task;
		const events = updated.activityHistory ?? [];
		const at = events[0]?.at;
		if (!at) throw new Error("Missing assignment timestamp.");
		expect(at).toMatch(/^\d{4}-.*Z$/);
		expect(updated.statusHistory?.map(({ status }) => status)).toEqual(["To Do", "In Progress"]);
		expect(updated.activityHistory).toEqual([
			{ kind: "assignment", at, field: "assignee", from: ASSIGNEE, to: ["@sample-next"] },
			{ kind: "assignment", at, field: "taskAuthor", from: [ROLES.taskAuthor], to: ["@sample-next"] },
			{ kind: "assignment", at, field: "taskDeveloper", from: [ROLES.taskDeveloper], to: [] },
			{ kind: "summary", at, text: "Reviewed the sample. Confirmed the behavior." },
		]);
		const source = await savedMarkdown(id);
		expect((await request(path, "PUT", { taskAuthor: " @sample-next ", taskDeveloper: null })).status).toBe(200);
		expect(await savedMarkdown(id)).toBe(source);
		const repeated = await confirmAssignment(path, {
			taskAuthor: " @sample-next ",
			assignee: [" @sample-next "],
			taskDeveloper: null,
		});
		const confirmedTask = (await repeated.json()) as Task;
		const stamp = confirmedTask.fieldUpdatedAt?.assignee;
		if (!stamp || !updated.fieldUpdatedAt?.assignee) throw new Error("Missing assignment confirmation timestamp");
		expect(Date.parse(stamp)).toBeGreaterThan(Date.parse(updated.fieldUpdatedAt.assignee));
		const confirmed = await savedMarkdown(id);
		expect(confirmed).toBe(
			source
				.replace(`  assignee: '${updated.fieldUpdatedAt.assignee}'`, `  assignee: '${stamp}'`)
				.replace(`updated_date: '${updated.updatedDate}'`, `updated_date: '${confirmedTask.updatedDate}'`),
		);
		expect((await filesystem.loadTask(id))?.activityHistory).toEqual(events);
		expect(
			(
				await request(path, "PUT", {
					functionalSummary: "First sentence. Second sentence. Third sentence. Fourth sentence.",
				})
			).status,
		).toBe(400);
		expect((await request(path, "PUT", { functionalSummary: false })).status).toBe(400);
		expect(await savedMarkdown(id)).toBe(confirmed);
		const edit =
			await $`bun ${CLI_PATH} task edit ${id} --functional-summary ${"Recorded a separate result."} --notes ${"These notes are not activity."}`
				.cwd(root)
				.quiet()
				.nothrow();
		expect(edit.exitCode, edit.stderr.toString()).toBe(0);
		const detail = await request(path);
		const saved = (await detail.json()) as Task;
		expect(saved.activityHistory?.slice(0, -1)).toEqual(events);
		expect(saved.activityHistory?.at(-1)).toMatchObject({ kind: "summary", text: "Recorded a separate result." });
		expect(saved.implementationNotes).toBe("These notes are not activity.");
		expect(saved.finalSummary).toBeFalsy();
		const view = await $`bun ${CLI_PATH} task view ${id} --json`.cwd(root).quiet();
		expect(JSON.parse(view.stdout.toString()).task).toMatchObject({
			statusHistory: saved.statusHistory,
			activityHistory: saved.activityHistory,
		});
	});

	it("rejects functional summaries on drafts without changing draft or promotion semantics", async () => {
		const created = await request("/api/tasks", "POST", { title: "Sample draft", status: "Draft" });
		expect(created.status).toBe(201);
		const { id } = (await created.json()) as Task;
		const path = `/api/tasks/${id}`;
		const before = await filesystem.loadDraft(id);
		const bytes = await Bun.file(before?.filePath ?? "").text();
		for (const status of [undefined, "In Progress"]) {
			expect((await request(path, "PUT", { status, functionalSummary: "Do not record on a draft." })).status).toBe(400);
		}
		expect(await Bun.file(before?.filePath ?? "").text()).toBe(bytes);
		const edited = await request(path, "PUT", { taskDeveloper: "@sample-next" });
		expect(edited.status).toBe(200);
		expect(await edited.json()).not.toHaveProperty("activityHistory");
		const promoted = await request(path, "PUT", { status: "In Progress" });
		expect(promoted.status).toBe(200);
		const saved = (await promoted.json()) as Task;
		expect(saved.statusHistory).toEqual([{ status: "In Progress", enteredAt: expect.any(String) }]);
		expect(saved.activityHistory).toBeUndefined();
	});

	it("keeps the original Markdown bytes on functional-summary-only and metadata edits", async () => {
		const body = "\r\n    indented code\r\n    second line  \r\n\r\nAn unrelated section.\n\n";
		const path = join(filesystem.tasksDir, "task-7 - Sample.md");
		await Bun.write(
			path,
			`---\r\nid: TASK-7\r\ntitle: Sample\r\nstatus: To Do\r\nassignee: ['@sample-a', '@sample-b']\r\n---${body}`,
		);
		const cli = await $`bun ${CLI_PATH} task edit TASK-7 --functional-summary ${"Recorded one result."}`
			.cwd(root)
			.quiet()
			.nothrow();
		expect(cli.exitCode, cli.stderr.toString()).toBe(0);
		const original = Buffer.from(body);
		const checkBody = async () => {
			const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
			const delimiter = bytes.indexOf("\n---\r\n", 1);
			expect(delimiter).toBeGreaterThan(0);
			expect(bytes.subarray(delimiter + 4)).toEqual(original);
		};
		await checkBody();
		const response = await confirmAssignment("/api/tasks/TASK-7", { assignee: [" @sample-b ", "@sample-a"] });
		expect(response.status).toBe(200);
		expect(((await response.json()) as Task).activityHistory).toEqual([
			expect.objectContaining({ kind: "summary", text: "Recorded one result." }),
			expect.objectContaining({
				kind: "assignment",
				field: "assignee",
				from: ["@sample-a", "@sample-b"],
				to: ["@sample-b", "@sample-a"],
			}),
		]);
		await checkBody();
		const before = await Bun.file(path).text();
		expect((await request("/api/tasks/TASK-7", "PUT", { functionalSummary: "." })).status).toBe(400);
		expect(await Bun.file(path).text()).toBe(before);
	});

	it("preserves draft body bytes on API and CLI metadata edits but accepts an explicit body change", async () => {
		const body =
			"\r\n    indented draft code\r\n    second line  \r\n\r\n## Description\n\nOriginal draft description.\n\n";
		const draft = await request("/api/tasks", "POST", { title: "Sample draft", status: "Draft" });
		expect(draft.status).toBe(201);
		const { id } = (await draft.json()) as Task;
		const saved = await filesystem.loadDraft(id);
		if (!saved?.filePath) throw new Error("Missing draft fixture.");
		const path = saved.filePath;
		await Bun.write(path, `---\r\nid: ${id}\r\ntitle: Sample draft\r\nstatus: Draft\r\n---${body}`);
		const checkPreservedBody = async () => {
			const bytes = Buffer.from(await Bun.file(path).arrayBuffer());
			const delimiter = bytes.indexOf("\n---\r\n", 1);
			expect(delimiter).toBeGreaterThan(0);
			expect(bytes.subarray(delimiter + 4)).toEqual(Buffer.from(body));
			expect(parseMarkdown(bytes.toString("utf8")).frontmatter).not.toHaveProperty("activity_history");
		};
		const route = `/api/tasks/${id}`;
		const update = await request(route, "PUT", { taskDeveloper: "@sample-dev" });
		expect(update.status).toBe(200);
		expect(await update.json()).toMatchObject({ taskDeveloper: "@sample-dev" });
		await checkPreservedBody();
		const cli = await $`bun ${CLI_PATH} draft edit ${id} --assignee ${"@sample-owner"}`.cwd(root).quiet().nothrow();
		expect(cli.exitCode, cli.stderr.toString()).toBe(0);
		await checkPreservedBody();
		expect((await filesystem.loadDraft(id))?.assignee).toEqual(["@sample-owner"]);
		expect((await request(route, "PUT", { description: "Updated draft description." })).status).toBe(200);
		const edited = await filesystem.loadDraft(id);
		expect(edited?.description).toBe("Updated draft description.");
		expect(edited?.activityHistory).toBeUndefined();
	});

	it("returns the persisted part of a move when the second write fails", async () => {
		const ids: string[] = [];
		for (const title of ["First", "Second", "Not attempted"]) {
			ids.push(((await (await request("/api/tasks", "POST", { title })).json()) as Task).id);
		}
		const core = server.standaloneProject?.core;
		if (!core || !ids[0] || !ids[1] || !ids[2]) throw new Error("Missing fixture tasks.");
		const [first, second, third] = [ids[0], ids[1], ids[2]];
		const beforeSecond = await savedMarkdown(second);
		const beforeThird = await savedMarkdown(third);
		const realSave = core.filesystem.saveTask.bind(core.filesystem);
		const save = spyOn(core.filesystem, "saveTask").mockImplementation(async (...args) => {
			if (args[0].id === second) throw new Error("Synthetic second write refusal");
			return await realSave(...args);
		});
		try {
			const response = await request("/api/tasks/move", "POST", { taskIds: ids, targetStatus: "In Progress" });
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				success: false,
				tasks: [{ id: first, status: "In Progress" }],
				changedTasks: [{ id: first, status: "In Progress" }],
				failures: [
					{ taskId: second, reason: expect.stringContaining("write refusal") },
					{ taskId: third, reason: expect.stringContaining("Not attempted") },
				],
			});
			expect(save).toHaveBeenCalledTimes(2);
		} finally {
			save.mockRestore();
		}
		expect((await filesystem.loadTask(first))?.statusHistory?.map(({ status }) => status)).toEqual([
			"To Do",
			"In Progress",
		]);
		expect(await savedMarkdown(second)).toBe(beforeSecond);
		expect(await savedMarkdown(third)).toBe(beforeThird);
	});

	it.each([true, false])(
		"keeps the move result when releasing the current lock fails (write refusal: %s)",
		async (rejectWrite) => {
			const ids: string[] = [];
			for (const title of ["First", "Second"]) {
				const response = await request("/api/tasks", "POST", { title });
				expect(response.status).toBe(201);
				ids.push(((await response.json()) as Task).id);
			}
			const [first, second] = ids;
			const core = server.standaloneProject?.core;
			if (!first || !second || !core) throw new Error("Missing fixture tasks.");
			const beforeSecond = await savedMarkdown(second);
			const marker = join(filesystem.backlogDir, ".locks", `task-${second.toLowerCase()}`, "synthetic-release-refusal");
			const realSave = core.filesystem.saveTask.bind(core.filesystem);
			const save = spyOn(core.filesystem, "saveTask").mockImplementation(async (...args) => {
				if (args[0].id === second) {
					// The lock is already owned by this batch. Make its real rmdir fail on a nonempty directory.
					await Bun.write(marker, "Keep this file");
					if (rejectWrite) throw new Error("Synthetic second write refusal");
				}
				return await realSave(...args);
			});
			try {
				const response = await request("/api/tasks/move", "POST", { taskIds: ids, targetStatus: "In Progress" });
				expect(response.status).toBe(200);
				const result = await response.json();
				const expected = [first, ...(rejectWrite ? [] : [second])].map((id) => ({ id, status: "In Progress" }));
				expect(result).toMatchObject({
					success: false,
					tasks: expected,
					changedTasks: expected,
					failures: rejectWrite ? [{ taskId: second, reason: expect.stringContaining("write refusal") }] : [],
					lockWarning: expect.stringContaining("release"),
				});
				expect(result).not.toHaveProperty("commitWarning");
				expect(save).toHaveBeenCalledTimes(2);
			} finally {
				save.mockRestore();
			}
			expect(await Bun.file(marker).text()).toBe("Keep this file");
			expect((await filesystem.loadTask(first))?.statusHistory?.map(({ status }) => status)).toEqual([
				"To Do",
				"In Progress",
			]);
			if (rejectWrite) expect(await savedMarkdown(second)).toBe(beforeSecond);
			else
				expect((await filesystem.loadTask(second))?.statusHistory?.map(({ status }) => status)).toEqual([
					"To Do",
					"In Progress",
				]);
		},
	);

	it("refuses a move before writing when a task lock is already held", async () => {
		const create = async (title: string) => {
			const response = await request("/api/tasks", "POST", { title });
			expect(response.status).toBe(201);
			return (await response.json()) as Task;
		};
		const first = await create("First");
		const second = await create("Second");
		const files = await Promise.all([savedMarkdown(first.id), savedMarkdown(second.id)]);
		const locked = await filesystem.loadTask(second.id);
		if (!locked) throw new Error("Missing fixture task.");
		await filesystem.withTaskLock(locked, async () => {
			const response = await request("/api/tasks/move", "POST", {
				taskIds: [first.id, second.id],
				targetStatus: "In Progress",
			});
			expect(response.status).toBe(409);
			const body = await response.json();
			expect(body).toHaveProperty("error");
			expect(body).not.toHaveProperty("lockWarning");
			expect(body).not.toHaveProperty("changedTasks");
		});
		expect(await Promise.all([savedMarkdown(first.id), savedMarkdown(second.id)])).toEqual(files);
	});

	it.each(["move", "reorder"])("refuses %s before writing when a stale task lock is not empty", async (operation) => {
		const create = async (title: string) => {
			const response = await request("/api/tasks", "POST", { title });
			expect(response.status).toBe(201);
			return (await response.json()) as Task;
		};
		const first = await create("First");
		const second = await create("Second");
		const ids = [first.id, second.id];
		const before = await Promise.all(ids.map(savedMarkdown));
		const beforeTasks = await Promise.all(ids.map((id) => filesystem.loadTask(id)));
		for (const task of beforeTasks) {
			expect(task?.statusHistory).toEqual([{ status: "To Do", enteredAt: expect.any(String), initial: true }]);
			expect(task?.ordinal).toEqual(expect.any(Number));
		}
		const locksDir = join(filesystem.backlogDir, ".locks");
		const lockName = `task-${second.id.toLowerCase()}`;
		const lockDir = join(locksDir, lockName);
		const marker = join(lockDir, "retained-lock-data");
		await mkdir(lockDir, { recursive: true });
		await Bun.write(marker, "Keep this synthetic lock data.");
		const stale = new Date(Date.now() - 60_000);
		await utimes(lockDir, stale, stale);
		const originalLock = await stat(lockDir);
		const core = server.standaloneProject?.core;
		if (!core) throw new Error("Missing fixture board.");
		const save = spyOn(core.filesystem, "saveTask");
		try {
			const response = await request(`/api/tasks/${operation}`, "POST", {
				targetStatus: "In Progress",
				...(operation === "move" ? { taskIds: ids } : { taskId: second.id, orderedTaskIds: ids }),
			});
			const body = await response.json();
			expect(response.status, JSON.stringify(body)).toBe(409);
			expect(body).toEqual({ error: expect.stringContaining("stale task lock") });
			expect(save).not.toHaveBeenCalled();
		} finally {
			save.mockRestore();
		}
		expect(await Promise.all(ids.map(savedMarkdown))).toEqual(before);
		const afterTasks = await Promise.all(ids.map((id) => filesystem.loadTask(id)));
		expect(afterTasks.map((task) => [task?.status, task?.statusHistory, task?.ordinal])).toEqual(
			beforeTasks.map((task) => [task?.status, task?.statusHistory, task?.ordinal]),
		);
		expect(await readdir(locksDir)).toEqual([lockName]);
		expect(await readdir(lockDir)).toEqual(["retained-lock-data"]);
		expect(await Bun.file(marker).text()).toBe("Keep this synthetic lock data.");
		const retainedLock = await stat(lockDir);
		expect([retainedLock.dev, retainedLock.ino, retainedLock.mtimeMs]).toEqual([
			originalLock.dev,
			originalLock.ino,
			originalLock.mtimeMs,
		]);
	});

	it("returns the requested move when writing a neighbor's missing ordinal fails", async () => {
		const source = await request("/api/tasks", "POST", { title: "Sample source" });
		expect(source.status).toBe(201);
		const { id } = (await source.json()) as Task;
		const neighbor = "TASK-7";
		const original = `---\nid: ${neighbor}\ntitle: Sample neighbor\nstatus: In Progress\n---\n`;
		await Bun.write(join(filesystem.tasksDir, "task-7 - Sample neighbor.md"), original);
		const core = server.standaloneProject?.core;
		if (!core) throw new Error("Missing fixture board.");
		const realSave = core.filesystem.saveTask.bind(core.filesystem);
		const save = spyOn(core.filesystem, "saveTask").mockImplementation(async (...args) => {
			if (args[0].id === neighbor) throw new Error("Synthetic order write refusal");
			return await realSave(...args);
		});
		try {
			const response = await request("/api/tasks/move", "POST", { taskIds: [id], targetStatus: "In Progress" });
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				success: false,
				tasks: [{ id, status: "In Progress" }],
				changedTasks: [{ id, status: "In Progress" }],
				failures: [{ taskId: neighbor, reason: expect.stringContaining("order write refusal") }],
			});
			expect(save).toHaveBeenCalledTimes(2);
		} finally {
			save.mockRestore();
		}
		expect(await savedMarkdown(neighbor)).toBe(original);
		expect((await filesystem.loadTask(id))?.statusHistory?.map(({ status }) => status)).toEqual([
			"To Do",
			"In Progress",
		]);
	});

	it("keeps a board drop into Draft in tasks with the same ID and history when draft actions are hidden", async () => {
		const configPath = filesystem.configFilePath;
		const source = await Bun.file(configPath).text();
		await Bun.write(
			configPath,
			`${source.replace(/^statuses: .*$/m, 'statuses: ["Draft", "To Do", "In Progress", "Done"]')}web_hide_draft_actions: true\n`,
		);
		const created = await request("/api/tasks", "POST", { title: "Sample card", status: "To Do" });
		expect(created.status).toBe(201);
		const { id, statusHistory } = (await created.json()) as Task;
		const original = await filesystem.loadTask(id);
		if (!original?.filePath || !statusHistory) throw new Error("Missing fixture task path or history");
		expect(dirname(original.filePath)).toBe(filesystem.tasksDir);
		expect(statusHistory).toMatchObject([{ status: "To Do", initial: true }]);
		const draftsDir = await filesystem.getDraftsDir();
		const draftsBefore = await readdir(draftsDir);

		const moved = await request("/api/tasks/reorder", "POST", {
			taskId: id,
			targetStatus: "Draft",
			orderedTaskIds: [id],
		});
		expect(moved.status).toBe(200);
		expect(await moved.json()).toMatchObject({ success: true, task: { id, status: "Draft" } });
		expect(await filesystem.loadTask(id)).toMatchObject({
			id,
			status: "Draft",
			filePath: original.filePath,
			statusHistory: [...statusHistory, { status: "Draft", enteredAt: expect.any(String) }],
		});
		expect(await readdir(draftsDir)).toEqual(draftsBefore);
	});

	it.each(["EROFS", "EIO"])("keeps CRM config unchanged when saving fails with %s", async (code) => {
		const project = server.standaloneProject;
		if (!project) throw new Error("Missing fixture board");
		const file = Bun.file(filesystem.configFilePath);
		const before = await file.text();
		const save = spyOn(project.core.filesystem, "saveConfig").mockRejectedValueOnce(
			Object.assign(new Error("Fixture failure"), { code }),
		);
		try {
			const response = await request("/api/config", "PUT", { webShowTracker: false });
			expect(response.status).toBe(code === "EROFS" ? 403 : 500);
			expect(await response.json()).toHaveProperty("error");
			expect(await file.text()).toBe(before);
			expect(await (await request("/api/config")).json()).toMatchObject({ webShowTracker: true });
		} finally {
			save.mockRestore();
		}
	});

	it("round trips CRM visibility through CLI, YAML and concurrent partial API updates", async () => {
		const route = "/api/config";
		const path = filesystem.configFilePath;
		const keys = {
			web_show_tracker: "webShowTracker",
			web_show_users: "webShowUsers",
			web_show_releases: "webShowReleases",
			web_show_stage_durations: "webShowStageDurations",
		};
		await Bun.write(
			path,
			`${await Bun.file(path).text()}data_schema_version: 2\nweb_show_users: 'false'\ncustom_data: preserved\n`,
		);
		const defaults = Object.fromEntries(Object.values(keys).map((field) => [field, true]));
		expect(await (await request(route)).json()).toMatchObject(defaults);
		for (const [key, field] of Object.entries(keys)) {
			const before = await Bun.file(path).text();
			for (const value of [null, "false", 1, [], {}]) {
				const invalid = await request(route, "PUT", { [field]: value, defaultPort: 7342 });
				expect(invalid.status).toBe(400);
				expect(await invalid.json()).toHaveProperty("error");
			}
			const bad = await $`bun ${CLI_PATH} config set ${key} invalid`.cwd(root).quiet().nothrow();
			expect(bad.exitCode).not.toBe(0);
			expect(await Bun.file(path).text()).toBe(before);
			await $`bun ${CLI_PATH} config set ${field} false`.cwd(root).quiet();
			expect((await $`bun ${CLI_PATH} config get ${key}`.cwd(root).quiet()).text().trim()).toBe("false");
			expect(await (await request(route)).json()).toMatchObject({ [field]: false });
		}
		const responses = await Promise.all(Object.values(keys).map((field) => request(route, "PUT", { [field]: true })));
		for (const response of responses) expect(response.status).toBe(200);
		expect(await (await request(route)).json()).toMatchObject(defaults);
		const last = await request(route, "PUT", { webShowTracker: false });
		expect(await last.json()).toMatchObject({ ...defaults, webShowTracker: false });
		expect(Bun.YAML.parse(await Bun.file(path).text())).toMatchObject({
			custom_data: "preserved",
			web_show_tracker: false,
		});
	}, 30000);

	it.each([true, false])("reads YAML-only draft visibility %s after editor and port saves", async (hidden) => {
		const route = "/api/config";
		const path = filesystem.configFilePath;
		await Bun.write(path, `${await Bun.file(path).text()}web_hide_draft_actions: ${hidden}\n`);
		const before = await request(route);
		expect(before.status).toBe(200);
		expect(await before.json()).toMatchObject({ webHideDraftActions: hidden });

		const editor = "git --version";
		const result = await $`bun ${CLI_PATH} config set defaultEditor ${editor}`.cwd(root).quiet().nothrow();
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		const afterEditor = await request(route);
		expect(afterEditor.status).toBe(200);
		expect(await afterEditor.json()).toMatchObject({ defaultEditor: editor, webHideDraftActions: hidden });

		const saved = await request(route, "PUT", { defaultPort: 7342 });
		expect(saved.status).toBe(200);
		expect(await saved.json()).toMatchObject({ defaultPort: 7342, webHideDraftActions: hidden });
		const ignored = await request(route, "PUT", { webHideDraftActions: !hidden, web_hide_draft_actions: !hidden });
		expect(ignored.status).toBe(200);
		const stored = Bun.YAML.parse(await Bun.file(path).text()) as Record<string, unknown>;
		expect(stored).toMatchObject({ default_port: 7342, default_editor: editor, web_hide_draft_actions: hidden });
	});

	it("omits missing and non-boolean YAML draft visibility without losing other settings", async () => {
		const route = "/api/config";
		const path = filesystem.configFilePath;
		const source = await Bun.file(path).text();
		for (const value of [undefined, '"true"', '"false"', "null", "1", "[true]", "{enabled: true}"]) {
			await Bun.write(
				path,
				`${source}default_port: 7342\n${value === undefined ? "" : `web_hide_draft_actions: ${value}\n`}`,
			);
			const response = await request(route);
			expect(response.status).toBe(200);
			const config = await response.json();
			expect(config).toMatchObject({ defaultPort: 7342, statuses: ["To Do", "In Progress", "Done"] });
			expect(config).not.toHaveProperty("webHideDraftActions");
		}
	});

	it("returns the last valid settings if an external edit is invalid, and reads the next valid edit", async () => {
		const route = "/api/config";
		const source = await Bun.file(filesystem.configFilePath).text();
		const before = await request(route);
		expect(before.status).toBe(200);
		const config = await before.json();
		for (const invalid of [
			'project_name: "Unusable"\nstatuses: [\n',
			source.replace(/^project_name: .+$/m, 'project_name: ""'),
			`${source.trimEnd()}\ncheck_active_branches: fals\n`,
			`${source.trimEnd()}\nactive_branch_days: nope\n`,
		]) {
			await Bun.write(filesystem.configFilePath, invalid);
			const whileInvalid = await request(route);
			expect(whileInvalid.status).toBe(200);
			expect(await whileInvalid.json()).toEqual(config);
			const rejected = await request(route, "PUT", { defaultPort: 7342 });
			expect(rejected.status).toBe(500);
			expect(await Bun.file(filesystem.configFilePath).text()).toBe(invalid);
			const afterRefusedWrite = await request(route);
			expect(afterRefusedWrite.status).toBe(200);
			expect(await afterRefusedWrite.json()).toEqual(config);
		}
		const replacement = source
			.replace(/^project_name: .+$/m, 'project_name: "Sample new configuration"')
			.replace(/^statuses: .+$/m, "statuses: # A valid block sequence\n  - Queued\n  - Complete");
		await Bun.write(filesystem.configFilePath, replacement);
		const after = await request(route);
		expect(after.status).toBe(200);
		expect(await after.json()).toMatchObject({
			projectName: "Sample new configuration",
			statuses: ["Queued", "Complete"],
		});
		const patch = await request(route, "PUT", { defaultPort: 7342 });
		expect(patch.status).toBe(200);
		expect(await (await request(route)).json()).toMatchObject({
			projectName: "Sample new configuration",
			statuses: ["Queued", "Complete"],
			defaultPort: 7342,
		});
	});

	it("refuses a settings write if the configuration path changed and does not reuse the old snapshot", async () => {
		const route = "/api/config";
		const project = server.standaloneProject;
		if (!project) throw new Error("Missing fixture board");
		const folderConfig = filesystem.configFilePath;
		const rootConfig = join(root, "backlog.config.yml");
		const original = await Bun.file(folderConfig).text();
		expect(await (await request(route)).json()).toMatchObject({ projectName: "Server task roles" });
		const relocated = 'project_name: "Sample relocated configuration"\nstatuses: [\n';
		await Bun.write(rootConfig, relocated);
		expect((await request(route, "PUT", { defaultPort: 7342 })).status).toBe(500);
		expect(await Bun.file(folderConfig).text()).toBe(original);
		expect(await Bun.file(rootConfig).text()).toBe(relocated);
		project.core.filesystem.setConfigLocation("root");
		const afterSwitch = await request(route);
		expect(afterSwitch.status).toBe(500);
		expect(await afterSwitch.json()).not.toHaveProperty("projectName");
	});

	it.each([false, true])(
		"refuses a settings write if the root YAML selects a different directory before serialization (restored after read: %s)",
		async (restoreAfterRead) => {
			const route = "/api/config";
			const folderConfig = filesystem.configFilePath;
			const original = await Bun.file(folderConfig).text();
			const rootConfig = join(root, "backlog.config.yml");
			const initial = `${original.trimEnd()}\nbacklog_directory: backlog\n`;
			await server.stop();
			await Bun.write(rootConfig, initial);
			const otherDir = join(root, "other-backlog");
			await mkdir(otherDir);
			const otherConfig = join(otherDir, "config.yml");
			const otherSource = "# Synthetic settings in the new directory\nproject_name: Other project\n";
			await Bun.write(otherConfig, otherSource);
			server = new BacklogServer(root);
			await server.start(0, false);
			const projectFilesystem = server.standaloneProject?.core.filesystem;
			if (!projectFilesystem) throw new Error("Missing fixture board");
			expect(projectFilesystem.configFilePath).toBe(rootConfig);
			expect((await request(route)).status).toBe(200);

			const replacement = initial.replace("backlog_directory: backlog", "backlog_directory: other-backlog");
			const realSave = projectFilesystem.saveConfig.bind(projectFilesystem);
			let readReplacement = false;
			const save = spyOn(projectFilesystem, "saveConfig").mockImplementationOnce(async (...args) => {
				// The route has already accepted the old binding, but saveConfig has not read its source YAML.
				expect(projectFilesystem.resolveBacklogDirectoryInfo().backlogPath).toBe(filesystem.backlogDir);
				await Bun.write(rootConfig, replacement);
				if (!restoreAfterRead) return await realSave(...args);
				const realRead = fsPromises.readFile;
				const read = spyOn(fsPromises, "readFile").mockImplementation((async (
					...params: Parameters<typeof realRead>
				) => {
					const content = await realRead(...params);
					if (params[0] === rootConfig && content === replacement) {
						readReplacement = true;
						await Bun.write(rootConfig, initial);
					}
					return content;
				}) as typeof realRead);
				try {
					return await realSave(...args);
				} finally {
					read.mockRestore();
				}
			});
			try {
				const response = await request(route, "PUT", { defaultPort: 7342 });
				expect(save).toHaveBeenCalledTimes(1);
				expect(response.status, await response.clone().text()).toBe(500);
			} finally {
				save.mockRestore();
			}
			if (restoreAfterRead) expect(readReplacement).toBe(true);
			expect(await Bun.file(rootConfig).text()).toBe(restoreAfterRead ? initial : replacement);
			expect(await Bun.file(folderConfig).text()).toBe(original);
			expect(await readdir(otherDir)).toEqual(["config.yml"]);
			expect(await Bun.file(otherConfig).text()).toBe(otherSource);
		},
	);

	it.each(["TASK", "DRAFT"])(
		"retains a numbered Draft with prefix %s as a published task when recording an assignment",
		async (prefix) => {
			const config = await filesystem.loadConfig();
			if (!config) throw new Error("Missing fixture settings");
			await server.stop();
			await filesystem.saveConfig({
				...config,
				statuses: [...config.statuses, "Draft"],
				prefixes: { task: prefix.toLowerCase() },
				boardProjects: [{ key: "sample", name: "Sample project", code: "SMP" }],
			});
			const id = `${prefix}-419`;
			const path = join(filesystem.tasksDir, `${id.toLowerCase()} - Sample.md`);
			await Bun.write(
				path,
				`---\nid: ${id}\ntitle: Sample\nstatus: Draft\nproject_key: sample\n---\n\nSynthetic body.\n`,
			);
			server = new BacklogServer(root);
			await server.start(0, false);
			const response = await request(`/api/tasks/${id}`, "PUT", { taskAnalyst: "@sample-analyst" });
			expect(response.status, await response.clone().text()).toBe(200);
			expect(await response.json()).toMatchObject({
				id,
				status: "Draft",
				projectKey: "sample",
				activityHistory: [{ kind: "assignment", field: "taskAnalyst", from: [], to: ["@sample-analyst"] }],
			});
			expect((await filesystem.loadTask(id))?.filePath).toBe(path);
			expect(await filesystem.listDrafts()).toEqual([]);
			expect((await (await request(`/api/task/${id}`)).json()).capabilities).toMatchObject({
				canPromote: false,
				canDemote: true,
			});
			if (prefix === "DRAFT") {
				const demoted = await request(`/api/tasks/${id}/demote`, "POST");
				expect(demoted.status, await demoted.clone().text()).toBe(200);
				expect(await filesystem.loadTask(id)).toBeNull();
				const [draft] = await filesystem.listDrafts();
				if (!draft) throw new Error("Missing demoted fixture");
				expect(draft.id).not.toBe(id);
				const detail = await request(`/api/task/${draft.id}`);
				expect(detail.status).toBe(200);
				expect((await detail.json()).capabilities).toMatchObject({ canPromote: true, canDemote: false });
			}
		},
	);

	it.each([false, true])(
		"refuses shared detail reads and actions for a task/draft ID collision (archived draft: %s)",
		async (archived) => {
			const config = await filesystem.loadConfig();
			if (!config) throw new Error("Missing fixture settings");
			await server.stop();
			await filesystem.saveConfig({ ...config, prefixes: { task: "draft" } });
			const id = "DRAFT-419";
			const taskPath = join(filesystem.tasksDir, "draft-419 - Sample task.md");
			const draftPath = join(
				filesystem.backlogDir,
				...(archived ? ["archive", "drafts"] : ["drafts"]),
				"draft-0419 - Sample draft.md",
			);
			const task = `---\nid: ${id}\ntitle: Sample task\nstatus: To Do\n---\n\nSynthetic task body.\n`;
			const draft = "---\nid: DRAFT-0419\ntitle: Sample draft\nstatus: Draft\n---\n\nSynthetic draft body.\n";
			await Bun.write(taskPath, task);
			await Bun.write(draftPath, draft);
			server = new BacklogServer(root);
			await server.start(0, false);

			for (const [path, method, data] of [
				[`/api/task/${id}`, "GET"],
				["/api/task/0419", "GET"],
				[`/api/tasks/${id}`, "GET"],
				[`/api/tasks/${id}`, "PUT", { title: "Not written" }],
				["/api/tasks/0419", "PUT", { title: "Not written" }],
				[`/api/tasks/${id}`, "PUT", { status: "In Progress" }],
				[`/api/tasks/${id}/archive`, "POST"],
				[`/api/tasks/${id}/restore`, "POST"],
				[`/api/tasks/${id}/delete`, "POST"],
				[`/api/tasks/${id}/demote`, "POST"],
				[`/api/tasks/${id}/promote-answer`, "POST", { index: 1 }],
			] as const) {
				const response = await request(path, method, data);
				expect(response.status, `${method} ${path}: ${await response.clone().text()}`).toBe(409);
				expect(await response.json()).toMatchObject({ error: expect.stringContaining("is ambiguous") });
				expect(await Bun.file(taskPath).text()).toBe(task);
				expect(await Bun.file(draftPath).text()).toBe(draft);
			}
			if (archived) {
				// The existing draft-only endpoint still has an unambiguous target.
				const deleted = await request(`/api/drafts/${id}/delete`, "POST");
				expect(deleted.status, await deleted.clone().text()).toBe(200);
				expect(await Bun.file(draftPath).exists()).toBe(false);
				expect(await Bun.file(taskPath).text()).toBe(task);
				const detail = await request(`/api/task/${id}`);
				expect(detail.status).toBe(200);
				expect(await detail.json()).toMatchObject({
					title: "Sample task",
					capabilities: { canDemote: true, canPromote: false },
				});
			}
		},
	);

	it("refuses a shared edit when a read-only task from another branch shares a draft ID", async () => {
		const id = "DRAFT-419";
		const path = join(filesystem.backlogDir, "drafts", "draft-419 - Sample draft.md");
		const draft = `---\nid: ${id}\ntitle: Sample draft\nstatus: Draft\n---\n\nSynthetic draft body.\n`;
		await Bun.write(path, draft);
		const core = server.standaloneProject?.core;
		if (!core) throw new Error("Missing fixture board");
		const store = await core.getContentStore();
		const resolveForRead = store.resolveTaskForRead.bind(store);
		const branchTask: Task = {
			id,
			title: "Sample task on another branch",
			status: "To Do",
			assignee: [],
			labels: [],
			dependencies: [],
			createdDate: "2026-01-01",
			source: "local-branch",
			branch: "sample-other-branch",
			filePath: "backlog/tasks/draft-419 - Sample task.md",
		};
		const visibility = spyOn(store, "resolveTaskForRead").mockImplementation((key) =>
			key === id ? { status: "found", task: branchTask } : resolveForRead(key),
		);
		try {
			for (const [method, body] of [
				["GET", undefined],
				["PUT", { title: "Not written" }],
			] as const) {
				const response = await request(`/api/tasks/${id}`, method, body);
				expect(response.status, await response.clone().text()).toBe(409);
				expect(await response.json()).toMatchObject({ error: expect.stringContaining("is ambiguous") });
				expect(await Bun.file(path).text()).toBe(draft);
			}
			const promoted = await request(`/api/drafts/${id}/promote`, "POST");
			expect(promoted.status, await promoted.clone().text()).toBe(200);
			expect(await Bun.file(path).exists()).toBe(false);
			const readOnlyEdit = await request(`/api/tasks/${id}`, "PUT", { title: "Still not written" });
			expect(readOnlyEdit.status).toBe(400);
			expect(await filesystem.listTasks()).toMatchObject([
				{ title: "Sample draft", rawContent: "Synthetic draft body." },
			]);
		} finally {
			visibility.mockRestore();
		}
	});

	it("distinguishes a refused lock from failure to release it after saving one summary", async () => {
		const created = await request("/api/tasks", "POST", { title: "Sample task" });
		expect(created.status).toBe(201);
		const { id } = (await created.json()) as Task;
		const core = server.standaloneProject?.core;
		const stored = await filesystem.loadTask(id);
		if (!core || !stored) throw new Error("Missing fixture task");
		const route = `/api/tasks/${id}`;
		const original = await savedMarkdown(id);
		const edit = { functionalSummary: "Recorded once.", expectedRevision: stored.revision };
		await filesystem.withTaskLock(stored, async () => {
			const blocked = await request(route, "PUT", edit);
			expect(blocked.status).toBe(409);
			expect(await blocked.json()).not.toHaveProperty("lockWarning");
		});
		expect(await savedMarkdown(id)).toBe(original);
		const marker = join(filesystem.backlogDir, ".locks", `task-${id.toLowerCase()}`, "synthetic-release-refusal");
		const realSave = core.filesystem.saveTask.bind(core.filesystem);
		const save = spyOn(core.filesystem, "saveTask").mockImplementation(async (...args) => {
			const saved = await realSave(...args);
			await Bun.write(marker, "Keep the lock data.");
			return saved;
		});
		try {
			const result = await request(route, "PUT", edit);
			expect(result.status).toBe(200);
			expect(await result.json()).toMatchObject({
				id,
				lockWarning: expect.stringContaining("was saved"),
				activityHistory: [{ kind: "summary", text: "Recorded once." }],
			});
			expect(save).toHaveBeenCalledTimes(1);
		} finally {
			save.mockRestore();
		}
		expect(await Bun.file(marker).text()).toBe("Keep the lock data.");
		expect((await filesystem.loadTask(id))?.activityHistory).toEqual([
			expect.objectContaining({ kind: "summary", text: "Recorded once." }),
		]);
	});

	it("prints the CLI lock warning separately from the successful edit", async () => {
		const created = await request("/api/tasks", "POST", { title: "Sample CLI task" });
		expect(created.status).toBe(201);
		const { id } = (await created.json()) as Task;
		const marker = join(filesystem.backlogDir, ".locks", `task-${id.toLowerCase()}`, "synthetic-release-refusal");
		const preload = join(root, "simulate-release-refusal.ts");
		const filesystemModule = new URL("../file-system/operations.ts", import.meta.url).href;
		await Bun.write(
			preload,
			`import { FileSystem } from ${JSON.stringify(filesystemModule)};
const save = FileSystem.prototype.saveTask;
FileSystem.prototype.saveTask = async function (...args) {
	const path = await save.apply(this, args);
	if (args[0].id === ${JSON.stringify(id)}) await Bun.write(${JSON.stringify(marker)}, "Keep the lock data.");
	return path;
};
`,
		);
		// Use the source entry point for the preload double even when other CLI tests use a bundled entry point.
		const sourceCli = join(import.meta.dir, "..", "cli.ts");
		const result =
			await $`bun --preload ${preload} ${sourceCli} task edit ${id} --functional-summary ${"Recorded by CLI."}`
				.cwd(root)
				.quiet()
				.nothrow();
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(result.stdout.toString()).toContain(`Updated task ${id}`);
		expect(result.stderr.toString()).toContain(`Task ${id} was saved, but its edit lock could not be released`);
		expect(result.stderr.toString()).not.toContain("No changes were applied.");
		expect(await Bun.file(marker).text()).toBe("Keep the lock data.");
		expect((await filesystem.loadTask(id))?.activityHistory).toEqual([
			expect.objectContaining({ kind: "summary", text: "Recorded by CLI." }),
		]);
	});

	it("reports auto-commit failure as a saved summary without writing it twice", async () => {
		const { id } = (await (await request("/api/tasks", "POST", { title: "Sample" })).json()) as Task;
		const core = server.standaloneProject?.core;
		if (!core) throw new Error("Missing fixture board.");
		const enableCommit = spyOn(core, "shouldAutoCommit").mockResolvedValue(true);
		const commit = spyOn(core.gitOps, "addAndCommitTaskFile").mockRejectedValue(new Error("Synthetic commit refusal"));
		try {
			const response = await request(`/api/tasks/${id}`, "PUT", { functionalSummary: "Recorded once." });
			expect(response.status).toBe(200);
			expect(await response.json()).toMatchObject({
				id,
				commitWarning: expect.stringContaining("was saved"),
				activityHistory: [{ kind: "summary", text: "Recorded once." }],
			});
			expect(commit).toHaveBeenCalledTimes(1);
		} finally {
			commit.mockRestore();
			enableCommit.mockRestore();
		}
		expect((await filesystem.loadTask(id))?.activityHistory).toEqual([
			expect.objectContaining({ kind: "summary", text: "Recorded once." }),
		]);
	});

	it("round-trips separate role values and updates or clears only the supplied roles", async () => {
		const response = await request("/api/tasks", "POST", {
			title: "Assigned roles",
			description: "Plain task description",
			assignee: ASSIGNEE,
			...ROLES,
			taskAnalyst: ` \t${ROLES.taskAnalyst}  `,
		});
		expect(response.status).toBe(201);
		const created = (await response.json()) as Task;
		expect(created).toMatchObject({ ...ROLES, assignee: ASSIGNEE });
		const path = `/api/tasks/${created.id}`;
		expect(await (await request(path)).json()).toMatchObject(ROLES);
		const initial = parseMarkdown(await savedMarkdown(created.id));
		expect(initial.frontmatter).toMatchObject({ ...YAML_ROLES, assignee: ASSIGNEE });
		for (const value of Object.values(ROLES)) expect(initial.content).not.toContain(value);

		const changes = { taskAnalyst: "Replacement Analyst", taskDeveloper: null, taskTester: null };
		const update = await request(path, "PUT", {
			...changes,
			taskAnalyst: "  Replacement Analyst  ",
			taskTester: " \t ",
		});
		expect(update.status).toBe(200);
		const expected = { ...ROLES, ...changes, assignee: ASSIGNEE };
		expect(await update.json()).toMatchObject(expected);
		expect(await (await request(path)).json()).toMatchObject(expected);
		expect(await (await request("/api/tasks")).json()).toMatchObject([{ id: created.id, ...expected }]);
		const changed = parseMarkdown(await savedMarkdown(created.id));
		expect(changed.frontmatter).toMatchObject({
			task_author: ROLES.taskAuthor,
			task_analyst: changes.taskAnalyst,
			assignee: ASSIGNEE,
			updated_date: expect.anything(),
		});
		expect(changed.frontmatter).not.toHaveProperty("task_tester");
		expect(changed.frontmatter).not.toHaveProperty("task_developer");
		expect(changed.content).toBe(initial.content);
	});

	it("reads and edits a legacy card without introducing roles or changing other metadata or body", async () => {
		await Bun.write(
			join(filesystem.tasksDir, "task-1 - Original.md"),
			`---\nid: TASK-1\ntitle: Original\nstatus: To Do\nassignee: ['@demo-owner']\ncreated_date: 2026-01-01\nlabels: [legacy]\ndependencies: []\n${EXTRA}---\n\n${BODY}\n`,
		);
		const path = "/api/tasks/TASK-1";
		expect(await (await request(path)).json()).toMatchObject({ ...EMPTY_ROLES, assignee: ASSIGNEE });
		expect(await (await request("/api/tasks")).json()).toMatchObject([{ ...EMPTY_ROLES, assignee: ASSIGNEE }]);
		const response = await request(path, "PUT", { title: "Legacy edited" });
		expect(response.status, await response.clone().text()).toBe(200);
		expect(await response.json()).toMatchObject({ ...EMPTY_ROLES, title: "Legacy edited", assignee: ASSIGNEE });
		const source = await savedMarkdown("TASK-1");
		expectNoRoleKeys(source);
		expect(source).toContain(EXTRA);
		expect(parseMarkdown(source)).toMatchObject({
			frontmatter: { title: "Legacy edited", assignee: ASSIGNEE, labels: ["legacy"] },
			content: BODY,
		});
	});

	it("preserves every role across a CLI title edit", async () => {
		const response = await request("/api/tasks", "POST", { title: "Before CLI", ...ROLES });
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as Task;
		await $`bun ${CLI_PATH} task edit ${id} --title "After CLI"`.cwd(root).quiet();
		expect(parseMarkdown(await savedMarkdown(id)).frontmatter).toMatchObject({ title: "After CLI", ...YAML_ROLES });
		expect(await (await request(`/api/tasks/${id}`)).json()).toMatchObject({ title: "After CLI", ...ROLES });
	});

	it("rejects invalid roles without creating a card or writing any part of an edit", async () => {
		const invalidCreate = await request("/api/tasks", "POST", {
			title: "Must not be created",
			taskAuthor: ROLES.taskAuthor,
			taskAnalyst: [],
		});
		expect(invalidCreate.status).toBe(400);
		expect(await invalidCreate.json()).toMatchObject({ error: expect.any(String), field: "taskAnalyst" });
		expect(await readdir(filesystem.tasksDir)).toEqual([]);

		const created = await request("/api/tasks", "POST", {
			title: "No assigned roles",
			taskDeveloper: null,
			taskTester: " \t ",
		});
		expect(created.status).toBe(201);
		const task = (await created.json()) as Task;
		expect(task).toMatchObject(EMPTY_ROLES);
		const before = await savedMarkdown(task.id);
		expectNoRoleKeys(before);
		for (const invalid of [42, false, {}, [], "middle\nline", "\rleading", "trailing\n", " \r\n "]) {
			const response = await request(`/api/tasks/${task.id}`, "PUT", {
				title: "Must not be saved",
				taskAuthor: ROLES.taskAuthor,
				taskTester: invalid,
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ error: expect.any(String), field: "taskTester" });
			expect(await savedMarkdown(task.id)).toBe(before);
		}
	});

	it("uses the existing revision check for role-only updates", async () => {
		const created = await request("/api/tasks", "POST", { title: "Concurrent role edits" });
		expect(created.status).toBe(201);
		const task = (await created.json()) as Task;
		const path = `/api/tasks/${task.id}`;
		expect(task.revision).toBeTruthy();
		const first = await request(path, "PUT", { taskAuthor: ROLES.taskAuthor, expectedRevision: task.revision });
		expect(first.status).toBe(200);
		const saved = (await first.json()) as Task;
		expect(saved.revision).toBeTruthy();
		expect(saved.revision).not.toBe(task.revision);
		const before = await savedMarkdown(task.id);
		const stale = await request(path, "PUT", { taskAuthor: null, expectedRevision: task.revision });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ code: "TASK_CHANGED" });
		expect(await savedMarkdown(task.id)).toBe(before);
	});
});
