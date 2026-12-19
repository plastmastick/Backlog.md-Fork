import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { basename, join } from "node:path";
import { Core } from "../core/backlog.ts";
import { parseMarkdown, parseTask } from "../markdown/parser.ts";
import { calculateStageDurations } from "../utils/stage-durations.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const CREATED = "2025-02-01T10:00:00Z";
const INITIAL = { status: "To Do", enteredAt: "2025-02-01T10:00:00.765Z", initial: true } as const;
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

	it("reads legacy split commands without rewriting a card and sums revisits before averaging", async () => {
		const path = join(core.fs.tasksDir, "task-7 - Sample.md");
		const source = `---
id: TASK-7
title: Sample
status: Done
created_date: '${CREATED}'
status_history:
  - {status: DEV, entered_at: '2025-02-01T10:00:00.000Z', initial: true}
  - {status: Review, entered_at: '2025-02-01T10:10:00.000Z', workflow_index: 2, with_checklist: true}
  - {status: DEV, entered_at: '2025-02-01T10:15:00.000Z', workflow_index: 3}
  - {status: Done, entered_at: '2025-02-01T10:35:00.000Z', workflow_index: 4}
workflow_history:
  - {at: '2025-02-01T10:05:00Z', checked: {ac: [1]}}
  - {at: '2025-02-01T10:10:00Z', checked: {dod: [2]}}
---
`;
		await Bun.write(path, source);
		const task = await core.fs.loadTask("TASK-7");
		if (!task) throw new Error("Missing sample");
		expect(await Bun.file(path).text()).toBe(source);
		expect(task.workflowHistory?.map((e) => e.status)).toEqual(["DEV", undefined, "Review", "DEV", "Done"]);
		expect(task.workflowHistory?.[2]).toMatchObject({ from: "DEV", checked: { dod: [2] } });
		const metrics = calculateStageDurations(task);
		expect(metrics).toMatchObject({ incompleteHistory: false, ideaToStart: 0, ideaToFinish: 35 * 60000 });
		expect(metrics.closed[0]).toEqual({ status: "DEV", milliseconds: 30 * 60000 });
		const other = calculateStageDurations({
			...task,
			status: "Review",
			statusHistory: task.statusHistory?.slice(0, 2),
		});
		expect(other.closed[0]?.milliseconds).toBe(10 * 60000);
		setSystemTime(new Date(ENTRY_TIME));
		await core.updateTaskFromInput(task.id, { status: "In Progress" }, false);
		const saved = await Bun.file(path).text();
		expect(saved).toContain(source.slice(source.indexOf("status_history:"), source.indexOf("workflow_history:")));
		expect(parseMarkdown(saved).frontmatter.workflow_history).toEqual([
			{ at: "2025-02-01T10:05:00Z", checked: { ac: [1] } },
			{ at: "2025-02-01T10:10:00Z", checked: { dod: [2] } },
			{ at: ENTRY_TIME, from: "Done", status: "In Progress" },
		]);
		expect(parseTask(saved).workflowHistory?.slice(0, 5)).toEqual(task.workflowHistory);
	});

	it.each(["2025-02-01T10:00:00Z", "2025-02-01T10:00:00.100Z"])(
		"pairs repeated visits one-to-one with %s",
		async (second) => {
			const path = join(core.fs.tasksDir, "task-7 - Sample.md");
			await Bun.write(
				path,
				`---
id: TASK-7
title: Sample
status: DEV
created_date: '2025-02-01T10:00:00.100Z'
status_history:
  - {status: DEV, entered_at: '2025-02-01T10:00:00.100Z', initial: true}
  - {status: DReview, entered_at: '2025-02-01T10:00:00.300Z'}
  - {status: DEV, entered_at: '2025-02-01T10:00:00.700Z'}
workflow_history:
  - {status: DEV, at: 2025-02-01T10:00:00Z, checked: {ac: [1]}}
  - {status: DEV, at: ${second}, checked: {ac: [2]}}
  - {status: QA, at: '2025-02-01T10:00:00.700Z'}
  - {status: DEV, at: '2025-02-01T10:00:00.900Z'}
---
`,
			);
			const task = await core.fs.loadTask("TASK-7");
			if (!task) throw new Error("Missing sample");
			const exact = second.includes(".");
			expect(task.workflowHistory?.map((e) => [e.status, e.at.slice(20, 23), e.checked?.ac])).toEqual([
				["DEV", "100", [exact ? 2 : 1]],
				["DReview", "300", undefined],
				["DEV", "700", [exact ? 1 : 2]],
				["QA", "700", undefined],
				["DEV", "900", undefined],
			]);
			expect(task.statusHistory?.map((visit) => visit.enteredAt)).toEqual(
				task.workflowHistory?.map((event) => event.at),
			);
			expect(calculateStageDurations(task)).toMatchObject({ incompleteHistory: false, ideaToStart: 0 });
			await core.updateTaskFromInput(task.id, { description: "Body" }, false);
			expect((await core.fs.loadTask(task.id))?.workflowHistory).toEqual(task.workflowHistory);
		},
	);

	it("keeps distinct millisecond visits even when the status repeats without an intervening record", () => {
		const task = parseTask(`---
id: TASK-7
title: Sample
status: DEV
created_date: '2025-02-01T10:00:00Z'
status_history: [{status: DEV, entered_at: '2025-02-01T10:00:00.100Z', initial: true}]
workflow_history:
  - {at: '2025-02-01T10:00:00Z', status: DEV}
  - {at: '2025-02-01T10:00:00.200Z', status: DEV}
---
`);
		expect(task.statusHistory?.map((e) => e.enteredAt)).toEqual([
			"2025-02-01T10:00:00.100Z",
			"2025-02-01T10:00:00.200Z",
		]);
		expect(calculateStageDurations(task)).toMatchObject({ incompleteHistory: true, ideaToStart: null });
	});

	it("keeps a second-only QA transition after the precise DEV visit it follows", async () => {
		const at = "2025-02-01T10:00:00.100Z";
		const path = join(core.fs.tasksDir, "task-7 - Sample.md");
		await Bun.write(
			path,
			`---
id: TASK-7
title: Sample
status: QA
created_date: '${at}'
status_history: [{status: DEV, entered_at: '${at}', initial: true}]
workflow_history:
  - {at: '${CREATED}', status: DEV}
  - {at: '${CREATED}', from: DEV, status: QA}
---
`,
		);
		const task = parseTask(await Bun.file(path).text());
		expect(task.workflowHistory?.map((e) => e.status)).toEqual(["DEV", "QA"]);
		expect(task.workflowHistory?.map((e) => e.at)).toEqual([at, at]);
		expect(task.statusHistory).toEqual([
			{ status: "DEV", enteredAt: at, initial: true },
			{ status: "QA", enteredAt: at },
		]);
		expect(calculateStageDurations(task, Date.parse(at) + 500)).toMatchObject({
			incompleteHistory: false,
			ideaToStart: 0,
			current: { status: "QA", milliseconds: 500 },
		});
		await core.updateTaskFromInput(task.id, { description: "Body" }, false);
		const saved = await Bun.file(path).text();
		expect(parseTask(saved).statusHistory).toEqual(task.statusHistory);
		expect(parseMarkdown(saved).frontmatter.workflow_history).toEqual([
			{ at: CREATED, status: "DEV" },
			{ at: CREATED, from: "DEV", status: "QA" },
		]);
	});

	it.each([false, true])("keeps second-only commands before matched QA (matched start: %s)", async (matchedStart) => {
		const path = join(core.fs.tasksDir, "task-7 - Sample.md");
		const start = "2025-02-01T10:00:00.100Z";
		const end = "2025-02-01T10:00:00.700Z";
		const legacy = [
			...(matchedStart ? [{ status: "Ready", entered_at: start, initial: true }] : []),
			{ status: "QA", entered_at: end },
		];
		const commands = [
			...(matchedStart ? [{ at: CREATED, status: "Ready" }] : []),
			{ at: CREATED, status: "DEV" },
			{ at: CREATED, checked: { ac: [1] } },
			{ at: CREATED, from: "DEV", status: "QA" },
		];
		await Bun.write(
			path,
			`---
id: TASK-7
title: Sample
status: QA
created_date: '${start}'
status_history: ${JSON.stringify(legacy)}
workflow_history: ${JSON.stringify(commands)}
---
`,
		);
		const task = parseTask(await Bun.file(path).text());
		expect(task.workflowHistory?.map((e) => e.status)).toEqual(commands.map((e) => e.status));
		expect(task.statusHistory).toEqual([
			...(matchedStart ? [{ status: "Ready", enteredAt: start, initial: true as const }] : []),
			{ status: "DEV", enteredAt: matchedStart ? start : new Date(CREATED).toISOString() },
			{ status: "QA", enteredAt: end },
		]);
		const metrics = calculateStageDurations(task, Date.parse(end) + 500);
		expect(metrics.current).toEqual({ status: "QA", milliseconds: 500 });
		expect(metrics.closed.at(-1)).toEqual({ status: "DEV", milliseconds: matchedStart ? 600 : 700 });
		expect(metrics.incompleteHistory).toBe(!matchedStart);
		await core.updateTaskFromInput(task.id, { description: "Body" }, false);
		const saved = await Bun.file(path).text();
		expect(parseTask(saved).statusHistory).toEqual(task.statusHistory);
		expect(parseMarkdown(saved).frontmatter.workflow_history).toEqual(commands);
	});

	it("keeps split and matched checklist numbers on one visit across saves", async () => {
		const path = join(core.fs.tasksDir, "task-7 - Sample.md");
		await Bun.write(
			path,
			`---
id: TASK-7
title: Sample
status: DEV
status_history: [{status: DEV, entered_at: '2025-02-01T10:00:00.100Z', with_checklist: true}]
workflow_history:
  - {at: '${CREATED}', checked: {ac: [1]}, unchecked: {dod: [3]}}
  - {at: '${CREATED}', status: DEV, checked: {ac: [2]}, unchecked: {dod: [3, 4]}}
---
`,
		);
		const task = parseTask(await Bun.file(path).text());
		expect(task.workflowHistory).toEqual([
			{ at: "2025-02-01T10:00:00.100Z", status: "DEV", checked: { ac: [1, 2] }, unchecked: { dod: [3, 4] } },
		]);
		await core.updateTaskFromInput(task.id, { status: "In Progress" }, false);
		const saved = parseTask(await Bun.file(path).text());
		expect(saved.workflowHistory).toHaveLength(2);
		expect(saved.workflowHistory?.[0]).toEqual(task.workflowHistory?.[0]);
	});

	it("records the same creation instant in numeric and UUID Markdown", async () => {
		const numeric = await core.createTaskFromInput({ title: "Numeric card" }, false);
		const queued = await core.createUuidTaskFromInput({ title: "Queued card" });
		for (const path of [numeric.filePath ?? "", join(root, queued.path)]) {
			const content = await Bun.file(path).text();
			expect(content).not.toContain("status_history:");
			expect(content).toContain("at: '2025-02-01T10:00:00.765Z'");
			expect(parseTask(content)).toMatchObject({ createdDate: INITIAL.enteredAt, statusHistory: [INITIAL] });
			expect(calculateStageDurations(parseTask(content)).incompleteHistory).toBe(false);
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
		for (const task of published)
			expect(task).toMatchObject({
				createdDate: task.title === original.title ? INITIAL.enteredAt : CREATED,
				statusHistory: [IN_PROGRESS],
			});
		expect(edited.task.statusHistory).toEqual([IN_PROGRESS]);
	});
});
