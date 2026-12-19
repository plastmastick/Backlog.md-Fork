import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { basename, join } from "node:path";
import { Core } from "../core/backlog.ts";
import { parseTask } from "../markdown/parser.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const CREATED = "2025-02-01T10:00:00Z";
const INITIAL = { status: "To Do", enteredAt: "2025-02-01T10:00:00.000Z", initial: true } as const;
const ENTRY_TIME = "2025-02-01T11:00:01.234Z";
const IN_PROGRESS = { status: "In Progress", enteredAt: ENTRY_TIME };

describe("persisted stage history", () => {
	let root: string;
	let core: Core;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("stage-history-storage");
		core = new Core(root);
		await core.filesystem.ensureBacklogStructure();
		await core.filesystem.saveConfig({
			projectName: "Stage history storage",
			statuses: ["To Do", "In Progress", "Done"],
			defaultStatus: "To Do",
			labels: [],
			dateFormat: "YYYY-MM-DD",
			filesystemOnly: true,
			remoteOperations: false,
		});
		setSystemTime(new Date("2025-02-01T10:00:00.765Z"));
	});

	afterEach(async () => {
		setSystemTime();
		await safeCleanup(root);
	});

	it("records the same creation instant in numeric and UUID Markdown", async () => {
		const numeric = await core.createTaskFromInput({ title: "Numeric card" }, false);
		const queued = await core.createUuidTaskFromInput({ title: "Queued card" });
		for (const path of [numeric.filePath ?? "", join(root, queued.path)]) {
			const content = await Bun.file(path).text();
			expect(content).toContain("status_history:");
			expect(content).toContain("entered_at: '2025-02-01T10:00:00.000Z'");
			expect(parseTask(content)).toMatchObject({ createdDate: CREATED, statusHistory: [INITIAL] });
		}
	});

	it("uses disk history for bulk writes, ignores case and order, and clamps a rolled-back clock", async () => {
		const first = (await core.createTaskFromInput({ title: "First card" }, false)).task;
		const second = (await core.createTaskFromInput({ title: "Second card" }, false)).task;
		setSystemTime(new Date(ENTRY_TIME));
		const moved = await core.moveTasksToStatus({
			taskIds: [first.id, second.id],
			targetStatus: "In Progress",
			autoCommit: false,
		});
		expect(moved.failures).toEqual([]);
		for (const task of moved.movedTasks) expect(task.statusHistory).toEqual([INITIAL, IN_PROGRESS]);

		const latest = await core.filesystem.loadTask(first.id);
		if (!latest) throw new Error("Missing moved task");
		const caseOnly = { ...latest, status: "in progress", ordinal: 30 };
		await core.updateTasksBulk([caseOnly], undefined, false);
		expect(caseOnly.statusHistory).toEqual([INITIAL, IN_PROGRESS]);
		expect(await core.filesystem.loadTask(first.id)).toMatchObject({ ordinal: 30, status: "in progress" });

		setSystemTime(new Date("2025-02-01T10:30:00.000Z"));
		await core.updateTasksBulk([{ ...caseOnly, status: "Done" }], undefined, false);
		const completedHistory = [INITIAL, IN_PROGRESS, { status: "Done", enteredAt: ENTRY_TIME }];
		const completed = await core.filesystem.loadTask(first.id);
		if (!completed?.filePath) throw new Error("Completed task was not saved");
		expect(completed.statusHistory).toEqual(completedHistory);
		const contentBeforeArchive = await Bun.file(completed.filePath).text();
		setSystemTime(new Date("2025-02-01T12:00:00.000Z"));
		expect(await core.archiveTask(first.id, false)).toBe(true);
		const archivePath = join(await core.filesystem.getCompletedTasksDir(), basename(completed.filePath));
		expect(await Bun.file(archivePath).text()).toBe(contentBeforeArchive);
	});

	it.each([false, true])(
		"keeps the original task intact when a status write fails (title change: %s)",
		async (renameTask) => {
			const { task, filePath } = await core.createTaskFromInput({ title: "Original card" }, false);
			if (!filePath) throw new Error("Original task was not saved");
			const original = await Bun.file(filePath).text();
			const originalFiles = await fsPromises.readdir(core.filesystem.tasksDir);
			const edit = {
				...task,
				filePath,
				status: "In Progress",
				taskAnalyst: "@sample-analyst",
				title: renameTask ? "Renamed card" : task.title,
			};
			const destination = await core.filesystem.getTaskWritePath(edit);
			const realRename = fsPromises.rename;
			const renameSpy = spyOn(fsPromises, "rename").mockImplementation(async (source, target) => {
				if (target === destination && source !== filePath) {
					expect(await Bun.file(destination).text()).toBe(original);
					expect(parseTask(await Bun.file(String(source)).text())).toMatchObject({
						id: task.id,
						status: "In Progress",
						statusHistory: [INITIAL, IN_PROGRESS],
						activityHistory: [
							{ kind: "assignment", at: ENTRY_TIME, field: "taskAnalyst", from: [], to: ["@sample-analyst"] },
						],
					});
					throw new Error("Replacement failed");
				}
				await realRename(source, target);
			});
			try {
				const { FileSystem } = await import(`../file-system/operations.ts?stage-write=${renameTask}`);
				setSystemTime(new Date(ENTRY_TIME));
				await expect(new FileSystem(root).saveTask(edit)).rejects.toThrow("Replacement failed");
			} finally {
				renameSpy.mockRestore();
			}
			expect(await Bun.file(filePath).text()).toBe(original);
			const persisted = parseTask(await Bun.file(filePath).text());
			expect(persisted.statusHistory).toEqual([INITIAL]);
			expect(persisted.taskAnalyst).toBeUndefined();
			expect(persisted.activityHistory).toBeUndefined();
			expect(await fsPromises.readdir(core.filesystem.tasksDir)).toEqual(originalFiles);
		},
	);

	it("applies an explicit move and lane clear against the actual task under the bulk lock", async () => {
		const { task } = await core.createTaskFromInput({ title: "Sample" }, false);
		let intervened = false;
		const original = core.filesystem.withTaskLocks.bind(core.filesystem);
		const spy = spyOn(core.filesystem, "withTaskLocks").mockImplementation(async (targets, callback) => {
			if (!intervened) {
				intervened = true;
				await core.updateTaskFromInput(
					task.id,
					{
						status: "In Progress",
						milestone: "Sample milestone",
						taskAnalyst: "@sample-analyst",
						description: "New body",
					},
					false,
				);
				setSystemTime(new Date("2025-02-01T12:00:00.000Z"));
			}
			return await original(targets, callback);
		});
		try {
			setSystemTime(new Date(ENTRY_TIME));
			const result = await core.moveTasksToStatus({
				taskIds: [task.id],
				targetStatus: "To Do",
				targetMilestone: null,
				autoCommit: false,
			});
			expect(result.failures).toEqual([]);
			expect(result.changedTasks).toHaveLength(1);
		} finally {
			spy.mockRestore();
		}
		expect(intervened).toBe(true);
		const actual = await core.filesystem.loadTask(task.id);
		expect(actual?.milestone).toBeUndefined();
		expect(actual).toMatchObject({
			status: "To Do",
			statusHistory: [INITIAL, IN_PROGRESS, { status: "To Do", enteredAt: "2025-02-01T12:00:00.000Z" }],
			description: "New body",
			taskAnalyst: "@sample-analyst",
			activityHistory: [{ kind: "assignment", field: "taskAnalyst", from: [], to: ["@sample-analyst"] }],
		});
		await expect(core.updateTasksBulk([{ ...task, status: "Done" }], undefined, false)).rejects.toThrow();
		expect((await core.filesystem.loadTask(task.id))?.status).toBe("To Do");
	});

	it("refuses an occupied title destination without saving the status transition", async () => {
		const { task, filePath } = await core.createTaskFromInput({ title: "Original card" }, false);
		if (!filePath) throw new Error("Original task was not saved");
		const original = await Bun.file(filePath).text();
		const edit = { ...task, filePath, title: "Renamed card", status: "In Progress" };
		const destination = await core.filesystem.getTaskWritePath(edit);
		await Bun.write(destination, "occupied\n");
		setSystemTime(new Date(ENTRY_TIME));

		await expect(core.filesystem.saveTask(edit)).rejects.toThrow("another file already exists");
		expect(await Bun.file(filePath).text()).toBe(original);
		expect(await Bun.file(destination).text()).toBe("occupied\n");

		await fsPromises.unlink(destination);
		expect(await core.filesystem.saveTask(edit)).toBe(destination);
		expect(await Bun.file(filePath).exists()).toBe(false);
		expect(parseTask(await Bun.file(destination).text())).toMatchObject({
			id: task.id,
			title: edit.title,
			status: "In Progress",
			statusHistory: [INITIAL, IN_PROGRESS],
		});
	});

	it.each([
		["absent", ""],
		["malformed", "status_history: [broken] # keep this raw entry\n"],
		["stale", "status_history: [{status: Done, entered_at: '2025-02-01T10:00:00.000Z'}]\n"],
	])("keeps %s history on same-status edits and resets it at the next transition", async (_kind, history) => {
		const path = join(core.filesystem.tasksDir, "task-7 - Legacy card.md");
		await Bun.write(
			path,
			`---\nid: TASK-7\ntitle: Legacy card\nstatus: To Do\ncreated_date: '${CREATED}'\n${history}---\n`,
		);
		expect((await core.filesystem.loadTask("TASK-7"))?.statusHistory).toBeUndefined();
		const edited = await core.updateTaskFromInput("TASK-7", { description: "Unrelated revision" }, false);
		expect(edited.statusHistory).toBeUndefined();
		const updatedSource = await Bun.file(path).text();
		if (history) expect(updatedSource).toContain(history);
		else expect(updatedSource).not.toContain("status_history:");

		setSystemTime(new Date(ENTRY_TIME));
		const moved = await core.updateTaskFromInput("TASK-7", { status: "in progress" }, false);
		expect(moved.statusHistory).toEqual([IN_PROGRESS]);
		expect(parseTask(await Bun.file(path).text()).statusHistory).toEqual([IN_PROGRESS]);
	});

	it("breaks history on draft demotion and starts a non-initial visit on promotion", async () => {
		const original = (await core.createTaskFromInput({ title: "Card to demote", status: "In Progress" }, false)).task;
		const newDraft = (await core.createTaskFromInput({ title: "New draft", status: "Draft" }, false)).task;
		expect(newDraft.statusHistory).toBeUndefined();
		const demotion = await core.demoteTask(original.id, false);
		expect(demotion?.task.title).toBe(original.title);
		expect(demotion?.newId).toBe(demotion?.task.id);
		const demoted = (await core.filesystem.listDrafts()).find((draft) => draft.id !== newDraft.id);
		if (!demoted?.filePath) throw new Error("Demoted draft was not saved");
		expect(await Bun.file(demoted.filePath).text()).not.toContain("status_history:");

		setSystemTime(new Date(ENTRY_TIME));
		const promotion = await core.promoteDraft(demoted.id, false);
		expect(promotion?.task.title).toBe(original.title);
		expect(promotion?.newId).toBe(promotion?.task.id);
		const edited = await core.editTaskOrDraft(newDraft.id, { status: "In Progress" }, false);
		const published = await core.filesystem.listTasks();
		expect(published).toHaveLength(2);
		for (const task of published) expect(task).toMatchObject({ createdDate: CREATED, statusHistory: [IN_PROGRESS] });
		expect(edited.task.statusHistory).toEqual([IN_PROGRESS]);
	});
});
