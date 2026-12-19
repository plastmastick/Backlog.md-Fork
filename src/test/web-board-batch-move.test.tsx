import { afterEach, describe, expect, it, mock, spyOn } from "bun:test";
import { JSDOM } from "jsdom";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { BoardProject, BoardStatusGroup, Milestone, Task } from "../types/index.ts";
import Board from "../web/components/Board.tsx";
import { ProjectProvider } from "../web/contexts/ProjectContext.tsx";
import { boardCopyKeyOf, readColumnSorts } from "../web/lib/task-view.ts";
import { apiClient, type MoveTasksPayload } from "../web/lib/api.ts";
import { createUnfilteredNesting } from "../web/lib/task-nesting.ts";
import { selectComboboxOption, setNativeInputValue } from "./react-dom-input.ts";

const STATUSES = ["To Do", "In Progress", "Done"];

const MILESTONE: Milestone = {
	id: "Release 1",
	title: "Release 1",
	description: "",
	rawContent: "",
};

const buildTask = (id: string, ordinal: number): Task => ({
	id,
	title: `Card ${id}`,
	status: "To Do",
	assignee: [],
	labels: [],
	dependencies: [],
	createdDate: "2026-01-01",
	ordinal,
});

const TASKS = [buildTask("TASK-1", 1000), buildTask("TASK-2", 2000), buildTask("TASK-3", 3000)];

let activeRoot: Root | null = null;

const setupDom = () => {
	const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
		url: "http://localhost/board",
	});
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	globalThis.window = dom.window as unknown as Window & typeof globalThis;
	globalThis.document = dom.window.document as unknown as Document;
	globalThis.navigator = dom.window.navigator as unknown as Navigator;
	// See react-dom-input.ts for React's input polyfill when running an isolated test.
	Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
};

type BoardTestOptions = Partial<Omit<ComponentProps<typeof Board>, "onOpenTask" | "nesting">> & {
	boardProjects?: BoardProject[];
	boardCopyKey?: string | null;
};

const renderBoard = (onOpenTask: (task: Task) => void = () => {}, extra: BoardTestOptions = {}): HTMLElement => {
	setupDom();
	const container = document.getElementById("root");
	expect(container).toBeTruthy();
	activeRoot = createRoot(container as HTMLElement);
	rerenderBoard(onOpenTask, extra);
	return container as HTMLElement;
};

/** Render again on the live root, the way the app re-renders when a filter changes. */
const rerenderBoard = (onOpenTask: (task: Task) => void = () => {}, { boardProjects, boardCopyKey, ...extra }: BoardTestOptions = {}) => {
	act(() => {
		activeRoot?.render(
			<MemoryRouter initialEntries={["/board"]}>
				<ProjectProvider boardCopyKey={boardCopyKey} config={boardProjects ? {
					projectName: "Sample board", statuses: STATUSES, labels: [], dateFormat: "yyyy-mm-dd", boardProjects,
				} : null}>
				<Board
					onOpenTask={onOpenTask}
					tasks={extra.tasks ?? TASKS}
					visibleTasks={extra.visibleTasks ?? extra.tasks ?? TASKS}
					nesting={createUnfilteredNesting(extra.tasks ?? TASKS)}
					statuses={STATUSES}
					isLoading={false}
					milestoneEntities={[]}
					archivedMilestones={[]}
					laneMode="none"
					{...extra}
				/>
				</ProjectProvider>
			</MemoryRouter>,
		);
	});
};

// A lane with no tasks is hidden, so the milestone lane needs a card of its own to exist at all.
const MILESTONE_TASKS = [TASKS[0], TASKS[1], { ...TASKS[2], milestone: MILESTONE.title }] as Task[];

const renderMilestoneBoard = (tasks: Task[] = MILESTONE_TASKS): HTMLElement =>
	renderBoard(() => {}, { tasks, milestoneEntities: [MILESTONE], laneMode: "milestone" });

const getCard = (container: HTMLElement, taskId: string): HTMLElement => {
	const card = Array.from(container.querySelectorAll('[draggable="true"]')).find((element) =>
		element.textContent?.includes(taskId),
	);
	expect(card).toBeTruthy();
	return card as HTMLElement;
};

const selectedCardIds = (container: HTMLElement): string[] =>
	Array.from(container.querySelectorAll('[aria-selected="true"]')).map(
		(element) => element.querySelector(".font-mono")?.textContent ?? "",
	);

const clickCard = async (card: HTMLElement, modifiers: { ctrlKey?: boolean; shiftKey?: boolean } = {}) => {
	await act(async () => {
		card.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, ...modifiers }));
		await Promise.resolve();
	});
};

const findButton = (container: HTMLElement, label: string): HTMLButtonElement => {
	const button = Array.from(container.querySelectorAll("button")).find(
		(candidate) => candidate.textContent?.trim() === label,
	);
	expect(button).toBeTruthy();
	return button as HTMLButtonElement;
};

it("masks only the visible numeric ID and requires a project in column quick-add", async () => {
	const parent = { ...buildTask("SAMPLE-123", 1000), title: "Parent", projectKey: "alpha" };
	const child = { ...buildTask("SAMPLE-123.1", 2000), title: "Child", parentTaskId: parent.id, projectKey: "alpha" };
	const queued = { ...buildTask("TASK-83bd29e6-af80-40ea-bd2b-9f4f4aa0cb4a", 3000), title: "Queued", projectKey: "alpha" };
	const create = spyOn(apiClient, "createTask").mockResolvedValue(parent);
	try {
		const container = renderBoard(() => {}, {
			tasks: [parent, child, queued],
			boardProjects: [{ key: "alpha", name: "Sample Alpha", code: "ALP" }],
			allowQuickCreate: true,
		});
		const card = getCard(container, "ALP-123");
		expect(card.querySelector('[title="SAMPLE-123"]')?.textContent).toBe("ALP-123");
		expect(card.querySelector("a[href]")?.getAttribute("href")?.toLowerCase()).toContain("sample-123");
		expect(getCard(container, queued.id)).toBeTruthy();
		const column = getColumn(container, "To Do");
		await act(async () => findButton(column, "Add task").click());
		const composer = column.querySelector("textarea")!;
		await act(async () => setNativeInputValue(composer, "New synthetic card"));
		const submit = () => act(async () => composer.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		await submit();
		expect(create).not.toHaveBeenCalled();
		await act(async () => {
			const select = column.querySelector<HTMLSelectElement>('select[aria-label="Board project"]')!;
			select.value = "alpha";
			select.dispatchEvent(new window.Event("change", { bubbles: true }));
		});
		await submit();
		expect(create).toHaveBeenCalledTimes(1);
		expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: "New synthetic card", projectKey: "alpha" }));
	} finally {
		create.mockRestore();
	}
});

const dispatchDrop = (target: HTMLElement, data: Record<string, string>) => {
	const event = new window.Event("drop", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "dataTransfer", {
		value: { setData: () => {}, getData: (key: string) => data[key] ?? "", effectAllowed: "" },
	});
	target.dispatchEvent(event);
};

const dispatchDragStart = async (
	card: HTMLElement,
	modifiers: { ctrlKey?: boolean; metaKey?: boolean } = {},
): Promise<Array<{ element: HTMLElement; x: number; y: number }>> => {
	const dragImages: Array<{ element: HTMLElement; x: number; y: number }> = [];
	const event = new window.Event("dragstart", { bubbles: true, cancelable: true });
	Object.defineProperty(event, "dataTransfer", {
		value: {
			setData: () => {},
			getData: () => "",
			effectAllowed: "",
			setDragImage: (element: HTMLElement, x: number, y: number) => dragImages.push({ element, x, y }),
		},
	});
	for (const [key, value] of Object.entries(modifiers)) {
		Object.defineProperty(event, key, { value });
	}
	await act(async () => {
		card.dispatchEvent(event);
		await Promise.resolve();
	});
	return dragImages;
};

const dispatchDragOver = async (target: HTMLElement) => {
	await act(async () => {
		target.dispatchEvent(new window.Event("dragover", { bubbles: true, cancelable: true }));
		await Promise.resolve();
	});
};

const dispatchDragEnd = async (card: HTMLElement) => {
	await act(async () => {
		card.dispatchEvent(new window.Event("dragend", { bubbles: true, cancelable: true }));
		await Promise.resolve();
	});
};

const getColumn = (container: HTMLElement, status: string): HTMLElement => {
	const heading = Array.from(container.querySelectorAll("h3")).find((element) => element.textContent === status);
	const column = heading?.closest("[role='group']");
	expect(column).toBeTruthy();
	return column as HTMLElement;
};

const cardIds = (column: HTMLElement) => Array.from(column.querySelectorAll('[draggable="true"]'),
	(card) => card.querySelector('.font-mono')?.textContent);

async function setColumnSort(column: HTMLElement, label: string) {
	const menu = column.querySelector<HTMLButtonElement>('button[aria-label="Column actions"]');
	expect(menu).not.toBeNull();
	await act(async () => menu?.click());
	await act(async () => findButton(column, label).click());
}

describe("Local column sorting", () => {
	const copy = boardCopyKeyOf("sample-copy-a", "backlog")!;
	const a = { ...buildTask("TASK-1", 2000), priority: "high" };
	const b = { ...buildTask("TASK-2", 1000), priority: "low" };
	const c = { ...buildTask("TASK-3", 1000), status: "In Progress", priority: "high" };

	it("does not write or reorder within the status, appends incoming cards in shared order, and permits moving out", async () => {
		const moved = { ...c, status: "To Do", ordinal: 3000 };
		const move = spyOn(apiClient, "moveTasks").mockResolvedValue({ success: true, tasks: [moved], changedTasks: [moved], failures: [] });
		const reorder = spyOn(apiClient, "reorderTask").mockResolvedValue({ success: true, task: { ...a, status: "In Progress" }, changedTasks: [] });
		const onTasksUpdated = mock((_updated: Task[]) => {});
		try {
			const container = renderBoard(() => {}, { tasks: [a, b, c], boardCopyKey: copy, onTasksUpdated });
			const target = getColumn(container, "To Do");
			expect(cardIds(target)).toEqual([b.id, a.id]);
			await setColumnSort(target, "Sort by Priority");
			expect(cardIds(target)).toEqual([a.id, b.id]);
			expect(move).not.toHaveBeenCalled();
			expect(reorder).not.toHaveBeenCalled();
			await act(async () => dispatchDrop(getCard(target, a.id), { "text/plain": b.id, "text/status": b.status }));
			expect(move).not.toHaveBeenCalled();
			expect(reorder).not.toHaveBeenCalled();
			await act(async () => dispatchDrop(getCard(target, a.id), { "text/plain": c.id, "text/status": c.status }));
			expect(move).toHaveBeenCalledTimes(1);
			expect(move).toHaveBeenCalledWith({ taskIds: [c.id], targetStatus: "To Do" });
			expect(reorder).not.toHaveBeenCalled();
			expect(onTasksUpdated).toHaveBeenCalledWith([moved], c);
			rerenderBoard(() => {}, { tasks: [a, b, moved], boardCopyKey: copy });
			// The tied high-priority cards retain their relative order from the server result.
			expect(cardIds(target)).toEqual([a.id, c.id, b.id]);
			await setColumnSort(target, "Manual order");
			expect(cardIds(target)).toEqual([b.id, a.id, c.id]);
			expect(move).toHaveBeenCalledTimes(1);
			expect(reorder).not.toHaveBeenCalled();
			await setColumnSort(target, "Sort by Priority");
			await act(async () => dispatchDrop(getColumn(container, "In Progress"), { "text/plain": a.id, "text/status": a.status }));
			expect(reorder).toHaveBeenCalledWith({ taskId: a.id, targetStatus: "In Progress", orderedTaskIds: [a.id] });
		} finally {
			move.mockRestore();
			reorder.mockRestore();
		}
	});

	it("selects a Shift range from the filtered visible order and preserves manual ties", async () => {
		const high = { ...buildTask("TASK-4", 500), priority: "high" };
		const filtered = { ...buildTask("TASK-5", 1), priority: "high" };
		const container = renderBoard(() => {}, { tasks: [a, b, high, filtered], visibleTasks: [a, b, high], boardCopyKey: copy });
		const target = getColumn(container, "To Do");
		await setColumnSort(target, "Sort by Priority");
		expect(cardIds(target)).toEqual([high.id, a.id, b.id]);
		await clickCard(getCard(target, high.id), { ctrlKey: true });
		await clickCard(getCard(target, a.id), { shiftKey: true });
		expect(selectedCardIds(container)).toEqual([high.id, a.id]);
	});

	it("sorts dates stably, putting tasks without a date last", async () => {
		const first = { ...a, createdDate: "2026-01-03", dueDate: "2026-02-01" };
		const tied = { ...b, createdDate: "2026-01-03", dueDate: "2026-02-01" };
		const older = { ...c, status: "To Do", ordinal: 3000, createdDate: "2026-01-01", dueDate: "2026-02-02" };
		const missing = { ...buildTask("TASK-4", 500), createdDate: "" };
		const container = renderBoard(() => {}, { tasks: [first, tied, older, missing], boardCopyKey: copy });
		const target = getColumn(container, "To Do");
		await setColumnSort(target, "Sort by Due Date");
		expect(cardIds(target)).toEqual([tied.id, first.id, older.id, missing.id]);
		await setColumnSort(target, "Sort by Creation Date (oldest first)");
		expect(cardIds(target)).toEqual([older.id, tied.id, first.id, missing.id]);
		await setColumnSort(target, "Sort by Creation Date (newest first)");
		expect(cardIds(target)).toEqual([tied.id, first.id, older.id, missing.id]);
		await act(async () => target.querySelector<HTMLButtonElement>('button[aria-label="Column actions"]')?.click());
		expect(target.querySelector('[role="menuitemradio"][aria-checked="true"]')?.textContent).toBe(
			"Sort by Creation Date (newest first)",
		);
	});

	it("restores sorts after a remount and isolates copies and browser storage profiles", async () => {
		const otherCopy = boardCopyKeyOf("sample-copy-b", "backlog")!;
		const otherDirectory = boardCopyKeyOf("sample-copy-a", "other-backlog")!;
		const options = { tasks: [a, b], boardCopyKey: copy };
		const container = renderBoard(() => {}, options);
		await setColumnSort(getColumn(container, "To Do"), "Sort by Priority");
		const profile = window.localStorage;
		expect(readColumnSorts(copy).get("To Do")).toBe("priority");
		for (const boardCopyKey of [otherCopy, otherDirectory, copy]) {
			rerenderBoard(() => {}, { ...options, boardCopyKey });
			expect(cardIds(getColumn(container, "To Do"))).toEqual(boardCopyKey === copy ? [a.id, b.id] : [b.id, a.id]);
		}
		act(() => activeRoot?.unmount());
		activeRoot = createRoot(container);
		rerenderBoard(() => {}, options);
		expect(cardIds(getColumn(container, "To Do"))).toEqual([a.id, b.id]);
		act(() => activeRoot?.unmount());
		const freshProfile = renderBoard(() => {}, options);
		expect(window.localStorage).not.toBe(profile);
		expect(cardIds(getColumn(freshProfile, "To Do"))).toEqual([b.id, a.id]);
		expect(readColumnSorts(copy).size).toBe(0);
	});
});

/** Milestone view renders one column per status per lane, so the column has to be found inside its lane. */
const getLaneColumn = (container: HTMLElement, laneLabel: string, status: string): HTMLElement => {
	const laneRoot = container.querySelector(`[role='group'][aria-label='${laneLabel}']`);
	expect(laneRoot).toBeTruthy();
	const column = Array.from((laneRoot as HTMLElement).querySelectorAll("h3"))
		.find((heading) => heading.textContent === status)
		?.closest("[role='group']");
	expect(column).toBeTruthy();
	return column as HTMLElement;
};

afterEach(() => {
	if (activeRoot) {
		act(() => {
			activeRoot?.unmount();
		});
		activeRoot = null;
	}
});

describe("Web board batch move", () => {
	it("adds a card to the selection on ctrl-click and removes it on a second ctrl-click", async () => {
		const container = renderBoard();

		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });
		expect(selectedCardIds(container)).toEqual(["TASK-1", "TASK-2"]);

		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		expect(selectedCardIds(container)).toEqual(["TASK-2"]);
	});

	it("selects the range between the anchor card and the shift-clicked card", async () => {
		const container = renderBoard();

		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-3"), { shiftKey: true });

		expect(selectedCardIds(container)).toEqual(["TASK-1", "TASK-2", "TASK-3"]);
	});

	it("marks a selected card with the teal selection ring", async () => {
		const container = renderBoard();

		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });

		// The accent token has a light and a dark value, so one class marks the card in both themes.
		const card = getCard(container, "TASK-1");
		expect(card.getAttribute("aria-selected")).toBe("true");
		expect(card.className).toContain("ring-accent-strong");
	});

	it("clears the selection on a click on empty board space", async () => {
		const container = renderBoard();

		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		expect(selectedCardIds(container)).toEqual(["TASK-1"]);

		const board = container.firstElementChild as HTMLElement;
		await act(async () => {
			board.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }));
			await Promise.resolve();
		});

		expect(selectedCardIds(container)).toEqual([]);
	});

	it("opens the task editor on a plain click", async () => {
		const opened: string[] = [];
		const container = renderBoard((task) => opened.push(task.id));

		await clickCard(getCard(container, "TASK-2"));

		expect(opened).toEqual(["TASK-2"]);
		expect(selectedCardIds(container)).toEqual([]);
	});

	it("clears the selection on Escape", async () => {
		const container = renderBoard();

		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		expect(selectedCardIds(container)).toEqual(["TASK-1"]);

		await act(async () => {
			document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
			await Promise.resolve();
		});

		expect(selectedCardIds(container)).toEqual([]);
	});

	it("moves the whole selection through the toolbar", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};

		try {
			const container = renderBoard();
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-3"), { ctrlKey: true });

			const select = container.querySelector("#batch-move-status") as HTMLElement;
			expect(select).toBeTruthy();
			await selectComboboxOption(select, "Done");

			await act(async () => {
				findButton(container, "Move").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
				await Promise.resolve();
			});

			expect(calls).toEqual([{ taskIds: ["TASK-1", "TASK-3"], targetStatus: "Done" }]);
			expect(selectedCardIds(container)).toEqual([]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("moves the whole selection when one selected card is dragged", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};

		try {
			const container = renderBoard();
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

			await act(async () => {
				dispatchDrop(getColumn(container, "In Progress"), { "text/plain": "TASK-1", "text/status": "To Do" });
				await Promise.resolve();
			});

			expect(calls).toEqual([{ taskIds: ["TASK-1", "TASK-2"], targetStatus: "In Progress" }]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("carries the milestone lane a batch is dropped into, exactly as a single-card drop does", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};

		try {
			const container = renderMilestoneBoard();
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

			await act(async () => {
				dispatchDrop(getLaneColumn(container, MILESTONE.title, "In Progress"), {
					"text/plain": "TASK-1",
					"text/status": "To Do",
				});
				await Promise.resolve();
			});

			expect(calls).toEqual([
				{ taskIds: ["TASK-1", "TASK-2"], targetStatus: "In Progress", targetMilestone: MILESTONE.title },
			]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("clears the milestone when a batch is dropped into the no-milestone lane", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};

		try {
			const container = renderMilestoneBoard();
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

			await act(async () => {
				dispatchDrop(getLaneColumn(container, "No milestone", "Done"), {
					"text/plain": "TASK-1",
					"text/status": "To Do",
				});
				await Promise.resolve();
			});

			expect(calls).toEqual([{ taskIds: ["TASK-1", "TASK-2"], targetStatus: "Done", targetMilestone: null }]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("leaves the milestone alone when the toolbar moves the selection", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};

		try {
			const container = renderMilestoneBoard();
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });

			const select = container.querySelector("#batch-move-status") as HTMLElement;
			await selectComboboxOption(select, "Done");
			await act(async () => {
				findButton(container, "Move").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
				await Promise.resolve();
			});

			expect(calls).toEqual([{ taskIds: ["TASK-1"], targetStatus: "Done" }]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	// A range only ever adds to the selection, so a second shift-click reaches the same union whether
	// it extends from the first anchor or from the card just clicked. This pins that down so a later
	// change to replacing selections has to decide the anchor question deliberately.
	it("reaches the same selection from two shift-clicks in a row", async () => {
		const container = renderBoard();

		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-1"), { shiftKey: true });
		await clickCard(getCard(container, "TASK-3"), { shiftKey: true });

		expect(selectedCardIds(container)).toEqual(["TASK-1", "TASK-2", "TASK-3"]);
	});

	// Releasing a card where it was picked up used to move the whole selection anyway, and the
	// refresh that followed rebuilt every board resource, which reads as a full page reload.
	it("does nothing when the selection is dropped back where it already is", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};
		let refreshes = 0;

		try {
			const container = renderBoard(() => {}, { onRefreshData: async () => void refreshes++ });
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });
			const locationBefore = window.location.href;

			await act(async () => {
				dispatchDrop(getColumn(container, "To Do"), { "text/plain": "TASK-1", "text/status": "To Do" });
				await Promise.resolve();
			});

			expect(calls).toEqual([]);
			expect(refreshes).toBe(0);
			expect(window.location.href).toBe(locationBefore);
			// The drop changed nothing, so the selection is still there to drag somewhere else.
			expect(selectedCardIds(container)).toEqual(["TASK-1", "TASK-2"]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("skips read-only cross-branch cards in a shift-range", async () => {
		const container = renderBoard(() => {}, {
			tasks: [TASKS[0] as Task, { ...TASKS[1], branch: "feature-x" } as Task, TASKS[2] as Task],
		});
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-3"), { shiftKey: true });

		expect(selectedCardIds(container)).toEqual(["TASK-1", "TASK-3"]);
	});

	it("prunes the selection to the cards a filter leaves visible", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};

		try {
			const tasks = [
				TASKS[0] as Task,
				{ ...TASKS[1], priority: "high" } as Task,
				{ ...TASKS[2], priority: "high" } as Task,
			];
			const container = renderBoard(() => {}, { tasks });
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-3"), { ctrlKey: true });

			// A priority filter hides TASK-1, so it must drop out of the selection instead of riding
			// along invisibly in the next batch move.
			rerenderBoard(() => {}, { tasks, visibleTasks: tasks.filter((task) => task.priority === "high") });
			expect(selectedCardIds(container).sort()).toEqual(["TASK-2", "TASK-3"]);

			await act(async () => {
				dispatchDrop(getColumn(container, "Done"), { "text/plain": "TASK-2", "text/status": "To Do" });
				await Promise.resolve();
			});

			expect(calls).toHaveLength(1);
			expect(calls[0]?.taskIds.sort()).toEqual(["TASK-2", "TASK-3"]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("keeps a single card lifted and released in place a pure no-op", async () => {
		const originalReorderTask = apiClient.reorderTask.bind(apiClient);
		const calls: unknown[] = [];
		apiClient.reorderTask = async (payload) => {
			calls.push(payload);
			return { success: true, task: TASKS[0] as Task, changedTasks: [] };
		};

		try {
			const container = renderBoard();
			const card = getCard(container, "TASK-1");
			await dispatchDragStart(card);
			// Releasing over the lifted card itself must not read as "append to the end".
			await dispatchDragOver(card);
			await act(async () => {
				dispatchDrop(card, { "text/plain": "TASK-1", "text/status": "To Do" });
				await Promise.resolve();
			});

			expect(calls).toEqual([]);
		} finally {
			apiClient.reorderTask = originalReorderTask;
		}
	});

	it("appends on the bottom gap even if the last dragover was over a card", async () => {
		const originalReorderTask = apiClient.reorderTask.bind(apiClient);
		const calls: Array<{ taskId: string; orderedTaskIds?: string[] }> = [];
		apiClient.reorderTask = async (payload) => {
			calls.push(payload);
			return { success: true, task: TASKS[0] as Task, changedTasks: [] };
		};

		try {
			const container = renderBoard();
			await dispatchDragStart(getCard(container, "TASK-1"));
			await dispatchDragOver(getCard(container, "TASK-2"));
			expect(container.querySelector("[data-drop-indicator]")).not.toBeNull();
			await act(async () => {
				dispatchDrop(getColumn(container, "To Do"), { "text/plain": "TASK-1", "text/status": "To Do" });
				await Promise.resolve();
			});

			expect(calls).toHaveLength(1);
			expect(calls[0]?.orderedTaskIds).toEqual(["TASK-2", "TASK-3", "TASK-1"]);
		} finally {
			apiClient.reorderTask = originalReorderTask;
		}
	});

	it("accepts a drop on the body of either a shorter or empty column", async () => {
		const originalReorderTask = apiClient.reorderTask.bind(apiClient);
		const calls: Parameters<typeof apiClient.reorderTask>[0][] = [];
		apiClient.reorderTask = async (payload) => {
			calls.push(payload);
			return { success: true, task: { ...(TASKS[0] as Task), status: payload.targetStatus }, changedTasks: [] };
		};

		try {
			const tasks = [...TASKS, { ...buildTask("TASK-4", 1000), status: "In Progress" }];
			const container = renderBoard(() => {}, { tasks });
			await dispatchDragStart(getCard(container, "TASK-1"));
			for (const target of ["In Progress", "Done"]) {
				const column = getColumn(container, target);
				await act(async () => column.dispatchEvent(new window.Event("dragenter", { bubbles: true, cancelable: true })));
				const gap = column.querySelector<HTMLElement>(".border-dashed");
				if (!gap) throw new Error("Missing dashed drop target");
				await dispatchDragOver(gap);
				await act(async () => dispatchDrop(gap, { "text/plain": "TASK-1", "text/status": "To Do" }));
			}
			expect(calls).toEqual([
				{ taskId: "TASK-1", targetStatus: "In Progress", orderedTaskIds: ["TASK-4", "TASK-1"] },
				{ taskId: "TASK-1", targetStatus: "Done", orderedTaskIds: ["TASK-1"] },
			]);
		} finally {
			apiClient.reorderTask = originalReorderTask;
		}
	});

	it("keeps an in-place release inside a milestone lane a pure no-op", async () => {
		const originalReorderTask = apiClient.reorderTask.bind(apiClient);
		const calls: unknown[] = [];
		apiClient.reorderTask = async (payload) => {
			calls.push(payload);
			return { success: true, task: TASKS[0] as Task, changedTasks: [] };
		};

		try {
			const container = renderMilestoneBoard([
				TASKS[0] as Task,
				{ ...TASKS[1], milestone: MILESTONE.title } as Task,
				{ ...TASKS[2], milestone: MILESTONE.title } as Task,
			]);
			const card = getCard(container, "TASK-2");
			await dispatchDragStart(card);
			await dispatchDragOver(card);
			await act(async () => {
				dispatchDrop(card, {
					"text/plain": "TASK-2",
					"text/status": "To Do",
				});
				await Promise.resolve();
			});

			expect(calls).toEqual([]);
		} finally {
			apiClient.reorderTask = originalReorderTask;
		}
	});

	it("does nothing when the toolbar moves the selection to the status it already has", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};

		try {
			const container = renderBoard();
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });

			const select = container.querySelector("#batch-move-status") as HTMLElement;
			await selectComboboxOption(select, "To Do");
			await act(async () => {
				findButton(container, "Move").dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
				await Promise.resolve();
			});

			expect(calls).toEqual([]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("feeds a completed batch move through the board store rather than reloading the board", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const moved: Task[] = [
			{ ...TASKS[0], status: "Done" } as Task,
			{ ...TASKS[1], status: "Done" } as Task,
		];
		apiClient.moveTasks = async () => ({ success: true, tasks: moved, changedTasks: moved, failures: [] });
		const updates: Array<{ tasks: Task[]; requestTask: Task }> = [];
		let refreshes = 0;

		try {
			const container = renderBoard(() => {}, {
				onTasksUpdated: (tasks, requestTask) => updates.push({ tasks, requestTask }),
				onRefreshData: async () => void refreshes++,
			});
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

			await act(async () => {
				dispatchDrop(getColumn(container, "Done"), { "text/plain": "TASK-1", "text/status": "To Do" });
				await Promise.resolve();
			});

			expect(updates).toHaveLength(1);
			expect(updates[0]?.tasks).toEqual(moved);
			// The board matches the request task by identity, so it has to be the rendered object.
			expect(updates[0]?.requestTask).toBe(TASKS[0] as Task);
			expect(refreshes).toBe(0);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("drops a lane's cards from the selection when the lane collapses", async () => {
		const container = renderMilestoneBoard([
			TASKS[0] as Task,
			{ ...TASKS[1], milestone: MILESTONE.title } as Task,
			{ ...TASKS[2], milestone: MILESTONE.title } as Task,
		]);
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-3"), { ctrlKey: true });
		expect(container.textContent).toContain("2 selected");

		// Collapsing the milestone lane hides TASK-3, so it must not ride along in the next move.
		const laneHeader = Array.from(container.querySelectorAll("button")).find((button) =>
			button.textContent?.includes(MILESTONE.title),
		) as HTMLButtonElement;
		expect(laneHeader).toBeTruthy();
		await act(async () => {
			laneHeader.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
			await Promise.resolve();
		});

		expect(container.textContent).toContain("1 selected");
		expect(selectedCardIds(container)).toEqual(["TASK-1"]);
	});

	it("removes cards hidden by the completed group from a batch, keeping unassigned work visible", async () => {
		const container = renderMilestoneBoard([
			{ ...buildTask("TASK-1", 1), status: "Done" },
			{ ...buildTask("TASK-2", 2), status: "Done", milestone: MILESTONE.id },
		]);
		const toggle = (label: string) => {
			const header = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).find(
				(button) => button.textContent?.startsWith(label),
			);
			if (!header) throw new Error(`Missing toggle: ${label}`);
			act(() => header.click());
		};
		toggle("Completed milestones");
		toggle(MILESTONE.title);
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });
		expect(container.textContent).toContain("2 selected");
		toggle("Completed milestones");
		expect(container.textContent).toContain("1 selected");
		expect(selectedCardIds(container)).toEqual(["TASK-1"]);
	});

	it("hides the insertion indicator during a batch drag", async () => {
		const container = renderBoard();
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

		await dispatchDragStart(getCard(container, "TASK-1"));
		await dispatchDragOver(getCard(container, "TASK-3"));

		// A batch drop does not honor a card-level position, so no indicator may promise one.
		expect(container.querySelector("[data-drop-indicator]")).toBeNull();
	});

	it("still shows the insertion indicator during a single-card drag", async () => {
		const container = renderBoard();

		await dispatchDragStart(getCard(container, "TASK-1"));
		await dispatchDragOver(getCard(container, "TASK-3"));

		expect(container.querySelector("[data-drop-indicator]")).not.toBeNull();
	});

	it("sends the batch in board order, not click order", async () => {
		const originalMoveTasks = apiClient.moveTasks.bind(apiClient);
		const calls: MoveTasksPayload[] = [];
		apiClient.moveTasks = async (payload) => {
			calls.push(payload);
			return { success: true, tasks: [], changedTasks: [], failures: [] };
		};

		try {
			const container = renderBoard();
			// Click the lower card first: the request must still read top-to-bottom.
			await clickCard(getCard(container, "TASK-3"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });

			await act(async () => {
				dispatchDrop(getColumn(container, "Done"), { "text/plain": "TASK-1", "text/status": "To Do" });
				await Promise.resolve();
			});

			expect(calls).toHaveLength(1);
			expect(calls[0]?.taskIds).toEqual(["TASK-1", "TASK-3"]);
		} finally {
			apiClient.moveTasks = originalMoveTasks;
		}
	});

	it("shows the whole selection in the drag image", async () => {
		const container = renderBoard();
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

		const dragImages = await dispatchDragStart(getCard(container, "TASK-1"));

		expect(dragImages).toHaveLength(1);
		const ghost = dragImages[0]?.element as HTMLElement;
		// One card stacked behind a copy of the dragged card, plus the count of both.
		expect(ghost.children).toHaveLength(3);
		expect(ghost.lastElementChild?.textContent).toBe("2");
		expect(ghost.textContent).toContain("TASK-1");
	});

	it("counts every selected card in the drag image badge", async () => {
		const container = renderBoard();
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-3"), { ctrlKey: true });

		const dragImages = await dispatchDragStart(getCard(container, "TASK-2"));

		expect(dragImages).toHaveLength(1);
		const ghost = dragImages[0]?.element as HTMLElement;
		// Two cards stacked behind a copy of the dragged card, plus the count of all three.
		expect(ghost.children).toHaveLength(4);
		expect(ghost.lastElementChild?.textContent).toBe("3");
	});

	it("pulls a modifier-press-dragged card into the selection so the badge matches the drop", async () => {
		const container = renderBoard();
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

		// A ctrl/cmd press that turns straight into a drag never completes the click, so the third
		// card would otherwise be missing from both the badge and the move.
		const dragImages = await dispatchDragStart(getCard(container, "TASK-3"), { metaKey: true });

		expect(dragImages).toHaveLength(1);
		expect((dragImages[0]?.element as HTMLElement).lastElementChild?.textContent).toBe("3");
		expect(selectedCardIds(container).sort()).toEqual(["TASK-1", "TASK-2", "TASK-3"]);
	});

	it("shows the dragging treatment on every selected card during a selection drag", async () => {
		const container = renderBoard();
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

		await dispatchDragStart(getCard(container, "TASK-1"));

		// The companion carries the grabbed card's dragging treatment; unselected cards stay inert.
		expect(getCard(container, "TASK-2").className).toContain("opacity-50");
		expect(getCard(container, "TASK-3").className).not.toContain("opacity-50");

		await dispatchDragEnd(getCard(container, "TASK-1"));
		expect(getCard(container, "TASK-1").className).not.toContain("opacity-50");
		expect(getCard(container, "TASK-2").className).not.toContain("opacity-50");
	});

	it("leaves the drag image alone when a single card is dragged", async () => {
		const container = renderBoard();
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });

		expect(await dispatchDragStart(getCard(container, "TASK-1"))).toEqual([]);
	});

	it("leaves the drag image and selection alone on an unmodified drag of an unselected card", async () => {
		const container = renderBoard();
		await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
		await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

		expect(await dispatchDragStart(getCard(container, "TASK-3"))).toEqual([]);
		expect(selectedCardIds(container).sort()).toEqual(["TASK-1", "TASK-2"]);
	});

	it("reports the tasks that failed to move", async () => {
		const saved = { ...buildTask("TASK-1", 1000), status: "Done" };
		const move = spyOn(apiClient, "moveTasks").mockResolvedValue({
			success: false,
			tasks: [saved],
			changedTasks: [saved],
			failures: [{ taskId: "TASK-2", reason: "Not saved: synthetic write refusal." }],
		});
		const applied: Task[][] = [];

		try {
			const container = renderBoard(undefined, { onTasksUpdated: (tasks) => { applied.push(tasks); } });
			await clickCard(getCard(container, "TASK-1"), { ctrlKey: true });
			await clickCard(getCard(container, "TASK-2"), { ctrlKey: true });

			await act(async () => {
				dispatchDrop(getColumn(container, "Done"), { "text/plain": "TASK-1", "text/status": "To Do" });
				await Promise.resolve();
			});

			expect(container.textContent).toContain("TASK-2");
			expect(container.textContent).toContain("Could not move 1 of 2 tasks");
			expect(applied).toEqual([[saved]]);
			expect(move).toHaveBeenCalledTimes(1);
		} finally {
			move.mockRestore();
		}
	});

	it("does not retry a move, reorder, or functional summary when the response is lost", async () => {
		const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Synthetic lost response"));
		try {
			await expect(apiClient.moveTasks({ taskIds: ["TASK-1"], targetStatus: "Done" })).rejects.toThrow("lost response");
			await expect(apiClient.reorderTask({ taskId: "TASK-1", targetStatus: "Done", orderedTaskIds: ["TASK-1"] })).rejects.toThrow("lost response");
			await expect(apiClient.updateTask("TASK-1", { functionalSummary: "Recorded once." })).rejects.toThrow("lost response");
			expect(fetch).toHaveBeenCalledTimes(3);
		} finally {
			fetch.mockRestore();
		}
	});

	it("separates a neighbor's order write failure from the count of requested moves", async () => {
		const source = buildTask("TASK-1", 1000);
		const neighbor = { ...buildTask("TASK-2", 2000), status: "Done", ordinal: undefined };
		const saved = { ...source, status: "Done", ordinal: 2000 };
		const move = spyOn(apiClient, "moveTasks").mockResolvedValue({
			success: false,
			tasks: [saved],
			changedTasks: [saved],
			failures: [{ taskId: neighbor.id, reason: "Synthetic order write refusal." }],
		});
		const applied: Task[][] = [];
		try {
			const container = renderBoard(undefined, {
				tasks: [source, neighbor],
				boardCopyKey: boardCopyKeyOf("sample-neighbor", "backlog"),
				onTasksUpdated: (tasks) => { applied.push(tasks); },
			});
			const target = getColumn(container, "Done");
			await setColumnSort(target, "Sort by Priority");
			await act(async () => dispatchDrop(target, { "text/plain": source.id, "text/status": source.status }));
			expect(container.textContent).not.toContain("Could not move 1 of 1 tasks");
			expect(container.textContent).toContain("Could not update the order of other cards: TASK-2: Synthetic order write refusal.");
			expect(applied).toEqual([[saved]]);
			expect(move).toHaveBeenCalledTimes(1);
			expect(move).toHaveBeenCalledWith({ taskIds: [source.id], targetStatus: "Done" });
		} finally {
			move.mockRestore();
		}
	});
});

describe("Web board status groups", () => {
	const drafting: BoardStatusGroup = {
		title: "Drafting",
		stages: [
			{ status: "Writing", title: "First draft" },
			{ status: "Editing", title: "Copy edit" },
		],
	};
	const approval: BoardStatusGroup = {
		title: "Approval",
		stages: [
			{ status: "Review", title: "Peer check" },
			{ status: "Sign-off", title: "Final check" },
		],
	};
	// Nonadjacent statuses; Drafting is placed at Editing, but Writing is displayed first inside it.
	const statuses = ["Queue", "Editing", "Review", "Writing", "Sign-off", "Published"];
	const tasks = statuses.map((status, index) => ({ ...buildTask(`SAMPLE-${index + 1}`, 1000), status }));
	const board = { statuses, tasks, boardStatusGroups: [approval, drafting] };
	const getGroup = (scope: HTMLElement, label: string) => {
		const group = Array.from(scope.querySelectorAll<HTMLElement>('[role="group"][aria-label]')).find(
			(node) => node.getAttribute("aria-label") === label,
		);
		if (!group) throw new Error(`Missing group ${label}`);
		return group;
	};
	const groupButton = (scope: HTMLElement, label: string): HTMLButtonElement => {
		const button = Array.from(scope.querySelectorAll("button")).find(node => node.getAttribute("aria-label") === label);
		if (!button) throw new Error(`Missing group action ${label}`);
		return button;
	};
	const clickGroupAction = (scope: HTMLElement, label: string) => act(() => groupButton(scope, label).click());
	const openGroup = (scope: HTMLElement, title: string) => clickGroupAction(getGroup(scope, title), `Show stages in ${title}`);
	const toggleStage = (scope: HTMLElement, title: string) => clickGroupAction(scope, `Show only ${title}`);
	const groupCount = (scope: HTMLElement) => scope.querySelector(":scope > header > span")?.textContent;
	const headings = (scope: HTMLElement) => Array.from(scope.querySelectorAll("h3"), (heading) => heading.textContent);

	it("places groups by workflow order, leaves ordinary columns flat, and does not duplicate cards", () => {
		const container = renderBoard(() => {}, { statuses, tasks });
		expect(headings(container)).toEqual(statuses);

		rerenderBoard(() => {}, board);
		const group = getGroup(container, drafting.title);
		const toggle = groupButton(group, "Show stages in Drafting");
		expect(headings(container)).toEqual(["Queue", "Drafting", "Approval", "Published"]);
		expect(groupCount(group)).toBe("2");
		expect(group.contains(getCard(container, "SAMPLE-4"))).toBe(true);
		expect(group.contains(getCard(container, "SAMPLE-2"))).toBe(true);
		expect(group.querySelector('[aria-label="Column actions"]')).toBeNull();
		expect(toggle.getAttribute("aria-expanded")).toBe("false");
		expect(toggle.title).toBe("Show stages in Drafting");
		expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(tasks.length);
		openGroup(container, drafting.title);
		openGroup(container, approval.title);
		expect(toggle.getAttribute("aria-expanded")).toBe("true");
		expect(toggle.title).toBe("Hide stages in Drafting");
		expect(groupCount(group)).toBe("2");
		expect(headings(container)).toEqual([
			"Queue", "Drafting", "First draft", "Copy edit", "Approval", "Peer check", "Final check", "Published",
		]);
		expect(getColumn(container, "First draft").contains(getCard(container, "SAMPLE-4"))).toBe(true);
		expect(getColumn(container, "Copy edit").contains(getCard(container, "SAMPLE-2"))).toBe(true);
		expect(getColumn(container, "Queue").contains(getCard(container, "SAMPLE-1"))).toBe(true);
		expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(tasks.length);

		rerenderBoard(() => {}, { ...board, boardStatusGroups: [] });
		expect(headings(container)).toEqual(statuses);
	});

	it("clears a removed focused stage without clearing focus in other groups", () => {
		const container = renderBoard(() => {}, board);
		openGroup(container, drafting.title);
		openGroup(container, approval.title);
		toggleStage(getGroup(container, drafting.title), "First draft");
		toggleStage(getGroup(container, approval.title), "Final check");
		const revised = { ...drafting, stages: [{ status: "Queue", title: "Intake" }, drafting.stages[1]!] };
		rerenderBoard(() => {}, { ...board, boardStatusGroups: [revised, approval] });
		expect(headings(getGroup(container, drafting.title))).toEqual(["Drafting", "Intake", "Copy edit"]);
		expect(headings(getGroup(container, approval.title))).toEqual(["Approval", "Final check"]);
		rerenderBoard(() => {}, board);
		expect(headings(getGroup(container, drafting.title))).toEqual(["Drafting", "First draft", "Copy edit"]);
	});

	it("isolates focus by group and lane, leaves counts and requests unchanged, and resets on remount", () => {
		const fetch = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Changing focus must not send requests"));
		try {
			const releaseTasks = tasks.map((task, index) => ({ ...task, id: `RELEASE-${index + 1}`, milestone: MILESTONE.id }));
			const options: BoardTestOptions = {
				...board,
				laneMode: "milestone",
				milestoneEntities: [MILESTONE],
				tasks: [...tasks, ...releaseTasks],
			// A global filter removed the release lane's Writing card, but not the ordinary lane's.
			visibleTasks: [...tasks, ...releaseTasks.filter((task) => task.status !== "Writing")],
			};
			const container = renderBoard(() => {}, options);
			const mainLane = getGroup(container, "No milestone");
			const releaseLane = getGroup(container, MILESTONE.title);
			const mainDrafting = getGroup(mainLane, drafting.title);
			const mainApproval = getGroup(mainLane, approval.title);
			const releaseDrafting = getGroup(releaseLane, drafting.title);
			const untouchedQueue = getColumn(mainLane, "Queue").textContent;

			openGroup(mainLane, drafting.title);
			openGroup(mainLane, approval.title);
			expect(headings(releaseDrafting)).toEqual(["Drafting"]);
			openGroup(releaseLane, drafting.title);
			expect(groupCount(mainDrafting)).toBe("2");
			expect(groupCount(releaseDrafting)).toBe("1");
			const filter = groupButton(mainDrafting, "Show only First draft");
			expect(filter.getAttribute("aria-pressed")).toBe("false");
			expect(filter.title).toBe("Show only First draft");
			toggleStage(mainDrafting, "First draft");
			toggleStage(mainApproval, "Final check");
			expect(filter.getAttribute("aria-pressed")).toBe("true");
			expect(filter.title).toBe("Clear stage filter in Drafting");
			expect(groupCount(mainDrafting)).toBe("2");
			expect(headings(mainDrafting)).toEqual(["Drafting", "First draft"]);
			expect(headings(mainApproval)).toEqual(["Approval", "Final check"]);
			expect(headings(releaseDrafting)).toEqual(["Drafting", "First draft", "Copy edit"]);
			expect(getColumn(releaseDrafting, "First draft").querySelector('[draggable="true"]')).toBeNull();
			const untouchedApproval = mainApproval.textContent;
			clickGroupAction(mainDrafting, "Clear stage filter in Drafting");
			expect(headings(mainDrafting)).toEqual(["Drafting", "First draft", "Copy edit"]);
			expect(mainApproval.textContent).toBe(untouchedApproval);
			expect(getColumn(mainLane, "Queue").textContent).toBe(untouchedQueue);
			toggleStage(mainDrafting, "First draft");
			clickGroupAction(mainDrafting, "Hide stages in Drafting");
			expect(headings(mainDrafting)).toEqual(["Drafting"]);
			expect(mainDrafting.contains(getCard(mainLane, "SAMPLE-2"))).toBe(true);
			openGroup(mainLane, drafting.title);
			expect(headings(mainDrafting)).toEqual(["Drafting", "First draft", "Copy edit"]);

			act(() => activeRoot?.unmount());
			activeRoot = createRoot(container);
			rerenderBoard(() => {}, options);
			expect(headings(getGroup(getGroup(container, "No milestone"), approval.title))).toEqual(["Approval"]);
			expect(fetch).not.toHaveBeenCalled();
		} finally {
			fetch.mockRestore();
		}
	});

	it("writes only on a real drop target and uses the child's status from body to header", async () => {
		const source = tasks[0]!;
		const reorder = spyOn(apiClient, "reorderTask").mockImplementation(async ({ targetStatus }) => {
			const task = { ...source, status: targetStatus };
			return { success: true, task, changedTasks: [task] };
		});
		try {
			const options = {
				...board,
				tasks: [source, tasks[3]!],
				onTasksUpdated: ([moved]: Task[]) => rerenderBoard(() => {}, { ...options, tasks: [moved!, tasks[3]!] }),
			};
			const container = renderBoard(() => {}, options);
			const group = getGroup(container, drafting.title);
			const parentButton = groupButton(group, "Show stages in Drafting");
			const drop = (target: HTMLElement, status: string) =>
				act(async () => dispatchDrop(target, { "text/plain": source.id, "text/status": status }));
			await drop(getCard(group, "SAMPLE-4"), "Queue");
			expect(reorder).not.toHaveBeenCalled();
			openGroup(container, drafting.title);
			for (const target of [parentButton, parentButton.parentElement!, group.lastElementChild as HTMLElement, container]) {
				await drop(target, "Queue");
			}
			expect(reorder).not.toHaveBeenCalled();

			const edit = getColumn(group, "Copy edit");
			await drop(edit, "Queue");
			expect(reorder).toHaveBeenNthCalledWith(1, {
				taskId: source.id, targetStatus: "Editing", orderedTaskIds: [source.id],
			});
			expect(edit.contains(getCard(container, source.id))).toBe(true);

			const draft = getColumn(group, "First draft");
			await drop(groupButton(draft, "Show only First draft"), "Editing");
			expect(reorder).toHaveBeenNthCalledWith(2, {
				taskId: source.id, targetStatus: "Writing", orderedTaskIds: ["SAMPLE-4", source.id],
			});
			expect(draft.contains(getCard(container, source.id))).toBe(true);
			expect(container.querySelectorAll('[draggable="true"]')).toHaveLength(2);
		} finally {
			reorder.mockRestore();
		}
	});

	it("reveals empty groups for drag, but keeps only the focused empty stage until reset", async () => {
		const source = tasks[3]!;
		const options = { ...board, tasks: [source], hideEmptyColumns: true };
		const reorder = spyOn(apiClient, "reorderTask").mockImplementation(async ({ targetStatus }) => {
			const task = { ...source, status: targetStatus };
			return { success: true, task, changedTasks: [task] };
		});
		const props: BoardTestOptions = {
			...options,
			onTasksUpdated: (moved) => rerenderBoard(() => {}, { ...props, tasks: moved }),
		};
		try {
			const container = renderBoard(() => {}, props);
			const group = getGroup(container, drafting.title);
			expect(headings(container)).toEqual(["Drafting"]);
			openGroup(container, drafting.title);
			toggleStage(group, "First draft");
			const card = getCard(container, source.id);
			await dispatchDragStart(card);
			// Queue behind Board's deferred drag reveal. Bun.sleep(0) can resume before that timer.
			await act(async () => {
				await new Promise<void>((resolve) => setTimeout(resolve, 0));
			});
			expect(headings(getGroup(container, approval.title))).toEqual(["Approval"]);
			expect(headings(group)).toEqual(["Drafting", "First draft"]);

			await act(async () => dispatchDrop(getColumn(container, "Published"), {
				"text/plain": source.id, "text/status": "Writing",
			}));
			expect(headings(container)).toEqual(["Drafting", "First draft", "Published"]);
			expect(getColumn(group, "First draft").querySelector('[draggable="true"]')).toBeNull();
			expect(groupCount(group)).toBe("0");
			clickGroupAction(group, "Clear stage filter in Drafting");
			expect(headings(container)).toEqual(["Published"]);
		} finally {
			reorder.mockRestore();
		}
	});

	it("drops a hidden card from the next batch but moves the visible cards to the child's real status", async () => {
		const move = spyOn(apiClient, "moveTasks").mockResolvedValue({ success: true, tasks: [], changedTasks: [], failures: [] });
		try {
			const container = renderBoard(() => {}, board);
			openGroup(container, drafting.title);
			openGroup(container, approval.title);
			for (const id of ["SAMPLE-4", "SAMPLE-2", "SAMPLE-1"]) await clickCard(getCard(container, id), { ctrlKey: true });
			toggleStage(getGroup(container, drafting.title), "First draft");
			expect(selectedCardIds(container)).toEqual(["SAMPLE-1", "SAMPLE-4"]);
			await act(async () => dispatchDrop(getColumn(container, "Peer check"), {
				"text/plain": "SAMPLE-4", "text/status": "Writing",
			}));
			expect(move).toHaveBeenCalledWith({ taskIds: ["SAMPLE-1", "SAMPLE-4"], targetStatus: "Review" });
		} finally {
			move.mockRestore();
		}
	});

	it("uses the child's real status for quick-add and column sorting", async () => {
		const oldest = { ...tasks[3]!, priority: "low" };
		const highPriority = { ...buildTask("SAMPLE-7", 2000), status: "Writing", priority: "high" };
		const checkLow = { ...buildTask("SAMPLE-8", 1000), status: "Review", priority: "low" };
		const checkHigh = { ...buildTask("SAMPLE-9", 2000), status: "Review", priority: "high" };
		const boardCopyKey = boardCopyKeyOf("sample-copy", "backlog")!;
		const create = spyOn(apiClient, "createTask").mockResolvedValue(highPriority);
		const reorder = spyOn(apiClient, "reorderTask").mockResolvedValue({ success: true, task: highPriority, changedTasks: [] });
		try {
			const container = renderBoard(() => {}, { ...board, tasks: [oldest, highPriority, checkLow, checkHigh], boardCopyKey });
			openGroup(container, drafting.title);
			openGroup(container, approval.title);
			const column = getColumn(container, "First draft");
			await setColumnSort(column, "Sort by Priority");
			expect(reorder).not.toHaveBeenCalled();
			expect(cardIds(column)).toEqual([highPriority.id, oldest.id]);
			expect(cardIds(getColumn(container, "Peer check"))).toEqual([checkLow.id, checkHigh.id]);
			expect([...readColumnSorts(boardCopyKey)]).toEqual([["Writing", "priority"]]);

			await act(async () => findButton(column, "Add task").click());
			const composer = column.querySelector("textarea")!;
			await act(async () => setNativeInputValue(composer, "New synthetic card"));
			await act(async () => composer.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
			expect(create).toHaveBeenCalledWith(expect.objectContaining({ title: "New synthetic card", status: "Writing" }));
		} finally {
			create.mockRestore();
			reorder.mockRestore();
		}
	});
});
