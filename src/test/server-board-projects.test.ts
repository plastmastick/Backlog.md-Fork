import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { appendFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { replaceUuidTaskId } from "../core/uuid-task-publication.ts";
import { FileSystem } from "../file-system/operations.ts";
import { parseTask } from "../markdown/parser.ts";
import { BacklogServer } from "../server/index.ts";
import type { BoardProject, Task } from "../types/index.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const alpha: BoardProject = { key: "alpha", name: "Sample Alpha", code: "ALP" };
const beta: BoardProject = { key: "beta", name: "Sample Beta", code: "BET" };

describe("Board project HTTP contract", () => {
	let root: string;
	let filesystem: FileSystem;
	let server: BacklogServer;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("board-projects-api");
		filesystem = new FileSystem(root);
		await filesystem.ensureBacklogStructure();
		await filesystem.saveConfig({
			projectName: "Sample board",
			statuses: ["To Do", "Done"],
			labels: [],
			dateFormat: "yyyy-mm-dd",
			filesystemOnly: true,
			remoteOperations: false,
			autoCommit: false,
			boardProjects: [],
		});
		server = new BacklogServer(root);
		await server.start(0, false);
	});

	afterEach(async () => {
		await server?.stop();
		await safeCleanup(root);
	});

	function request(path: string, method = "GET", body?: unknown) {
		const origin = `http://127.0.0.1:${server.getPort()}`;
		return fetch(`${origin}${path}`, {
			method,
			headers: { Origin: origin, "Content-Type": "application/json" },
			...(body === undefined ? {} : { body: JSON.stringify(body) }),
		});
	}

	it("validates settings and task writes, and retains legacy tasks and rejected drafts", async () => {
		const legacy = await request("/api/tasks", "POST", { title: "Legacy root" });
		expect(legacy.status).toBe(201);
		const { id: legacyId } = (await legacy.json()) as Task;

		const rejected = await request("/api/config", "PUT", { boardProjects: [alpha, { ...beta, code: "alp" }] });
		expect(rejected.status).toBe(400);
		expect(await (await request("/api/config")).json()).toMatchObject({ boardProjects: [] });
		expect((await request("/api/config", "PUT", { boardProjects: [alpha, beta] })).status).toBe(200);
		expect((await request("/api/config", "PUT", { boardProjects: [alpha] })).status).toBe(400);
		expect((await request("/api/config", "PUT", { boardProjects: [{ ...alpha, code: "ALT" }, beta] })).status).toBe(
			400,
		);
		expect((await filesystem.loadConfig({ useCache: false }))?.boardProjects).toEqual([alpha, beta]);

		const missing = await request("/api/tasks", "POST", { title: "Missing project" });
		expect(missing.status).toBe(400);
		expect(await missing.json()).toMatchObject({ field: "projectKey" });
		expect((await request("/api/tasks", "POST", { title: "Blocked child", parentTaskId: legacyId })).status).toBe(400);
		expect((await request(`/api/tasks/${legacyId}`, "PUT", { description: "Legacy edit" })).status).toBe(200);

		const roles = {
			taskAuthor: "@author",
			taskAnalyst: "@analyst",
			taskDeveloper: "@developer",
			taskTester: "@tester",
		};
		const parent = await request("/api/tasks", "POST", { title: "Published root", projectKey: alpha.key, ...roles });
		expect(parent.status).toBe(201);
		const { id } = (await parent.json()) as Task;
		const rows = await (await request("/api/tasks")).json();
		const row = rows.find((item: { id: string }) => item.id === id);
		expect(row).toMatchObject({ projectKey: alpha.key, ...roles, rowSummary: expect.any(Object) });
		expect(row).not.toHaveProperty("rawContent");
		const child = await request("/api/tasks", "POST", { title: "Inherited child", parentTaskId: id });
		expect(child.status).toBe(201);
		expect(await child.json()).toMatchObject({ id: `${id}.1`, parentTaskId: id, projectKey: alpha.key });
		expect(
			(await request("/api/tasks", "POST", { title: "Conflict", parentTaskId: id, projectKey: beta.key })).status,
		).toBe(400);
		expect((await request(`/api/tasks/${id}`, "PUT", { projectKey: beta.key })).status).toBe(400);
		expect((await request(`/api/tasks/${id}`, "PUT", { description: "Unrelated edit" })).status).toBe(200);
		const saved = await filesystem.loadTask(id);
		expect(saved).toMatchObject({ projectKey: alpha.key, description: "Unrelated edit" });

		const draft = await request("/api/tasks", "POST", { title: "Draft for promotion", status: "Draft" });
		expect(draft.status).toBe(201);
		const { id: draftId } = (await draft.json()) as Task;
		const promote = `/api/drafts/${draftId}/promote`;
		expect((await request(promote, "POST")).status).toBe(400);
		expect((await request(`/api/tasks/${draftId}`, "PUT", { status: "To Do", projectKey: 123 })).status).toBe(400);
		expect(await filesystem.loadDraft(draftId)).not.toBeNull();
		expect((await request(promote, "POST", { projectKey: beta.key })).status).toBe(200);
		expect(await filesystem.loadDraft(draftId)).toBeNull();
		expect((await filesystem.listTasks()).find(({ title }) => title === "Draft for promotion")?.projectKey).toBe(
			beta.key,
		);
	});

	it("queues only UUID roots with a valid project and does not fall back on a damaged catalog", async () => {
		expect((await request("/api/config", "PUT", { boardProjects: [alpha] })).status).toBe(200);
		const queue = join(root, "backlog", "task-uuid");
		for (const projectKey of [undefined, "other", null]) {
			const invalid = await request("/api/uuid-tasks", "POST", { title: "Not queued", projectKey });
			expect(invalid.status).toBe(400);
		}
		await expect(readdir(queue)).rejects.toHaveProperty("code", "ENOENT");
		const valid = await request("/api/uuid-tasks", "POST", {
			title: "Queued root",
			projectKey: alpha.key,
			workOptions: { obsolete: true },
		});
		expect(valid.status).toBe(201);
		const { path, id } = (await valid.json()) as { path: string; id: string };
		const queued = await Bun.file(join(root, path)).text();
		expect(queued).not.toContain("work_options:");
		expect(parseTask(queued)).toMatchObject({ id, projectKey: alpha.key });
		const numberedId = "TASK-123";
		const published = replaceUuidTaskId(queued, id, numberedId);
		expect(published).toBe(queued.replace(`id: ${id}`, `id: ${numberedId}`));
		expect(parseTask(published)).toMatchObject({ id: numberedId, projectKey: alpha.key });

		await appendFile(join(root, "backlog", "config.yml"), "\nboard_projects: []\n");
		const damaged = await request("/api/tasks", "POST", { title: "Must not be written" });
		expect(damaged.status).toBe(400);
		expect(await damaged.json()).toMatchObject({ error: expect.stringContaining("board_projects") });
		expect(await filesystem.listTasks()).toEqual([]);
	});
});
