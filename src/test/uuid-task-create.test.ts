import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Core, UuidTaskWriteError } from "../core/backlog.ts";
import { writeUuidTask } from "../core/uuid-task-queue.ts";
import { parseTask } from "../markdown/parser.ts";
import type { Task, TaskCreateInput } from "../types/index.ts";
import { InvalidTaskRoleError } from "../utils/task-roles.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const FIXED_UUID = "TASK-620f8466-b973-4c0c-abad-9ad0347132aa";
const UUID_ID = /^TASK-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const QUEUE = "backlog/task-uuid";

describe("core UUID task creation", () => {
	let root: string;
	let core: Core;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("uuid-task-create");
		core = new Core(root);
		await core.filesystem.ensureBacklogStructure();
		await core.filesystem.saveConfig({
			projectName: "UUID create",
			statuses: ["To Do", "In Progress", "Done"],
			defaultStatus: "To Do",
			defaultAssignee: ["@default-owner"],
			definitionOfDone: ["Review"],
			labels: [],
			dateFormat: "YYYY-MM-DD",
			filesystemOnly: true,
			remoteOperations: false,
		});
	});

	afterEach(async () => {
		await safeCleanup(root);
	});

	it("shares field normalization with numeric creation without reserving its next ID", async () => {
		const predecessor = await core.createTaskFromInput({ title: "Numeric predecessor" });
		const input: TaskCreateInput = {
			title: "  Root card  ",
			status: " in progress ",
			taskAuthor: " @author ",
			taskAnalyst: " Analyst ",
			taskDeveloper: " @dev ",
			taskTester: " Tester ",
			labels: [" dev ", "dev"],
			dependencies: ["1", predecessor.task.id],
			references: [predecessor.task.id, "https://example.test/refs"],
			decisions: ["decision-001", "decision-1"],
			description: `Free text may mention ${FIXED_UUID}.`,
			dueDate: "2026-12-11",
			priority: "high",
			milestone: " m-1 ",
			implementationPlan: "Run the check.",
			implementationNotes: "Example only.",
			ordinal: 7500,
			acceptanceCriteria: [{ text: " Expected result ", checked: true }],
			definitionOfDoneAdd: [" Test "],
		};
		const result = await core.createUuidTaskFromInput(input);
		expect(result.id).toMatch(UUID_ID);
		expect(result.path).toBe(`${QUEUE}/${result.id}.md`);
		expect(await readdir(join(root, QUEUE))).toEqual([`${result.id}.md`]);
		expect((await core.queryTasks({ includeCrossBranch: false })).map(({ id }) => id)).toEqual([predecessor.task.id]);
		expect(await core.loadTaskById(result.id, { includeCrossBranch: false })).toBeNull();
		expect(await core.queryTasks({ query: "Root card", includeCrossBranch: false })).toEqual([]);

		const queued = parseTask(await Bun.file(join(root, result.path)).text());
		expect(queued).toMatchObject({
			id: result.id,
			title: "Root card",
			status: "In Progress",
			assignee: ["@default-owner"],
			taskAuthor: "@author",
			taskAnalyst: "Analyst",
			taskDeveloper: "@dev",
			taskTester: "Tester",
			dependencies: [predecessor.task.id],
			description: input.description,
		});
		const numeric = await core.createTaskFromInput(input);
		expect(numeric.task.id).toBe("TASK-2");
		const published = parseTask(await Bun.file(numeric.filePath ?? "").text());
		for (const card of [queued, published]) {
			expect(card.createdDate).toMatch(/T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
			expect(card.workflowHistory).toEqual([{ status: card.status, at: card.createdDate }]);
			expect(card.statusHistory).toEqual([{ status: card.status, enteredAt: card.createdDate, initial: true }]);
		}
		const productFields = ({
			id: _id,
			createdDate: _created,
			statusHistory: _history,
			workflowHistory: _workflow,
			revision: _revision,
			taskGeneration: _generation,
			...fields
		}: Task) => fields;
		expect(productFields(queued)).toEqual(productFields(published));
		expect(queued.taskGeneration).toEqual(expect.any(String));
		expect(published.taskGeneration).toEqual(expect.any(String));
		expect(published.taskGeneration).not.toBe(queued.taskGeneration);
		expect(numeric.task.taskGeneration).toBe(published.taskGeneration);
		const updated = await core.updateTaskFromInput(numeric.task.id, { description: "Sample follow-up" }, false);
		expect(updated.taskGeneration).toBe(published.taskGeneration);
	});

	it("writes distinct concurrent cards without using the numeric allocator, Git, or task files", async () => {
		const allocate = spyOn(core, "generateNextId");
		const autoCommit = spyOn(core, "shouldAutoCommit");
		const save = spyOn(core.filesystem, "saveTask");
		const results = await Promise.all(
			Array.from({ length: 4 }, () => core.createUuidTaskFromInput({ title: "Parallel card" })),
		);
		expect(new Set(results.map(({ id }) => id)).size).toBe(4);
		expect((await readdir(join(root, QUEUE))).sort()).toEqual(results.map(({ id }) => `${id}.md`).sort());
		for (const { id, path } of results) {
			expect(id).toMatch(UUID_ID);
			expect(parseTask(await Bun.file(join(root, path)).text()).id).toBe(id);
		}
		expect(allocate).not.toHaveBeenCalled();
		expect(autoCommit).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
	});

	it("rejects invalid fields and incompatible relationships before writing anything", async () => {
		const draft = await core.createTaskFromInput({ title: "An actual draft", status: "Draft" });
		const invalidInputs: [Partial<TaskCreateInput>, RegExp][] = [
			[{ title: "  " }, /title is required/i],
			[{ dueDate: "2026-02-31" }, /due date/i],
			[{ status: "unknown" }, /invalid status/i],
			[{ status: " draft " }, /does not support drafts/i],
			[{ parentTaskId: "TASK-1" }, /does not support subtasks/i],
			[{ dependencies: ["TASK-5"] }, /dependencies do not exist/i],
			[{ dependencies: [draft.task.id] }, /must name existing numeric TASK IDs/i],
			[{ dependencies: [FIXED_UUID] }, /cannot link to unpublished/i],
			[{ references: [FIXED_UUID.toLowerCase()] }, /cannot link to unpublished/i],
			[{ documentation: [`./${QUEUE}/${FIXED_UUID}.md`] }, /cannot link to unpublished/i],
		];
		for (const [invalid, error] of invalidInputs) {
			await expect(core.createUuidTaskFromInput({ title: "Invalid task", ...invalid })).rejects.toThrow(error);
		}
		await expect(
			core.createUuidTaskFromInput({ title: "Invalid role", taskTester: "first\nsecond" }),
		).rejects.toBeInstanceOf(InvalidTaskRoleError);
		await expect(readdir(join(root, QUEUE))).rejects.toHaveProperty("code", "ENOENT");
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
	});

	it("does not replace an occupied target and cleans the staging directory after collision", async () => {
		const card: Task = {
			id: FIXED_UUID,
			title: "Prepared task",
			createdDate: "2026-01-01",
			status: "To Do",
			assignee: [],
			labels: [],
			dependencies: [],
		};
		await expect(writeUuidTask(root, { ...card, id: FIXED_UUID.replace("-4c0c-", "-7c0c-") })).rejects.toThrow(
			/UUIDv4/i,
		);
		const result = await writeUuidTask(root, card);
		const saved = await Bun.file(join(root, result.path)).text();
		await expect(writeUuidTask(root, { ...card, title: "Would replace" })).rejects.toBeInstanceOf(UuidTaskWriteError);
		expect(await Bun.file(join(root, result.path)).text()).toBe(saved);
		expect(await readdir(join(root, QUEUE))).toEqual([`${FIXED_UUID}.md`]);
	});

	it("reports queue write failures without falling back to normal storage", async () => {
		const blockedQueue = join(root, QUEUE);
		await writeFile(blockedQueue, "Not a directory");
		await expect(core.createUuidTaskFromInput({ title: "Cannot be written" })).rejects.toBeInstanceOf(
			UuidTaskWriteError,
		);
		expect(await Bun.file(blockedQueue).text()).toBe("Not a directory");
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
	});
});
