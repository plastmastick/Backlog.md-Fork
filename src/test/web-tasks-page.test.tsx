import { taskRow } from "../server/task-rows.ts";
import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { BrowserRouter, Route, Routes } from "react-router-dom";
import { withReadiness } from "../core/task-detail.ts";
import type { BacklogConfig, Milestone, Task } from "../types/index.ts";
import { TASK_ROLE_FIELDS } from "../utils/task-roles.ts";
import MilestonesPage from "../web/components/MilestonesPage.tsx";
import TasksPage from "../web/components/TasksPage.tsx";
import { AddressBarLocationProvider } from "../web/contexts/AddressBarLocationContext.tsx";
import { BrowserAccessProvider } from "../web/contexts/BrowserAccessContext.tsx";
import { I18nProvider, useI18n } from "../web/contexts/I18nContext.tsx";
import { ProjectProvider } from "../web/contexts/ProjectContext.tsx";
import { apiClient } from "../web/lib/api.ts";
import type { TaskLayout } from "../web/lib/task-view.ts";
import { pinTimeZone } from "./pin-timezone.ts";
import {
	comboboxValue,
	findCombobox,
	readComboboxChoices,
	selectComboboxOption,
	setNativeInputValue,
} from "./react-dom-input.ts";
import { ORDER_FIXTURE_PRIORITIES, ORDER_FIXTURE_TASKS } from "./task-list-order-fixture.ts";

const STATUSES = ["To Do", "In Progress", "Done"];
const boardConfig = { projectName: "Example board", statuses: STATUSES, labels: [], dateFormat: "yyyy-mm-dd" };
const TYPES = ["Bug", "Docs", "Enhancement"];
const MILESTONES: Milestone[] = [
	{ id: "m-1", title: "Release 1", description: "", rawContent: "" },
	{ id: "m-2", title: "Release 2", description: "", rawContent: "" },
];

const createTask = (overrides: Partial<Task>): Task => ({
	id: "task-1",
	title: "Task",
	status: "To Do",
	assignee: [],
	labels: [],
	dependencies: [],
	createdDate: "2026-01-01",
	...overrides,
});

// Every filter keeps a different set of these tasks, so a filter one layout ignores changes what it shows.
const TASKS: Task[] = [
	createTask({
		id: "task-101",
		title: "Fix login bug",
		assignee: ["alice"],
		labels: ["bug"],
		milestone: "m-1",
		priority: "high",
		type: "Bug",
	}),
	createTask({
		id: "task-102",
		title: "Write docs",
		status: "In Progress",
		assignee: ["bob"],
		labels: ["docs"],
		milestone: "m-2",
		priority: "medium",
		type: "Docs",
	}),
	createTask({
		id: "task-103",
		title: "Improve board",
		status: "In Progress",
		assignee: ["alice"],
		labels: ["enhancement"],
		milestone: "m-1",
		priority: "low",
		type: "Enhancement",
	}),
	createTask({ id: "task-104", title: "Triage unassigned issue", status: "Done", labels: ["bug"], priority: "medium" }),
];

interface PageOptions {
	language?: "en" | "ru";
	switchLanguage?: boolean;
	tasks?: Task[];
	statuses?: string[];
	priorities?: string[];
	availableLabels?: string[];
	types?: string[];
	isLoading?: boolean;
	loadError?: Error;
	config?: BacklogConfig;
	scope?: "workspace" | "export";
	background?: string;
	dateFormat?: string;
	onRefreshData?: () => Promise<void>;
	onTasksUpdated?: (tasks: Task[], requestTask: Task) => void;
	onOpenTask?: (task: Task) => void;
}

let activeRoot: Root | null = null;

function SetRussian() {
	const { setPreference } = useI18n();
	return <button type="button" onClick={() => setPreference("ru")}>Switch to RU</button>;
}

const renderPage = (path: string, options: PageOptions = {}): HTMLElement => {
	const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
		url: `http://localhost${path}`,
	});
	Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	globalThis.window = dom.window as unknown as Window & typeof globalThis;
	globalThis.document = dom.window.document as unknown as Document;
	globalThis.navigator = dom.window.navigator as unknown as Navigator;
	globalThis.localStorage = dom.window.localStorage as unknown as Storage;

	const container = document.getElementById("root") as HTMLElement;
	activeRoot = createRoot(container);
	renderTaskRoutes(options);
	return container;
};

const renderTaskRoutes = (options: PageOptions) => {
	const page = (layout: TaskLayout) => (
		<TasksPage
			layout={layout}
			tasks={options.tasks ?? TASKS}
			statuses={options.statuses ?? STATUSES}
			boardStatusGroups={options.config?.boardStatusGroups}
			availableLabels={options.availableLabels ?? ["Bug", "docs", "enhancement"]}
			milestones={MILESTONES.map((milestone) => milestone.id)}
			milestoneEntities={MILESTONES}
			archivedMilestones={[]}
			availablePriorities={options.priorities}
			availableTypes={options.types ?? TYPES}
			isLoading={options.isLoading ?? false}
			loadError={options.loadError}
			projectCatalogCurrent={!options.isLoading && !options.loadError}
			hideEmptyColumns={options.config?.hideEmptyColumns ?? false}
			dateFormat={options.dateFormat}
			onOpenTask={options.onOpenTask ?? (() => {})}
			onNewTask={() => {}}
			onRefreshData={options.onRefreshData ?? (async () => {})}
			onTasksUpdated={options.onTasksUpdated ?? (() => {})}
		/>
	);
	act(() => {
		activeRoot?.render(
			<BrowserRouter>
				<I18nProvider initialPreference={options.language ?? "en"}>
					{options.switchLanguage && <SetRussian />}
					<BrowserAccessProvider
						projectId={options.scope === "workspace" ? "sample-checkout" : undefined}
						snapshot={
							options.scope === "export" && options.config ? { version: "sample", config: options.config } : undefined
						}
					>
						<ProjectProvider config={options.config ?? null}>
							<AddressBarLocationProvider>
								<Routes location={options.background}>
									<Route path="/tasks" element={page("list")} />
									<Route path="/board" element={page("board")} />
									<Route path="/flow" element={page("flow")} />
									<Route
										path="/milestones"
										element={
											<MilestonesPage
												tasks={options.tasks ?? TASKS}
												statuses={options.statuses ?? STATUSES}
												milestoneEntities={MILESTONES}
												archivedMilestones={[]}
											/>
										}
									/>
								</Routes>
							</AddressBarLocationProvider>
						</ProjectProvider>
					</BrowserAccessProvider>
				</I18nProvider>
			</BrowserRouter>,
		);
	});
};

afterEach(() => {
	if (activeRoot) {
		act(() => {
			activeRoot?.unmount();
		});
		activeRoot = null;
	}
});

const click = async (element: Element, options?: MouseEventInit) => {
	await act(async () => {
		element.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, ...options }));
		await Promise.resolve();
	});
};

const setSelectValue = async (select: HTMLElement, value: string) => {
	await selectComboboxOption(select, value);
};

const typeInto = async (input: HTMLInputElement | HTMLTextAreaElement, value: string) => {
	await act(async () => {
		setNativeInputValue(input, value);
		await Promise.resolve();
	});
};

const WAIT_FOR_TIMEOUT_MS = 4000;

const waitFor = async (predicate: () => boolean) => {
	const deadline = Date.now() + WAIT_FOR_TIMEOUT_MS;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error(`Timed out after ${WAIT_FOR_TIMEOUT_MS}ms waiting for ${predicate}`);
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 5));
		});
	}
};

const button = (container: HTMLElement, name: string): HTMLButtonElement => {
	const match = Array.from(container.querySelectorAll("button")).find(
		(element) => element.getAttribute("aria-label") === name || element.textContent?.trim() === name,
	);
	expect(match).toBeTruthy();
	return match as HTMLButtonElement;
};

const layoutLink = (container: HTMLElement, name: "List" | "Board" | "Flow"): HTMLAnchorElement => {
	const link = Array.from(container.querySelectorAll("nav[aria-label='Layout'] a")).find(
		(element) => element.textContent?.trim() === name,
	);
	expect(link).toBeTruthy();
	return link as HTMLAnchorElement;
};

const select = (container: HTMLElement, name: string): HTMLButtonElement => findCombobox(container, name);

const idOf = (openLabel: string | null): string => openLabel?.match(/^Open ([^:]+):/)?.[1] ?? "";

/** The task IDs the list shows, group by group, after opening every closed group. */
const listedTaskIds = async (container: HTMLElement): Promise<string[]> => {
	for (const header of Array.from(container.querySelectorAll("h3 button[aria-expanded='false']"))) {
		await click(header);
	}
	return Array.from(container.querySelectorAll("li a[aria-label^='Open ']"), (title) =>
		idOf(title.getAttribute("aria-label")),
	);
};

/** The task IDs of the cards on the board, column by column: each card's title is the link that opens it. */
const boardTaskIds = (container: HTMLElement): string[] =>
	Array.from(container.querySelectorAll("[role='group'] h4 a[aria-label^='Open ']"), (title) =>
		idOf(title.getAttribute("aria-label")),
	);

/** The row of a task in the list, or its card on the board, found through the title link that opens it. */
const listRow = (container: HTMLElement, id: string) => container.querySelector(`li a[aria-label^='Open ${id}:']`)?.closest("li");
const boardCard = (container: HTMLElement, id: string) =>
	container.querySelector(`[role='group'] h4 a[aria-label^='Open ${id}:']`)?.closest("[aria-selected]");

/** The open-questions mark inside a row or a card, found by its name. */
const openQuestionsMark = (scope: Element | null | undefined) =>
	Array.from(scope?.querySelectorAll("[role='img']") ?? []).find((mark) =>
		/open questions?$/.test(mark.getAttribute("aria-label") ?? ""),
	);

/** The elements of a row or a card that the Tab key stops on. */
const tabStops = (scope: Element | null | undefined) =>
	scope?.querySelectorAll("a[href], button, input, select, textarea, [tabindex]").length;

const answerAll = (task: Task): Task => ({
	...task,
	questions: task.questions?.map((question) => ({ ...question, answer: { body: "Done", createdDate: "2026-03-02" } })),
});

const search = () => new URLSearchParams(window.location.search);

describe("Tasks page layouts", () => {
	it("labels a preview parent from its own project and keeps its canonical link and the List fallback", () => {
		const config = {
			...boardConfig,
			boardProjects: [
				{ key: "sample", name: "Sample", code: "SAMPLE" },
				{ key: "child", name: "Child", code: "CH" },
			],
		};
		const tasks = [
			createTask({ id: "TASK-027", title: "Parent fixture", projectKey: "sample" }),
			createTask({ id: "TASK-027.01", title: "Visible child", parentTaskId: "TASK-027", projectKey: "child" }),
			createTask({ id: "TASK-28", title: "Unlabelled parent" }),
			createTask({ id: "TASK-28.1", title: "Visible legacy child", parentTaskId: "TASK-28", projectKey: "child" }),
			createTask({ id: "TASK-29.1", title: "Visible orphan", parentTaskId: "TASK-29", projectKey: "child" }),
		];
		const board = renderPage("/board?search=Visible", { tasks, config });
		const card = boardCard(board, "CH-027.01");
		const parent = card?.querySelector('a[aria-label^="Parent task"]');
		expect(card?.textContent).toContain("CH-027.01");
		expect(parent?.textContent).toBe("SAMPLE-027");
		expect(parent?.getAttribute("href")).toBe("/board/TASK-027/parent-fixture?search=Visible");
		expect(parent?.getAttribute("aria-label")).toBe("Parent task SAMPLE-027: Parent fixture");
		expect(parent?.getAttribute("title")).toBe(parent?.getAttribute("aria-label") ?? "");
		expect(boardCard(board, "CH-28.1")?.querySelector('a[aria-label^="Parent task"]')?.textContent).toBe("TASK-28");
		const orphan = boardCard(board, "CH-29.1");
		expect(orphan?.textContent).toContain("TASK-29");
		expect(orphan?.querySelector('a[aria-label^="Parent task"]')).toBeNull();
		act(() => activeRoot?.unmount());
		const list = renderPage("/tasks?search=Visible", { tasks, config });
		expect(listRow(list, "CH-027.01")?.querySelector('a[aria-label^="Parent task"]')?.textContent).toBe("TASK-027");
	});

	it("uses the displayed label for milestone width but opens and drags the canonical task", async () => {
		const config = { ...boardConfig, boardProjects: [{ key: "sample", name: "Sample", code: "LONGSAMPLE" }] };
		const assigned = createTask({ id: "TASK-7", title: "Milestone sample", milestone: "m-1", projectKey: "sample" });
		const unassigned = createTask({ id: "TASK-008.01", title: "Unassigned sample", projectKey: "sample" });
		const updates: Array<[string, unknown]> = [];
		const updateTask = apiClient.updateTask;
		apiClient.updateTask = async (id, patch) => {
			updates.push([id, patch]);
			return { ...unassigned, ...patch } as Awaited<ReturnType<typeof updateTask>>;
		};
		try {
			const container = renderPage("/milestones", { tasks: [assigned, unassigned], config });
			const destination = container.querySelector('a[href^="/board/TASK-7/"]')!;
			const link = container.querySelector<HTMLAnchorElement>('a[href="/board/TASK-008.01/unassigned-sample"]')!;
			const row = link.closest('[draggable="true"]')!;
			expect(destination.closest("li")?.textContent).toContain("LONGSAMPLE-7");
			expect(row.querySelector("span[style]")?.textContent).toBe("LONGSAMPLE-008.01");
			expect(row.querySelector<HTMLElement>("span[style]")?.style.width).toBe(`${"LONGSAMPLE-008.01".length}ch`);
			const payload: string[][] = [];
			const start = new window.Event("dragstart", { bubbles: true });
			Object.defineProperty(start, "dataTransfer", { value: { setData: (...args: string[]) => payload.push(args) } });
			await act(async () => { row.dispatchEvent(start); });
			await act(async () => { destination.dispatchEvent(new window.Event("drop", { bubbles: true, cancelable: true })); });
			expect(payload).toEqual([["text/plain", unassigned.id]]);
			expect(updates).toEqual([[unassigned.id, { milestone: "m-1" }]]);
			await click(link);
			expect(search().get("task")).toBe(unassigned.id);
		} finally {
			apiClient.updateTask = updateTask;
		}
	});

	it("switches between List and Board without losing the filters, and remembers the layout", async () => {
		const query = "?type=Bug&label=bug&lane=milestone";
		const container = renderPage(`/tasks${query}`);
		expect(await listedTaskIds(container)).toEqual(["task-101"]);
		expect(localStorage.getItem("backlog.tasks.layout")).toBe("list");

		await click(layoutLink(container, "Board"));
		expect(window.location.pathname).toBe("/board");
		expect(window.location.search).toBe(query);
		expect(layoutLink(container, "Board").getAttribute("aria-current")).toBe("page");
		expect(boardTaskIds(container)).toEqual(["task-101"]);
		expect(localStorage.getItem("backlog.tasks.layout")).toBe("board");

		await click(layoutLink(container, "List"));
		expect(window.location.pathname).toBe("/tasks");
		expect(window.location.search).toBe(query);
	});

	it("traces an outside blocker in milestone Flow and selects the newly ready task when the blocker finishes", async () => {
		const start = createTask({ id: "task-1", title: "Prepare", milestone: "m-1", status: "In Progress" });
		const finish = createTask({ id: "task-2", title: "Ship", milestone: "m-2", dependencies: [start.id] });
		const data = (tasks: Task[]) => ({ tasks: withReadiness(tasks, { tasks, archivedTasks: [], statuses: STATUSES }) });
		const container = renderPage("/tasks?milestone=m-2", data([start, finish]));
		await click(layoutLink(container, "Flow"));
		expect(window.location.search).toBe("?milestone=m-2");
		expect(container.textContent).toContain("Outside filter");
		const ship = () => Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.includes("Ship"));
		const target = ship();
		if (!target) throw new Error("Missing dependent");
		await click(target);
		await click(button(container, "Show blocker"));
		const selectedId = () => idOf(container.querySelector("a[aria-label^='Open ']")?.getAttribute("aria-label") ?? null);
		expect(selectedId()).toBe(start.id);

		renderTaskRoutes(data([{ ...start, status: "Done" }, finish]));
		expect(container.textContent).not.toContain("Prepare");
		expect(ship()?.getAttribute("aria-pressed")).toBe("true");
		expect(selectedId()).toBe(finish.id);
	});

	it("keeps the Flow milestone picker available to recover from no matches without clearing other filters", async () => {
		const page = renderPage("/flow?assignee=alice", {
			tasks: withReadiness(TASKS, { tasks: TASKS, archivedTasks: [], statuses: STATUSES }),
		});
		const milestone = () => select(page, "Filter by milestone");
		await setSelectValue(milestone(), "__none");

		expect(milestone().closest("[hidden]")).toBeNull();
		expect(comboboxValue(milestone())).toBe("__none");
		expect(page.textContent).toContain("No tasks match these filters");
		expect(page.textContent).not.toContain("No open tasks");

		await setSelectValue(milestone(), "");
		expect(search().has("milestone")).toBe(false);
		expect(search().get("assignee")).toBe("alice");
		expect(page.textContent).toContain("Fix login bug");
		expect(page.textContent).not.toContain("Write docs");
	});

	it("keeps Ready in the Flow filter panel and carries it between layouts with the milestone", async () => {
		const tasks = [
			createTask({ title: "Build", milestone: "m-1" }),
			createTask({ id: "task-2", title: "Ship", milestone: "m-1", dependencies: ["task-1"] }),
		];
		const page = renderPage("/tasks?milestone=m-1&ready=true", {
			tasks: withReadiness(tasks, { tasks, archivedTasks: [], statuses: STATUSES }),
		});
		await click(layoutLink(page, "Flow"));
		const filter = page.querySelector<HTMLButtonElement>("button[aria-controls='task-filters']")!;
		expect(filter.textContent).toContain("2 active");
		expect(page.textContent).not.toContain("Ship");
		await click(filter);
		const ready = button(page, "Ready");
		expect(ready.closest("#task-filters")).toBeTruthy();
		expect(ready.getAttribute("aria-pressed")).toBe("true");
		await click(ready);
		expect(page.textContent).toContain("Ship");
		expect(search().has("ready")).toBe(false);
		expect(search().get("milestone")).toBe("m-1");
		await click(ready);
		await click(layoutLink(page, "Board"));
		expect(button(page, "Ready").getAttribute("aria-pressed")).toBe("true");
		expect(boardTaskIds(page)).toEqual(["task-1"]);
	});

	it("filters both layouts by readiness and keeps the other filters when Ready is toggled", async () => {
		const tasks = [
			...TASKS,
			createTask({ id: "task-105", priority: "medium", dependencies: ["task-103"] }),
			createTask({ id: "task-106", priority: "medium", dependencies: ["task-104"] }),
		];
		const pageOptions = (records: Task[]) => ({
			tasks: withReadiness(records, { tasks: records, archivedTasks: [], statuses: STATUSES }),
		});
		const options = pageOptions(tasks);
		const list = renderPage("/tasks?priority=medium&lane=none", options);
		const ready = button(list, "Ready");

		expect(ready.getAttribute("aria-pressed")).toBe("false");
		expect(await listedTaskIds(list)).toEqual(["task-105", "task-106", "task-102", "task-104"]);
		await click(ready);
		expect(ready.getAttribute("aria-pressed")).toBe("true");
		expect(search().get("ready")).toBe("true");
		expect(await listedTaskIds(list)).toEqual(["task-106"]);

		await click(layoutLink(list, "Board"));
		expect(boardTaskIds(list)).toEqual(["task-106"]);
		const bookmark = window.location.pathname + window.location.search;
		act(() => activeRoot?.unmount());
		const board = renderPage(bookmark, options);
		expect(button(board, "Ready").getAttribute("aria-pressed")).toBe("true");
		expect(boardTaskIds(board)).toEqual(["task-106"]);

		// An update to a dependency outside the priority filter makes its waiting task ready.
		renderTaskRoutes(pageOptions(tasks.map((task) => task.id === "task-103" ? { ...task, status: "Done" } : task)));
		expect(boardTaskIds(board)).toEqual(["task-105", "task-106"]);

		await click(button(board, "Ready"));
		expect(search().has("ready")).toBe(false);
		expect(search().get("priority")).toBe("medium");
		expect(boardTaskIds(board)).toEqual(["task-105", "task-106", "task-102", "task-104"]);
		await click(button(board, "Ready"));
		await click(button(board, "Clear filters"));
		expect(window.location.search).toBe("?lane=none");
		expect(boardTaskIds(board)).toHaveLength(tasks.length);
	});

	it("restores the layout and the filters from a URL opened afresh", async () => {
		const board = renderPage("/board?assignee=alice&priority=high");
		expect(boardTaskIds(board)).toEqual(["task-101"]);
		const filterButton = board.querySelector("button[aria-controls='task-filters']") as HTMLButtonElement;
		expect(filterButton.textContent).toBe("Filter2 active");
		await click(filterButton);
		expect(comboboxValue(select(board, "Filter by assignee"))).toBe("alice");
		expect(comboboxValue(select(board, "Filter by priority"))).toBe("high");
		act(() => activeRoot?.unmount());

		const list = renderPage("/tasks?status=In%20Progress");
		expect(await listedTaskIds(list)).toEqual(["task-102", "task-103"]);
		await click(list.querySelector("button[aria-controls='task-filters']") as HTMLButtonElement);
		expect(list.querySelector("button[aria-controls='task-filters-status']")?.textContent).toContain("In Progress");
	});

	const filterCases: Array<[filter: string, query: string, expected: string[]]> = [
		["status", "status=In%20Progress", ["task-102", "task-103"]],
		["excluded status", "excludeStatus=In%20Progress", ["task-101", "task-104"]],
		["assignee", "assignee=alice", ["task-101", "task-103"]],
		["unassigned", "assignee=__unassigned__", ["task-104"]],
		["label in its configured casing", "label=Bug", ["task-101", "task-104"]],
		["type", "type=Docs", ["task-102"]],
		["priority", "priority=medium", ["task-102", "task-104"]],
		["milestone", "milestone=m-1", ["task-101", "task-103"]],
		["no milestone", "milestone=__none", ["task-104"]],
	];

	const expectSameTasksInBothLayouts = async (query: string, expected: string[], tasks?: Task[]) => {
		const container = renderPage(`/tasks?${query}`, { tasks });
		expect((await listedTaskIds(container)).sort()).toEqual(expected);

		await click(layoutLink(container, "Board"));
		expect(boardTaskIds(container).sort()).toEqual(expected);
		return container;
	};

	it.each(filterCases)("shows the same tasks in both layouts for the %s filter", async (_filter, query, expected) => {
		await expectSameTasksInBothLayouts(query, expected);
	});

	// Labels and assignees that once made the board and the list disagree.
	const MATCHING_TASKS: Task[] = [
		createTask({ id: "task-201", title: "Labelled bug", labels: ["bug"], assignee: ["@Alex"] }),
		createTask({ id: "task-202", title: "Labelled docs", status: "In Progress", labels: ["docs"], assignee: ["@alex"] }),
		createTask({ id: "task-203", title: "Labelled support", status: "Done", labels: ["support"], assignee: ["@alexa"] }),
		createTask({ id: "task-204", title: "Labelled otherwise", status: "Done", labels: ["frontend"] }),
	];

	it("requires every repeated label in both layouts", async () => {
		await expectSameTasksInBothLayouts(
			"label=bug&label=docs&label=support",
			["task-205"],
			[...MATCHING_TASKS, createTask({ id: "task-205", title: "All labels", labels: ["docs", "support", "bug"] })],
		);
	});

	it("matches an assignee in any letter case, but only the whole name, in both layouts", async () => {
		const container = await expectSameTasksInBothLayouts("assignee=%40Alex", ["task-201", "task-202"], MATCHING_TASKS);

		// One option per name: @Alex and @alex select the same tasks, @alexa is another person.
		await click(container.querySelector("button[aria-controls='task-filters']") as HTMLButtonElement);
		const assignee = select(container, "Filter by assignee");
		expect(readComboboxChoices(assignee).map((option) => option.label)).toEqual([
			"All",
			"Unassigned",
			"@Alex",
			"@alexa",
		]);
		expect(comboboxValue(assignee)).toBe("@Alex");
	});

	const roleValues = { taskAuthor: " @Roster ", taskAnalyst: "@Legacy", taskDeveloper: "@Builder", taskTester: "@Checker" };
	const ROLE_TASKS = [
		createTask({ id: "task-301", title: "Orchard intake", ...roleValues }),
		createTask({ id: "task-302", title: "Orchard handoff", ...roleValues, taskAuthor: "@legacy" }),
		createTask({ id: "task-303", title: "Orchard different roles", taskAuthor: "@roster-extra", taskAnalyst: "@roster", taskDeveloper: "@roster", taskTester: "@roster" }),
		createTask({ id: "task-304", title: "Orchard complete", status: "Done", ...roleValues, taskAuthor: "@roster" }),
		createTask({ id: "task-305", title: "Invoices and reports", ...roleValues }),
		createTask({ id: "task-306", title: "Orchard mismatch", taskAuthor: "@legacy", taskAnalyst: "@other" }),
		createTask({ id: "task-307", title: "Orchard unassigned", taskAuthor: "  " }),
	];

	it.each(TASK_ROLE_FIELDS.map(({ field }) => [field] as const))(
		"matches %s by its own whole value, case-insensitively, in both layouts",
		async (field) => {
			const author = field === "taskAuthor";
			await expectSameTasksInBothLayouts(
				`${field}=%20%40ROSTER%20`,
				author ? ["task-301", "task-304", "task-305"] : ["task-303"],
				ROLE_TASKS,
			);
		},
	);

	it("offers full-source role options and combines role selections with search and status", async () => {
		const container = renderPage("/board?search=orchard&status=To+Do&taskAuthor=%40ROSTER", { tasks: ROLE_TASKS });
		expect(boardTaskIds(container)).toEqual(["task-301"]);
		await click(container.querySelector("button[aria-controls='task-filters']")!);
		const roleMenu = async (field: string) => {
			const id = `task-filters-${field}`;
			await click(container.querySelector(`button[aria-controls='${id}']`)!);
			return document.getElementById(id)!;
		};
		const checkboxes = (menu: HTMLElement) => Array.from(menu.querySelectorAll<HTMLInputElement>("input[type='checkbox']"));
		const named = (menu: HTMLElement, name: string) => checkboxes(menu).find((input) => input.labels?.[0]?.textContent === name)!;

		const authorMenu = await roleMenu("taskAuthor");
		expect(checkboxes(authorMenu).map((input) => input.labels?.[0]?.textContent).sort()).toEqual(["@Roster", "@legacy", "@roster-extra"]);
		expect(named(authorMenu, "@Roster").checked).toBe(true);
		await click(named(authorMenu, "@legacy"));
		expect(search().getAll("taskAuthor")).toEqual(["@roster", "@legacy"]);
		expect(boardTaskIds(container).sort()).toEqual(["task-301", "task-302", "task-306"]);

		const analystMenu = await roleMenu("taskAnalyst");
		await click(named(analystMenu, "@Legacy"));
		expect(boardTaskIds(container).sort()).toEqual(["task-301", "task-302"]);
		await click(named(await roleMenu("taskDeveloper"), "@Builder"));
		await click(named(await roleMenu("taskTester"), "@Checker"));
		await click(button(container, "Clear filters"));
		expect(window.location.search).toBe("?search=orchard");
		expect(boardTaskIds(container).sort()).toEqual(["task-301", "task-302", "task-303", "task-304", "task-306", "task-307"]);
	});

	it.each(["published", "live"])("searches %s descriptions in both layouts", async (mode) => {
		const fetchTasks = apiClient.fetchTasks;
		const tasks = mode === "live" ? ORDER_FIXTURE_TASKS.map(taskRow) : ORDER_FIXTURE_TASKS;
		apiClient.fetchTasks = async (options) =>
			ORDER_FIXTURE_TASKS.filter(task => options?.search && task.description?.includes(options.search)).map(taskRow);
		try {
		const container = renderPage("/tasks", { tasks, priorities: ORDER_FIXTURE_PRIORITIES });
		const field = container.querySelector("input[aria-label='Search tasks']") as HTMLInputElement;

		// Only the descriptions of the To Do tasks say "orchard"; a search of titles alone would find nothing.
		await typeInto(field, "orchard");
		expect(search().get("search")).toBe("orchard");
		expect(await listedTaskIds(container)).toEqual(["TASK-3", "TASK-1", "TASK-6", "TASK-5"]);

		await click(layoutLink(container, "Board"));
		expect(boardTaskIds(container).sort()).toEqual(["TASK-1", "TASK-3", "TASK-5", "TASK-6"]);
		} finally {
			apiClient.fetchTasks = fetchTasks;
		}
	});

	it("writes the configured spelling of filter values once the configuration is known", async () => {
		const container = renderPage(
			"/board?type=customer%20request&priority=VeRy%20HiGh&status=in%20progress&label=bug&label=docs&excludeStatus=done",
			{ types: ["Bug", "Customer Request"], priorities: ["Very High", "High", "Medium", "Low"] },
		);

		await waitFor(() => search().get("type") === "Customer Request");
		expect(search().get("priority")).toBe("very high");
		expect(search().getAll("status")).toEqual(["In Progress"]);
		expect(search().getAll("label")).toEqual(["bug", "docs"]);
		expect(search().getAll("excludeStatus")).toEqual(["Done"]);
		await click(container.querySelector("button[aria-controls='task-filters']") as HTMLButtonElement);
		const priority = select(container, "Filter by priority");
		expect(readComboboxChoices(priority).map((option) => option.label)).toEqual([
			"All",
			"Very High",
			"High",
			"Medium",
			"Low",
		]);
		expect(comboboxValue(priority)).toBe("very high");
	});

	it("drops filter values that are not configured", async () => {
		const container = renderPage("/board?type=unsupported&priority=urgent&view=compact");

		await waitFor(() => window.location.search === "?view=compact");
		expect(boardTaskIds(container).sort()).toEqual(["task-101", "task-102", "task-103", "task-104"]);
	});

	it("says when the filters match nothing, in both layouts and with milestone lanes", async () => {
		const container = renderPage("/tasks?search=zzqqxx&lane=milestone");
		expect(container.textContent).toContain("No tasks match these filters");

		await click(layoutLink(container, "Board"));
		expect(container.textContent).toContain("No tasks match these filters");
		expect(boardTaskIds(container)).toEqual([]);
	});

	it("translates role filters and their menu actions without changing the query or selected login", async () => {
		const query = "?search=orchard&taskAuthor=%40ROSTER";
		const container = renderPage(`/tasks${query}`, {
			tasks: [createTask({ id: "task-301", title: "Sample orchard", taskAuthor: "@Roster" })],
			switchLanguage: true,
		});
		await click(container.querySelector("button[aria-controls='task-filters']")!);
		const filters = [
			["taskAuthor", "Task author", "Автор задачи"], ["taskAnalyst", "Analyst", "Аналитик"],
			["taskDeveloper", "Developer", "Разработчик"], ["taskTester", "Tester", "Тестировщик"],
		] as const;
		const trigger = (role: string) => container.querySelector(`button[aria-controls="task-filters-${role}"]`)!;
		for (const [role, en] of filters) expect(trigger(role).textContent).toContain(en);
		await click(trigger("taskAuthor"));
		const author = document.getElementById("task-filters-taskAuthor")!;
		expect(author.textContent).toContain("Clear filter");
		expect(author.querySelector("input")?.checked).toBe(true);
		await click(trigger("taskAnalyst"));
		expect(document.getElementById("task-filters-taskAnalyst")?.textContent).toContain("No assignments");
		const queryBeforeSwitch = window.location.search;
		expect(search().get("taskAuthor")).toBe("@roster");
		await click(button(container, "Switch to RU"));
		for (const [role, , ru] of filters) expect(trigger(role).textContent).toContain(ru);
		expect(document.getElementById("task-filters-taskAnalyst")?.textContent).toContain("Нет назначений");
		if (trigger("taskAuthor").getAttribute("aria-expanded") !== "true") await click(trigger("taskAuthor"));
		expect(author.textContent).toContain("Очистить фильтр");
		expect(author.querySelector("input")?.checked).toBe(true);
		expect(trigger("taskAuthor").textContent).toContain("@Roster");
		expect(window.location.search).toBe(queryBeforeSwitch);
	});

	it("localizes Ready and the empty state without rewriting the task search", async () => {
		const container = renderPage("/tasks?search=zzqqxx", { language: "ru" });
		const ready = button(container, "Готовы к работе");
		expect(ready.getAttribute("title")).toBe("Показать неначатые задачи, у которых выполнены зависимости");
		expect(container.textContent).toContain("Нет задач, подходящих под эти фильтры");
		expect(window.location.search).toBe("?search=zzqqxx");
		const board = container.querySelector('nav[aria-label="Вид задач"] a[href^="/board"]');
		expect(board?.textContent?.trim()).toBe("Доска");
		await click(board!);
		expect(container.textContent).toContain("Нет задач, подходящих под эти фильтры");
		expect(window.location.pathname).toBe("/board");
		expect(window.location.search).toBe("?search=zzqqxx");
	});

	it("keeps a quick-add draft while a search matches nothing on a flat board", async () => {
		const container = renderPage("/board");
		await click(button(container, "Add task"));
		const draft = container.querySelector("textarea")!;
		await typeInto(draft, "Unsubmitted sample");
		const searchBox = container.querySelector<HTMLInputElement>("input[aria-label='Search tasks']")!;
		await typeInto(searchBox, "zzqqxx");
		expect(container.textContent).toContain("No tasks match these filters");
		expect(draft.closest("[hidden]")).not.toBeNull();
		await typeInto(searchBox, "");
		expect(container.querySelector("textarea")?.value).toBe("Unsubmitted sample");
		expect(draft.closest("[hidden]")).toBeNull();
	});

	it("clears every filter but keeps the search, lanes and unrelated parameters", async () => {
		const container = renderPage(
			"/board?assignee=alice&label=bug&priority=high&type=Bug&search=login&lane=milestone&view=compact",
		);
		expect(boardTaskIds(container)).toEqual(["task-101"]);

		await click(button(container, "Clear filters"));

		expect(window.location.search).toBe("?search=login&lane=milestone&view=compact");
		expect(boardTaskIds(container)).toEqual(["task-101"]);
		await typeInto(container.querySelector<HTMLInputElement>("input[aria-label='Search tasks']")!, "");
		expect(window.location.search).toBe("?lane=milestone&view=compact");
		expect(boardTaskIds(container).sort()).toEqual(["task-101", "task-102", "task-103", "task-104"]);
	});

	it("shows each task needing feedback once and removes it when the last answer arrives", async () => {
		const question = { index: 1, body: "Which date?", createdDate: "2026-03-01" };
		const task = createTask({ id: "task-115", questions: [question, { ...question, index: 2 }] });
		const other = createTask({ id: "task-116" });
		const container = renderPage("/tasks?needsFeedback=true", { tasks: [task, other] });

		expect(await listedTaskIds(container)).toEqual([task.id]);
		await click(container.querySelector('a[href^="/board"]')!);
		expect(window.location.search).toBe("?needsFeedback=true");
		expect(boardTaskIds(container)).toEqual([task.id]);
		renderTaskRoutes({ tasks: [{ ...task, questions: task.questions?.map(q => ({ ...q, answer: { body: "Today", createdDate: "2026-03-02" } })) }, other] });
		expect(boardTaskIds(container)).toEqual([]);
		await click(button(container, "Clear filters"));
		expect(boardTaskIds(container).sort()).toEqual([task.id, other.id]);
	});

	it("marks the row and the card of a task waiting for an answer until its last question is answered", async () => {
		const question = { index: 1, body: "Which date?", createdDate: "2026-03-01" };
		const waiting = createTask({ id: "task-115", title: "Pick a date", questions: [question, { ...question, index: 2 }] });
		const other = createTask({ id: "task-116", title: "Ship it" });
		const container = renderPage("/tasks", { tasks: [waiting, other] });

		const rows = [listRow(container, waiting.id), listRow(container, other.id)];
		expect(rows.map((row) => openQuestionsMark(row)?.getAttribute("aria-label"))).toEqual([
			"2 open questions",
			undefined,
		]);
		expect(tabStops(rows[0])).toBe(tabStops(rows[1]));

		await click(layoutLink(container, "Board"));
		const cards = [boardCard(container, waiting.id), boardCard(container, other.id)];
		expect(cards.map((card) => openQuestionsMark(card)?.getAttribute("aria-label"))).toEqual([
			"2 open questions",
			undefined,
		]);
		expect(tabStops(cards[0])).toBe(tabStops(cards[1]));
		// The title link is how the keyboard reaches a card, so its name says what the mark shows.
		expect(cards.map((card) => card?.querySelector("h4 a")?.getAttribute("aria-label"))).toEqual([
			"Open task-115: Pick a date. 2 open questions",
			"Open task-116: Ship it",
		]);

		renderTaskRoutes({ tasks: [answerAll(waiting), other] });
		expect(openQuestionsMark(boardCard(container, waiting.id))).toBeUndefined();
		await click(layoutLink(container, "List"));
		expect(openQuestionsMark(listRow(container, waiting.id))).toBeUndefined();
	});

	it("shows the newest open question of each Needs feedback row and how many more are open", async () => {
		const asked = (index: number, body: string) => ({ index, body, createdDate: "2026-03-01" });
		// Listed out of number order, with Q2 answered: Q3 is the newest open question, the one the task lists first.
		const waiting = createTask({
			id: "task-115",
			questions: [
				asked(1, "Which date?"),
				asked(3, "Which time zone?"),
				{ ...asked(2, "Which year?"), answer: { body: "2026", createdDate: "2026-03-02" } },
			],
		});
		const single = createTask({ id: "task-117", questions: [asked(1, "Who reviews it?")] });
		const container = renderPage("/tasks?needsFeedback=true", {
			tasks: [waiting, single, createTask({ id: "task-116" })],
		});

		const rowText = (id: string) => listRow(container, id)?.textContent ?? "";
		expect(rowText(waiting.id)).toContain("Q3 Which time zone? and 1 more");
		expect(rowText(waiting.id)).not.toContain("Which date?");
		expect(rowText(single.id)).toContain("Q1 Who reviews it?");
		expect(rowText(single.id)).not.toContain("more");

		// Under the same filter a card keeps only its mark, and the full list has no question line.
		await click(layoutLink(container, "Board"));
		expect(openQuestionsMark(boardCard(container, waiting.id))).toBeTruthy();
		expect(boardCard(container, waiting.id)?.textContent).not.toContain("Which time zone?");
		await click(layoutLink(container, "List"));
		await click(button(container, "Clear filters"));
		expect(rowText(waiting.id)).not.toContain("Which time zone?");
		expect(openQuestionsMark(listRow(container, waiting.id))).toBeTruthy();
	});

	it("writes the choices of the filter panel to the URL", async () => {
		const container = renderPage("/tasks");
		const filterButton = container.querySelector("button[aria-controls='task-filters']") as HTMLButtonElement;
		expect(filterButton.getAttribute("aria-expanded")).toBe("false");
		await click(filterButton);

		await setSelectValue(select(container, "Filter by type"), "Docs");
		expect(search().get("type")).toBe("Docs");
		expect(await listedTaskIds(container)).toEqual(["task-102"]);
		expect(filterButton.textContent).toBe("Filter1 active");
		await setSelectValue(select(container, "Filter by type"), "");

		const choose = async (menu: string, option: string) => {
			const toggle = container.querySelector(`button[aria-controls='task-filters-${menu}']`) as HTMLButtonElement;
			if (toggle.getAttribute("aria-expanded") === "false") await click(toggle);
			const checkbox = Array.from(container.querySelectorAll(`#task-filters-${menu} label`))
				.find((label) => label.textContent?.trim() === option)
				?.querySelector("input");
			expect(checkbox).toBeTruthy();
			await click(checkbox as HTMLInputElement);
		};
		await choose("status", "To Do");
		await choose("status", "Done");
		expect(search().getAll("status")).toEqual(["To Do", "Done"]);
		expect(await listedTaskIds(container)).toEqual(["task-101", "task-104"]);

		await choose("labels", "Bug");
		await choose("labels", "enhancement");
		expect(search().getAll("label")).toEqual(["Bug", "enhancement"]);
		expect(container.querySelector("button[aria-controls='task-filters-labels']")?.textContent).toContain("2 selected");
		await click(button(container, "Clear label filter"));
		expect(search().has("label")).toBe(false);
	});
});

describe("Tasks page list", () => {
	const groupHeaders = (container: HTMLElement) =>
		Array.from(container.querySelectorAll("h3 button"), (header) => ({
			name: header.textContent ?? "",
			open: header.getAttribute("aria-expanded"),
		}));

	it("groups tasks by status in workflow order and keeps the order of `backlog task list` in each group", async () => {
		const container = renderPage("/tasks", { tasks: ORDER_FIXTURE_TASKS, priorities: ORDER_FIXTURE_PRIORITIES });

		// The final status starts closed: its header shows the count and no row is drawn.
		expect(groupHeaders(container)).toEqual([
			{ name: "To Do4", open: "true" },
			{ name: "In Progress1", open: "true" },
			{ name: "Done1", open: "false" },
		]);
		expect(container.textContent).not.toContain("Delta");

		// The same sections and order as `backlog task list --plain` prints for this fixture.
		expect(await listedTaskIds(container)).toEqual(["TASK-3", "TASK-1", "TASK-6", "TASK-5", "TASK-2", "TASK-4"]);
		expect(groupHeaders(container)[2]?.open).toBe("true");
	});

	it("opens the final status group when the Status filter selects it", () => {
		const container = renderPage("/tasks?status=Done", {
			tasks: ORDER_FIXTURE_TASKS,
			priorities: ORDER_FIXTURE_PRIORITIES,
		});

		expect(groupHeaders(container)).toEqual([{ name: "Done1", open: "true" }]);
		expect(container.querySelector("li a[aria-label^='Open TASK-4:']")).toBeTruthy();
	});

	it("names the status and priority marks of a row and shows the branch of a task from another branch", () => {
		const container = renderPage("/tasks", {
			tasks: [
				createTask({ id: "TASK-1", title: "Ranked", status: "In Progress", priority: "now" }),
				createTask({ id: "TASK-2", title: "Elsewhere", branch: "feature/login" }),
			],
			priorities: ORDER_FIXTURE_PRIORITIES,
		});
		const row = (id: string) =>
			container.querySelector(`li a[aria-label^='Open ${id}:']`)?.closest("li") as HTMLElement;
		const markNames = (id: string) =>
			Array.from(row(id).querySelectorAll("[role='img']"), (mark) => mark.getAttribute("aria-label"));

		expect(markNames("TASK-1")).toEqual(["now priority", "In Progress"]);
		expect(markNames("TASK-2")).toEqual(["No priority", "To Do"]);
		expect(row("TASK-2").textContent).toContain("Branch: feature/login");
	});
});

describe("Standalone board project filter", () => {
	const config: BacklogConfig = {
		projectName: "Sample board",
		statuses: STATUSES,
		labels: [],
		dateFormat: "yyyy-mm-dd",
		boardProjects: [
			{ key: "beta", name: "Sample Beta", code: "BET" },
			{ key: "Alpha", name: "Sample Alpha", code: "ALP" },
			{ key: "empty", name: "Sample Empty", code: "EMP" },
		],
	};
	const tasks = [
		createTask({ id: "TASK-301", title: "Orchard intake", projectKey: "Alpha", milestone: "m-1" }),
		createTask({
			id: "TASK-302",
			title: "Orchard review",
			projectKey: "Alpha",
			milestone: "m-1",
			status: "In Progress",
		}),
		createTask({ id: "TASK-303", title: "Orchard follow-up", projectKey: "beta", milestone: "m-2", status: "Review" }),
		createTask({ id: "TASK-304", title: "Invoice follow-up", projectKey: "Alpha", milestone: "m-2", status: "Done" }),
		createTask({ id: "TASK-305", title: "Orchard legacy", status: "Done" }),
		createTask({ id: "TASK-306", title: "Orchard legacy key", projectKey: "alpha", status: "Done" }),
		createTask({ id: "TASK-307", title: "Invoice draft", projectKey: "beta", milestone: "m-1", status: "In Progress" }),
	].map((task) => ({ ...task, labels: ["sample"] }));
	const statuses = ["To Do", "In Progress", "Review", "Done"];
	const filterButton = (container: HTMLElement) => {
		const trigger = container.querySelector("button[aria-controls='task-filters']");
		if (!trigger) throw new Error("Missing Filter button");
		return trigger;
	};
	const projectSelector = '[role="combobox"][aria-label="Filter by project"]';
	const quickSelector = '[role="combobox"][aria-label="Quick project filter"]';

	describe("Quick project filter", () => {
		const match = createTask({ projectKey: "Alpha", priority: "high", assignee: ["@sample"], labels: ["web"] });
		const cards = [
			{ ...match, id: "TASK-401", title: "Landing page" },
			{ ...match, id: "TASK-402", title: "Footer", priority: "low" as const },
			{ ...match, id: "TASK-403", title: "Header", assignee: ["@other"] },
			{ ...match, id: "TASK-404", title: "Guide", labels: ["docs"] },
			{ ...match, id: "TASK-405", title: "Dashboard", projectKey: "beta" },
			createTask({ id: "TASK-406", title: "Notes" }),
		];
		const options = { config, tasks: cards };
		const quick = (container: HTMLElement) => select(container, "Quick project filter");
		const panel = (container: HTMLElement) => select(container, "Filter by project");

		it.each([true, false])("ends the quick row with the panel catalog (labels: %s)", async (withLabels) => {
			const container = renderPage("/board", {
				config,
				availableLabels: [],
				tasks: withLabels ? cards : cards.map((task) => ({ ...task, labels: [] })),
			});
			const chips = Array.from(container.querySelectorAll('[role="combobox"][aria-label^="Quick "]'));
			expect(chips.at(-2)).toBe(select(container, withLabels ? "Quick label filter" : "Quick assignee filter"));
			expect(chips.at(-1)).toBe(quick(container));
			expect(quick(container).textContent).toBe("+ Project");
			const choices = readComboboxChoices(quick(container));
			await click(filterButton(container));
			expect(container.querySelector(quickSelector)).toBeNull();
			expect(choices).toEqual(readComboboxChoices(panel(container)));
		});

		it("restores the quick choice on reload and reflects a replacement from the panel", async () => {
			const board = renderPage("/board", options);
			await setSelectValue(quick(board), "Alpha");
			expect(search().getAll("project")).toEqual(["Alpha"]);
			expect(quick(board).textContent).toBe("Sample Alpha (ALP)");
			const alpha = ["ALP-401", "ALP-402", "ALP-403", "ALP-404"];
			expect(boardTaskIds(board).sort()).toEqual(alpha);
			const address = window.location.pathname + window.location.search;
			act(() => activeRoot?.unmount());
			const restored = renderPage(address, options);
			expect(comboboxValue(quick(restored))).toBe("Alpha");
			await click(filterButton(restored));
			expect(comboboxValue(panel(restored))).toBe("Alpha");
			expect(boardTaskIds(restored).sort()).toEqual(alpha);
			await setSelectValue(panel(restored), "beta");
			await click(filterButton(restored));
			expect(quick(restored).textContent).toBe("Sample Beta (BET)");
			expect(search().getAll("project")).toEqual(["beta"]);
			expect(boardTaskIds(restored)).toEqual(["BET-405"]);
		});

		it("keeps an empty project selectable and synchronizes All in both directions", async () => {
			const board = renderPage("/board?project=beta", options);
			const expectAll = () => {
				expect(search().has("project")).toBe(false);
				expect(quick(board).textContent).toBe("+ Project");
				expect(boardTaskIds(board).sort()).toEqual(["ALP-401", "ALP-402", "ALP-403", "ALP-404", "BET-405", "TASK-406"]);
			};
			await setSelectValue(quick(board), "empty");
			expect(boardTaskIds(board)).toEqual([]);
			expect(search().getAll("project")).toEqual(["empty"]);
			expect(quick(board).textContent).toBe("Sample Empty (EMP)");
			await click(filterButton(board));
			expect(comboboxValue(panel(board))).toBe("empty");
			await setSelectValue(panel(board), "");
			await click(filterButton(board));
			expectAll();
			await click(filterButton(board));
			expect(comboboxValue(panel(board))).toBe("");
			await setSelectValue(panel(board), "Alpha");
			await click(filterButton(board));
			expect(comboboxValue(quick(board))).toBe("Alpha");
			await setSelectValue(quick(board), "");
			expectAll();
			await click(filterButton(board));
			expect(comboboxValue(panel(board))).toBe("");
		});

		it("intersects project with priority, assignee and label and clears only project", async () => {
			const query = "?priority=high&assignee=%40sample&label=web";
			const board = renderPage(`/board${query}`, options);
			await setSelectValue(quick(board), "Alpha");
			expect(boardTaskIds(board)).toEqual(["ALP-401"]);
			expect(window.location.search).toBe(`${query}&project=Alpha`);
			await setSelectValue(quick(board), "");
			expect(window.location.search).toBe(query);
			expect(boardTaskIds(board).sort()).toEqual(["ALP-401", "BET-405"]);
		});
	});

	it("selects and switches exact catalog keys, intersects with search and other filters, and clears only project with All", async () => {
		const request = spyOn(globalThis, "fetch").mockRejectedValue(new Error("Filtering must not send requests"));
		try {
			const query = "?search=orchard&label=sample&lane=milestone&view=compact";
			const otherLabel = createTask({ id: "TASK-308", title: "Orchard with another label", projectKey: "Alpha" });
			const container = renderPage(`/board${query}`, {
				config,
				tasks: [...tasks, otherLabel],
				statuses,
				switchLanguage: true,
			});
			const titles = () => Array.from(container.querySelectorAll("[role='group'] h4 a"), (link) => link.textContent);
			const allInOrder = titles();
			expect(boardTaskIds(container).sort()).toEqual(["ALP-301", "ALP-302", "BET-303", "TASK-305", "TASK-306"]);
			await click(filterButton(container));
			const project = select(container, "Filter by project");
			expect(project.textContent).toBe("ProjectAll");
			expect(readComboboxChoices(project)).toEqual([
				{ value: "", label: "All" },
				{ value: "beta", label: "Sample Beta (BET)" },
				{ value: "Alpha", label: "Sample Alpha (ALP)" },
				{ value: "empty", label: "Sample Empty (EMP)" },
			]);

			await setSelectValue(project, "Alpha");
			expect(window.location.search).toBe(`${query}&project=Alpha`);
			expect(filterButton(container).textContent).toBe("Filter2 active");
			expect(boardTaskIds(container)).toEqual(["ALP-301", "ALP-302"]);
			expect(container.querySelector("[role='group'][aria-label='Release 2']")).toBeNull();

			await setSelectValue(project, "beta");
			expect(search().getAll("project")).toEqual(["beta"]);
			expect(boardTaskIds(container)).toEqual(["BET-303"]);
			await click(button(container, "Switch to RU"));
			const localized = select(container, "Фильтр по проекту");
			expect(localized.textContent).toBe("ПроектSample Beta (BET)");
			expect(window.location.search).toBe(`${query}&project=beta`);
			expect(readComboboxChoices(localized)[0]).toEqual({ value: "", label: "Все" });
			await setSelectValue(localized, "");
			expect(window.location.search).toBe(query);
			expect(titles()).toEqual(allInOrder);
			await setSelectValue(localized, "Alpha");
			await click(button(container, "Сбросить фильтры"));
			expect(window.location.search).toBe("?search=orchard&lane=milestone&view=compact");
			expect(titles()).toContain(otherLabel.title);
			expect(request).not.toHaveBeenCalled();
		} finally {
			request.mockRestore();
		}
	});

	it("keeps the existing lane and stage controls and prunes selection when the project narrows the board", async () => {
		const container = renderPage("/board?lane=milestone", {
			tasks,
			statuses,
			config: {
				...config,
				hideEmptyColumns: true,
				boardStatusGroups: [
					{
						title: "Preparation",
						stages: [
							{ status: "To Do", title: "Intake" },
							{ status: "In Progress", title: "Polish" },
						],
					},
				],
			},
		});
		const group = container.querySelector<HTMLElement>(
			"[role='group'][aria-label='Release 1'] [role='group'][aria-label='Preparation']",
		);
		if (!group) throw new Error("Missing Preparation group in Release 1");
		const groupCount = () => group.querySelector(":scope > header > span")?.textContent;
		const selection = () => container.querySelector('[role="toolbar"][aria-label="Task selection"]');
		expect(groupCount()).toBe("3");
		expect(Array.from(container.querySelectorAll("h3")).some((heading) => heading.textContent === "Review")).toBe(true);
		for (const id of ["ALP-301", "BET-303"]) {
			const card = boardCard(container, id);
			if (!card) throw new Error(`Missing card ${id}`);
			await click(card, { ctrlKey: true });
		}
		expect(selection()?.textContent).toContain("2 selected");

		await click(filterButton(container));
		const project = select(container, "Filter by project");
		await setSelectValue(project, "Alpha");
		expect(Array.from(container.querySelectorAll("h3")).some((heading) => heading.textContent === "Review")).toBe(
			false,
		);
		expect(boardCard(container, "ALP-301")?.getAttribute("aria-selected")).toBe("true");
		expect(selection()?.textContent).toContain("1 selected");
		await click(button(group, "Show stages in Preparation"));
		await click(button(group, "Show only Intake"));
		expect(boardTaskIds(group)).toEqual(["ALP-301"]);
		expect(groupCount()).toBe("2");

		await setSelectValue(project, "empty");
		expect(container.textContent).toContain("No tasks match these filters");
		expect(boardTaskIds(container)).toEqual([]);
		expect(groupCount()).toBe("0");
		const resetStage = button(group, "Clear stage filter in Preparation");
		expect(resetStage.disabled).toBe(false);
		expect(resetStage.closest("[hidden]")).toBeNull();
		await click(button(container, "Clear filters"));
		expect(window.location.search).toBe("?lane=milestone");
		expect(boardTaskIds(group)).toEqual(["ALP-301"]);
		expect(groupCount()).toBe("3");
		expect(selection()).toBeNull();
		await click(resetStage);
		expect(boardTaskIds(group).sort()).toEqual(["ALP-301", "ALP-302", "BET-307"]);
	});

	it("restores a bookmarked project and shows a clearable empty result even on a board without tasks", async () => {
		const container = renderPage("/board?project=Alpha", { config, tasks: [] });
		expect(container.querySelector(quickSelector)).toBeNull();
		expect(container.textContent).toContain("No tasks match these filters");
		await click(filterButton(container));
		expect(comboboxValue(select(container, "Filter by project"))).toBe("Alpha");
		await click(button(container, "Clear filters"));
		expect(window.location.search).toBe("");
		expect(container.textContent).toContain("No tasks in this project yet");
		expect(comboboxValue(select(container, "Filter by project"))).toBe("");
	});

	it.each(["absent", "empty"])(
		"omits the project control and drops an unsupported key when the catalog is %s",
		async (catalog) => {
			const container = renderPage("/board?project=Alpha&priority=high&view=compact", {
				config: { ...config, boardProjects: catalog === "empty" ? [] : undefined },
			});
			expect(container.querySelector(quickSelector)).toBeNull();
			await click(filterButton(container));
			expect(container.querySelector(projectSelector)).toBeNull();
			expect(window.location.search).toBe("?priority=high&view=compact");
			expect(boardTaskIds(container)).toEqual(["task-101"]);
		},
	);

	it("waits through loading and errors before canonicalizing an unknown key", () => {
		const query = "?project=alpha&lane=milestone&view=compact";
		const container = renderPage(`/board${query}`, { config, isLoading: true, tasks });
		expect(container.querySelector(quickSelector)).toBeNull();
		expect(window.location.search).toBe(query);
		renderTaskRoutes({ loadError: new Error("Unavailable sample"), tasks: [] });
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Unavailable sample");
		expect(window.location.search).toBe(query);
		renderTaskRoutes({ config, tasks, statuses });
		expect(window.location.search).toBe("?lane=milestone&view=compact");
		expect(boardTaskIds(container)).toHaveLength(tasks.length);
	});

	it("does not replace the foreground task's address when its board has an unknown key", async () => {
		const query = "?project=alpha&lane=milestone&view=compact";
		const background = `/board${query}`;
		const address = `/board/TASK-301/orchard-intake${query}`;
		const container = renderPage(address, { background, isLoading: true, tasks: [] });
		renderTaskRoutes({ background, config, tasks, statuses });
		expect(boardTaskIds(container)).toHaveLength(tasks.length);
		expect(window.location.pathname + window.location.search).toBe(address);
		// Return to the same background route, as closing the task does.
		await act(async () => {
			window.history.replaceState(null, "", background);
			window.dispatchEvent(new window.PopStateEvent("popstate"));
		});
		renderTaskRoutes({ config, tasks, statuses });
		expect(window.location.search).toBe("?lane=milestone&view=compact");
		expect(boardTaskIds(container)).toHaveLength(tasks.length);
	});

	it.each(["list", "workspace", "export"] as const)(
		"ignores project in %s, including when clearing shared filters",
		async (scope) => {
			const query = "?project=Alpha&priority=medium&project=unknown&view=compact";
			const container = renderPage(`${scope === "list" ? "/tasks" : "/board"}${query}`, {
				config,
				scope: scope === "list" ? undefined : scope,
				tasks: TASKS.map((task) => ({ ...task, projectKey: task.id === "task-101" ? "Alpha" : "beta" })),
			});
			expect(scope === "list" ? await listedTaskIds(container) : boardTaskIds(container)).toHaveLength(2);
			expect(filterButton(container).textContent).toBe("Filter1 active");
			expect(window.location.search).toBe(query);
			expect(container.querySelector(quickSelector)).toBeNull();
			await click(filterButton(container));
			expect(container.querySelector(projectSelector)).toBeNull();
			await click(button(container, "Clear filters"));
			expect(window.location.search).toBe("?project=Alpha&project=unknown&view=compact");
			expect(scope === "list" ? await listedTaskIds(container) : boardTaskIds(container)).toHaveLength(4);
		},
	);
});

describe("Tasks page board", () => {
	// The cleanup preview renders stored timestamps in the viewer's timezone, so pin one.
	pinTimeZone("Asia/Tokyo");

	it("publishes every returned reorder task without a foreground refresh", async () => {
		const originalReorderTask = apiClient.reorderTask.bind(apiClient);
		const [sourceTask, siblingTask] = TASKS;
		if (!sourceTask || !siblingTask) throw new Error("Expected source and sibling tasks");
		const movedTask: Task = { ...sourceTask, status: "In Progress", ordinal: 2000 };
		const rebalancedSibling: Task = { ...siblingTask, ordinal: 3000 };
		let refreshes = 0;
		const publishedTasks: Task[] = [];
		apiClient.reorderTask = async () => ({
			success: true,
			task: movedTask,
			changedTasks: [rebalancedSibling, movedTask],
		});

		try {
			const container = renderPage("/board", {
				onRefreshData: async () => {
					refreshes += 1;
				},
				onTasksUpdated: (changedTasks) => publishedTasks.push(...changedTasks),
			});
			const targetColumn = Array.from(container.querySelectorAll("h3"))
				.find((heading) => heading.textContent === "In Progress")
				?.closest("[role='group']");
			const dropEvent = new window.Event("drop", { bubbles: true, cancelable: true });
			Object.defineProperty(dropEvent, "dataTransfer", {
				value: {
					getData: (type: string) => (type === "text/plain" ? movedTask.id : type === "text/status" ? "To Do" : ""),
				},
			});

			await act(async () => {
				targetColumn?.dispatchEvent(dropEvent);
				await Promise.resolve();
			});
			await waitFor(() => publishedTasks.length === 2);

			expect(publishedTasks).toEqual([rebalancedSibling, movedTask]);
			expect(refreshes).toBe(0);
		} finally {
			apiClient.reorderTask = originalReorderTask;
		}
	});

	it("shows only the milestone lanes that keep tasks under the active filters", async () => {
		const container = renderPage("/board?lane=milestone");
		expect(container.querySelector("[role='group'][aria-label='Release 1']")).toBeTruthy();
		expect(container.querySelector("[role='group'][aria-label='Release 2']")).toBeTruthy();

		await click(container.querySelector("button[aria-controls='task-filters']") as HTMLButtonElement);
		await setSelectValue(select(container, "Filter by assignee"), "alice");

		expect(boardTaskIds(container).sort()).toEqual(["task-101", "task-103"]);
		expect(container.querySelector("[role='group'][aria-label='Release 2']")).toBeNull();
	});

	it("shows the cards of a collapsed lane once a filter leaves it as the only lane", async () => {
		const container = renderPage("/board?lane=milestone");
		const releaseOne = container.querySelector("[role='group'][aria-label='Release 1']") as HTMLElement;
		await click(releaseOne.querySelector("button[aria-expanded='true']") as HTMLButtonElement);
		expect(boardTaskIds(container)).not.toContain("task-101");

		await click(container.querySelector("button[aria-controls='task-filters']") as HTMLButtonElement);
		await setSelectValue(select(container, "Filter by milestone"), "m-1");

		expect(boardTaskIds(container).sort()).toEqual(["task-101", "task-103"]);
	});

	it("lets milestone lanes be turned off when no task has a milestone", async () => {
		const container = renderPage("/board?lane=milestone", {
			tasks: [createTask({ id: "task-1" }), createTask({ id: "task-2", status: "Done" })],
		});
		const lanes = button(container, "Milestone lanes");
		expect(lanes.getAttribute("aria-pressed")).toBe("true");
		expect(lanes.disabled).toBe(false);

		await click(lanes);

		expect(search().has("lane")).toBe(false);
		expect(lanes.getAttribute("aria-pressed")).toBe("false");
		expect(lanes.disabled).toBe(true);
	});

	it("keeps the milestone filter when the lanes change", async () => {
		const container = renderPage("/board?milestone=m-1");

		await click(button(container, "Milestone lanes"));

		expect(search().get("lane")).toBe("milestone");
		expect(search().get("milestone")).toBe("m-1");
		expect(boardTaskIds(container).sort()).toEqual(["task-101", "task-103"]);
	});

	const milestoneToggle = (container: HTMLElement, name: string) => {
		const toggle = Array.from(container.querySelectorAll<HTMLButtonElement>("button[aria-expanded]")).find(
			(element) => element.textContent?.startsWith(name),
		);
		if (!toggle) throw new Error(`Missing milestone toggle: ${name}`);
		return toggle;
	};

	it("groups only finished milestones using the configured final status and keeps their cards accessible", async () => {
		const container = renderPage("/board?lane=milestone", {
			statuses: ["Open", "Done", "Closed"],
			tasks: [
				createTask({ id: "task-1", title: "Waiting for closure", milestone: "m-1", status: "DONE" }),
				createTask({ id: "task-2", title: "Ready to ship", milestone: "m-2", status: "CLOSED" }),
			],
		});
		const history = milestoneToggle(container, "Completed milestones");
		expect(history.getAttribute("aria-expanded")).toBe("false");
		expect(history.textContent).toContain("1");
		expect(boardTaskIds(container)).toEqual(["task-1"]);
		await click(history);
		expect(boardTaskIds(container)).toEqual(["task-1"]);
		const laneHeaders = Array.from(container.querySelectorAll("button[aria-expanded]"));
		for (const [milestone, progress] of [["Release 1", "0%"], ["Release 2", "100%"]] as const) {
			const header = laneHeaders.find((element) => element.textContent?.includes(milestone));
			expect(header?.textContent).toContain(progress);
		}
		await click(milestoneToggle(container, "Release 2"));
		expect(boardTaskIds(container)).toEqual(["task-1", "task-2"]);
	});

	const milestoneCards = [
		createTask({ id: "task-1", title: "Email receipts", milestone: "m-1", status: "Done" }),
		createTask({ id: "task-2", title: "Email labels", milestone: "m-2", status: "Done" }),
		createTask({ id: "task-3", title: "Test refunds", milestone: "m-2" }),
	];

	it("reveals search results across closed lanes without changing milestone progress or normal folds", async () => {
		const container = renderPage("/board?lane=milestone", { tasks: milestoneCards });
		await click(milestoneToggle(container, "Release 2"));
		const field = container.querySelector("input[aria-label='Search tasks']") as HTMLInputElement;
		await typeInto(field, "Email");
		expect(boardTaskIds(container)).toEqual(["task-2", "task-1"]);
		expect(milestoneToggle(container, "Release 2").textContent).toContain("50%");
		await click(milestoneToggle(container, "Completed milestones"));
		await typeInto(field, "receipts");
		expect(boardTaskIds(container)).toEqual(["task-1"]);
		await typeInto(field, "");
		expect(milestoneToggle(container, "Completed milestones").getAttribute("aria-expanded")).toBe("false");
		expect(milestoneToggle(container, "Release 2").getAttribute("aria-expanded")).toBe("false");
	});

	it("keeps whole-milestone progress in search and opens the linked board with its name and cards", async () => {
		const container = renderPage("/milestones", { tasks: milestoneCards });
		await typeInto(container.querySelector("input[aria-label='Search tasks']") as HTMLInputElement, "Email");
		expect(container.textContent).toContain("50%");
		expect(container.textContent).not.toContain("Test refunds");
		const link = container.querySelector("a[href='/board?lane=milestone&milestone=m-1']");
		expect(link).toBeTruthy();
		await click(link as HTMLAnchorElement);
		expect(milestoneToggle(container, "Release 1").getAttribute("aria-expanded")).toBe("true");
		expect(boardTaskIds(container)).toEqual(["task-1"]);
		expect(container.textContent).not.toContain("Completed milestones");
	});

	it("keeps a just-finished lane in place until the next visit and opens a reopened milestone on a live update", async () => {
		const container = renderPage("/board?lane=milestone", { tasks: milestoneCards });
		const activeHeader = milestoneToggle(container, "Release 2");
		const finished = milestoneCards.map((task) => ({ ...task, status: "Done" }));
		renderTaskRoutes({ tasks: finished });
		expect(milestoneToggle(container, "Release 2")).toBe(activeHeader);
		expect(activeHeader.textContent).toContain("100%");
		expect(boardTaskIds(container)).toContain("task-3");

		await click(layoutLink(container, "List"));
		await click(layoutLink(container, "Board"));
		expect(milestoneToggle(container, "Completed milestones").textContent).toContain("2");
		expect(boardTaskIds(container)).toEqual([]);
		// A keyboard user had inspected the completed milestone, then closed it before the live update.
		const closedHeader = milestoneToggle(container, "Release 2");
		closedHeader.focus();
		await click(closedHeader);
		await click(closedHeader);
		renderTaskRoutes({ tasks: milestoneCards });
		expect(boardTaskIds(container)).toEqual(["task-3", "task-2"]);
		expect(document.activeElement).toBe(milestoneToggle(container, "Release 2"));
		expect(milestoneToggle(container, "Completed milestones").textContent).toContain("1");
	});

	it("offers cleanup on the final configured status in both layouts when it is not named Done", async () => {
		const options = {
			statuses: ["To Do", "Review", "Closed"],
			tasks: [createTask({ id: "task-200", title: "Closed task", status: "Closed" })],
		};
		const board = renderPage("/board", options);
		expect(board.querySelectorAll("button[aria-label='Clean up old tasks']")).toHaveLength(1);

		await click(layoutLink(board, "List"));
		expect(board.querySelectorAll("button[aria-label='Clean up old tasks']")).toHaveLength(1);
		act(() => activeRoot?.unmount());

		// Without the final status on screen there is nothing to clean up.
		const reviewOnly = renderPage("/tasks?status=Review", options);
		expect(reviewOnly.querySelector("button[aria-label='Clean up old tasks']")).toBeNull();
	});

	it("uses the configured date format in the cleanup preview", async () => {
		const originalGetCleanupPreview = apiClient.getCleanupPreview.bind(apiClient);
		apiClient.getCleanupPreview = async (age) => {
			expect(age).toBe(1);
			return {
				count: 1,
				tasks: [{ id: "task-200", title: "Closed task", createdDate: "2026-02-09 06:01" }],
			};
		};

		try {
			const container = renderPage("/board", {
				statuses: ["To Do", "Review", "Closed"],
				tasks: [createTask({ id: "task-200", title: "Closed task", status: "Closed" })],
				dateFormat: "dd/mm/yyyy",
			});

			await click(button(container, "Clean up old tasks"));
			await click(button(container, "1 day"));

			await waitFor(() => (container.textContent ?? "").includes("09/02/2026 15:01"));
			expect(container.textContent).not.toContain("2026-02-09 06:01");
			const renderedDate = Array.from(container.querySelectorAll("span[title]")).find(
				(element) => element.textContent === "09/02/2026 15:01",
			);
			expect(renderedDate?.getAttribute("title")).toBe("09/02/2026 06:01 (UTC)");
		} finally {
			apiClient.getCleanupPreview = originalGetCleanupPreview;
		}
	});
});

describe("List task links", () => {
	it.each([
		["Ctrl", { ctrlKey: true }],
		["Cmd", { metaKey: true }],
	] as const)("leaves a %s-click on a title link and on its row to the browser", (_key, modifier) => {
		const opened: string[] = [];
		const container = renderPage("/tasks", { onOpenTask: (task) => opened.push(task.id) });
		const title = container.querySelector("li a[aria-label^='Open task-101:']") as HTMLAnchorElement;
		const row = title.closest("li > div") as HTMLElement;
		// A listener on the window runs after the app's own handlers: it records whether the app took the click, then
		// stops jsdom from trying to follow the link, which it cannot do.
		const preventedByApp: boolean[] = [];
		window.addEventListener("click", (event) => {
			preventedByApp.push(event.defaultPrevented);
			event.preventDefault();
		});

		for (const target of [title, row]) {
			act(() => {
				target.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, ...modifier }));
			});
		}

		expect(preventedByApp).toEqual([false, false]);
		expect(opened).toEqual([]);
		expect(window.location.pathname).toBe("/tasks");
	});

	it("switches between Active, Completed, and Archived task state tabs on the list page", async () => {
		const originalFetchTasks = apiClient.fetchTasks;
		const requestedStates: string[] = [];
		apiClient.fetchTasks = (async (options?: { state?: string }) => {
			requestedStates.push(options?.state ?? "active");
			if (options?.state === "completed") {
				return [createTask({ id: "task-201", title: "Shipped auth flow", status: "Done", source: "archived" })];
			}
			if (options?.state === "archived") {
				return [createTask({ id: "task-202", title: "Parked spike idea", status: "To Do", source: "archived" })];
			}
			return TASKS;
		}) as typeof apiClient.fetchTasks;

		try {
			const container = renderPage("/tasks");
			expect(container.textContent).toContain("Fix login bug");

			await click(button(container, "Completed"));
			await waitFor(() => (container.textContent ?? "").includes("Shipped auth flow"));
			expect(window.location.search).toBe("?state=completed");
			expect(container.textContent).not.toContain("Parked spike idea");

			await click(button(container, "Archived"));
			await waitFor(() => (container.textContent ?? "").includes("Parked spike idea"));
			expect(window.location.search).toBe("?state=archived");
			expect(container.textContent).not.toContain("Shipped auth flow");
			expect(requestedStates).toEqual(["completed", "archived"]);
		} finally {
			apiClient.fetchTasks = originalFetchTasks;
		}
	});

	it("says what an empty Completed or Archived tab is missing instead of calling the project empty", async () => {
		const originalFetchTasks = apiClient.fetchTasks;
		apiClient.fetchTasks = (async () => []) as typeof apiClient.fetchTasks;

		try {
			const container = renderPage("/tasks", { tasks: [] });
			expect(container.textContent).toContain("No tasks yet");

			await click(button(container, "Completed"));
			await waitFor(() => (container.textContent ?? "").includes("off the board"));
			// The text names the cleanup by its button, the one that moves finished tasks to Completed.
			expect(container.textContent).toContain("Clean up old tasks");
			expect(container.textContent).not.toContain("No tasks yet");

			await click(button(container, "Archived"));
			await waitFor(() => (container.textContent ?? "").includes("No archived tasks"));
			expect(container.textContent).not.toContain("No tasks yet");
		} finally {
			apiClient.fetchTasks = originalFetchTasks;
		}
	});
});
