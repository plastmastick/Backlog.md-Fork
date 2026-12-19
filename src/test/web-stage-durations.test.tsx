import { afterEach, beforeEach, expect, it, spyOn } from "bun:test";
import { JSDOM } from "jsdom";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import { computeProjectStatistics } from "../core/statistics";
import type { Task } from "../types";
import { calculateStageDurations, type StageDurationSnapshot } from "../utils/stage-durations";
import Statistics from "../web/components/Statistics";
import TaskDetails from "../web/components/TaskDetails";
import { BrowserAccessProvider } from "../web/contexts/BrowserAccessContext";
import { I18nProvider } from "../web/contexts/I18nContext";
import { ThemeProvider } from "../web/contexts/ThemeContext";
import { WorkspaceProvider } from "../web/contexts/WorkspaceContext";
import { ApiClient, apiClient } from "../web/lib/api";

const createdDate = "2026-02-01T09:00:00Z";
const referenceTime = Date.parse("2026-02-01T09:00:30.000Z");
const statuses = ["Queue", "Planning", "DEV", "Done"];

function taskFixture(id: string, fields: Partial<Task> = {}): Task {
	return {
		id,
		title: `Sample ${id}`,
		status: "Queue",
		assignee: [],
		labels: [],
		dependencies: [],
		createdDate,
		...fields,
	};
}

function stage(status: string, hour: number, initial?: true) {
	return { status, enteredAt: `2026-02-01T${String(hour).padStart(2, "0")}:00:00.000Z`, initial };
}

const finished = taskFixture("DEMO-1", {
	status: "Done",
	assignee: ["@other", "@Sample"],
	taskAnalyst: "@Sample",
	statusHistory: [
		stage("queue", 9, true),
		stage("Planning", 10),
		stage("DEV", 12),
		stage("Planning", 13),
		stage("DEV", 14),
		stage("Done", 16),
	],
});
const second = taskFixture("DEMO-2", {
	title: "Short completed flow",
	status: "Done",
	taskDeveloper: "@sample",
	taskTester: "@SAMPLE",
	assignee: ["@sample-extra"],
	statusHistory: [stage("Queue", 9, true), stage("DEV", 12), stage("Done", 13)],
});
const active = taskFixture("DEMO-3", {
	title: "Partial history sample",
	status: "Old stage",
	statusHistory: [stage("Queue", 9), stage("Old stage", 9)],
});
const legacy = taskFixture("DEMO-4");
const snapshot: StageDurationSnapshot = {
	statuses: [...statuses, "Old stage"],
	tasks: [finished, second, active, legacy].map((task) => ({
		...task,
		metrics: calculateStageDurations(task, referenceTime),
	})),
};

let dom: JSDOM;
let root: Root;

beforeEach(() => {
	dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost" });
	Object.assign(globalThis, {
		IS_REACT_ACT_ENVIRONMENT: true,
		window: dom.window,
		document: dom.window.document,
		navigator: dom.window.navigator,
		localStorage: dom.window.localStorage,
		HTMLElement: dom.window.HTMLElement,
	});
	window.matchMedia = () =>
		({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
	root = createRoot(document.querySelector("#root") as HTMLElement);
});

afterEach(() => {
	act(() => root.unmount());
	dom.window.close();
});

const url = "/statistics?tab=stage-durations&days=14&assignee=unrelated";

async function render(children: ReactNode, useRussian = true) {
	await act(async () => {
		root.render(
			<MemoryRouter initialEntries={[url]}>
				<ThemeProvider>
					{useRussian ? <I18nProvider initialPreference="ru">{children}</I18nProvider> : children}
				</ThemeProvider>
			</MemoryRouter>,
		);
	});
}

function region(label: string) {
	const element = document.querySelector<HTMLElement>(`section[aria-label="${label}"]`);
	if (!element) throw new Error(`Missing region: ${label}`);
	return element;
}

function measurement(region: Element, label: string) {
	return [...region.querySelectorAll("dt")].find((cell) => cell.textContent === label)?.nextElementSibling;
}

function verifyAverage(label: string, duration: string, count: number, incomplete = 0) {
	const result = measurement(region("Средние длительности"), label);
	expect(result?.firstElementChild?.textContent).toBe(duration);
	expect(result?.lastElementChild?.textContent).toBe(
		`Задач: ${count}${incomplete ? ` · с неполной историей: ${incomplete}` : ""}`,
	);
}

function selectByLabel(label: string) {
	const select = [...document.querySelectorAll("label")]
		.find((element) => element.firstElementChild?.textContent === label)
		?.querySelector("select");
	if (!select) throw new Error(`Missing select: ${label}`);
	return select;
}

async function choose(label: string, value: string) {
	const select = selectByLabel(label);
	await act(async () => {
		select.value = value;
		select.dispatchEvent(new window.Event("change", { bubbles: true }));
	});
	expect(select.value).toBe(value);
}

function taskSearch() {
	const input = document.querySelector<HTMLInputElement>('input[role="combobox"]#stage-duration-task');
	if (!input) throw new Error("Missing task search input");
	return input;
}

async function searchTask(text: string) {
	const input = taskSearch();
	await act(async () => {
		input.focus();
		Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), "value")?.set?.call(input, text);
		input.dispatchEvent(new window.Event("input", { bubbles: true }));
	});
	return input;
}

function matchingTasks() {
	return [...document.querySelectorAll<HTMLElement>('[role="listbox"] [role="option"]')];
}

async function chooseTask(query: string, task: Task) {
	await searchTask(query);
	const label = `${task.id} · ${task.title}`;
	const option = matchingTasks().find((item) => item.textContent === label);
	if (!option) throw new Error(`Missing task option: ${label}`);
	await act(async () => option.click());
	expect(taskSearch().value).toBe(label);
}

it("averages DEV per task after adding 10 and 20 minute visits", async () => {
	const tasks = [[0, 10, 15, 35], [0, 10]].map((minutes, index) => {
		const task = taskFixture(`DEMO-${index + 1}`, {
			status: "Done",
			statusHistory: minutes.map((minute, i) => ({
				status: i === minutes.length - 1 ? "Done" : i === 1 ? "Planning" : "DEV",
				enteredAt: new Date(Date.parse(createdDate) + minute * 60000).toISOString(),
			})),
		});
		return { ...task, metrics: calculateStageDurations(task) };
	});
	const durations = spyOn(apiClient, "fetchStageDurations").mockResolvedValue({ statuses, tasks });
	const participants = spyOn(apiClient, "fetchParticipants").mockResolvedValue([]);
	try {
		await render(<Statistics statuses={statuses} />, false);
		expect(measurement(region("Average durations"), "DEV")?.firstElementChild?.textContent).toBe("20 min");
	} finally {
		durations.mockRestore();
		participants.mockRestore();
	}
});

it("uses English by default on the Statistics tab and the task page", async () => {
	const fetchDurations = spyOn(apiClient, "fetchStageDurations").mockResolvedValue(snapshot);
	const participants = spyOn(apiClient, "fetchParticipants").mockResolvedValue([]);
	try {
		await render(
			<>
				<Statistics statuses={statuses} />
				<TaskDetails task={active} onClose={() => {}} />
			</>,
			false,
		);
		expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
			"Stage durations & deadlines",
		);
		const averages = region("Average durations");
		expect(measurement(averages, "Queue")?.firstElementChild?.textContent).toBe("1 h 20 min");
		expect(measurement(averages, "Queue")?.lastElementChild?.textContent).toBe("Tasks: 3 · with incomplete history: 1");
		const guide = [...document.querySelectorAll("summary")].find((item) => item.textContent === "How to read this dashboard");
		await act(async () => guide?.click());
		expect(guide?.closest("details")?.open).toBe(true);
		expect(guide?.closest("details")?.textContent).toContain("A measured zero counts toward the average");
		await chooseTask(active.id, active);
		expect(region("Task metrics").querySelector("a")?.textContent).toBe(`Open ${active.id}`);
		const summary = [...document.querySelectorAll("summary")].find((item) => item.textContent === "Stage durations");
		expect(summary?.closest("details")?.textContent).toContain("Incomplete history");
	} finally {
		fetchDurations.mockRestore();
		participants.mockRestore();
	}
});

it("keeps all-history averages, four independent role filters, and task selection separate", async () => {
	const fetchDurations = spyOn(apiClient, "fetchStageDurations").mockResolvedValue(snapshot);
	const fetchStatistics = spyOn(apiClient, "fetchStatistics").mockRejectedValue(new Error("Unexpected period query"));
	try {
		await render(<Statistics statuses={statuses} />);
		expect(document.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toBe(
			"Длительность этапов и сроки",
		);
		expect(fetchDurations).toHaveBeenCalledTimes(1);
		expect(fetchStatistics).not.toHaveBeenCalled();
		expect(document.body.textContent).not.toContain("14d");
		expect(document.body.textContent).not.toContain("Filter: assignee");
		verifyAverage("Queue", "1 ч 20 мин", 3, 1);
		verifyAverage("Planning", "3 ч", 1);
		verifyAverage("DEV", "2 ч", 2);
		verifyAverage("Old stage", "Нет данных", 0);
		verifyAverage("Идея → старт", "3 ч", 2);
		verifyAverage("Идея → окончание", "5 ч 30 мин", 2);

		for (const [label, expected] of [
			["Исполнитель", "7 ч"],
			["Аналитик", "7 ч"],
			["Разработчик", "4 ч"],
			["Тестировщик", "4 ч"],
		] as const) {
			await choose(label, "@sample");
			verifyAverage("Идея → окончание", expected, 1);
			await choose(label, "");
		}

		await choose("Исполнитель", "@sample");
		await choose("Разработчик", "@sample");
		verifyAverage("Идея → окончание", "Нет данных", 0);
		await chooseTask(finished.id, finished);
		verifyAverage("Идея → окончание", "Нет данных", 0);
		const selected = region("Показатели задачи");
		expect(measurement(selected, "Идея → окончание")?.textContent).toBe("7 ч");
		expect(selected.textContent).not.toContain("Текущий этап");
		expect(selected.querySelector("a")?.getAttribute("href")).toContain(finished.id);
		expect(fetchDurations).toHaveBeenCalledTimes(1);
	} finally {
		fetchDurations.mockRestore();
		fetchStatistics.mockRestore();
	}
});

it("renders the same fixed-clock metrics in the task page and Statistics picker, distinguishing zero and unknown", async () => {
	const clock = spyOn(Date, "now").mockReturnValue(referenceTime);
	const fetchDurations = spyOn(apiClient, "fetchStageDurations").mockResolvedValue(snapshot);
	const participants = spyOn(apiClient, "fetchParticipants").mockResolvedValue([]);
	try {
		await render(
			<>
				<Statistics statuses={statuses} />
				<TaskDetails task={active} onClose={() => {}} />
			</>,
		);
		await chooseTask(active.id, active);
		const selected = region("Показатели задачи");
		const summary = [...document.querySelectorAll("summary")].find(
			(element) => element.textContent === "Длительность этапов",
		);
		expect(summary).toBeDefined();
		await act(async () => summary?.click());
		const taskPanel = summary?.closest("details");
		if (!taskPanel) throw new Error("Missing metrics in task page");
		for (const [label, expected] of [
			["Queue", "0 мин"],
			["Текущий этап: Old stage", "< 1 мин"],
			["Идея → старт", "Нет данных"],
			["Идея → окончание", "Нет данных"],
		] as const) {
			expect(measurement(selected, label)?.textContent).toBe(expected);
			expect(measurement(taskPanel, label)?.textContent).toBe(expected);
		}
		expect(selected.textContent).toContain("Неполная история");
		expect(taskPanel.textContent).toContain("Неполная история");
		await chooseTask(legacy.id, legacy);
		expect(selected.textContent).toContain("Нет данных");
		expect(selected.textContent).not.toContain("Неполная история");
	} finally {
		clock.mockRestore();
		fetchDurations.mockRestore();
		participants.mockRestore();
	}
});

it("filters the task picker by ID and title, supports keyboard selection, and leaves averages unchanged", async () => {
	const fetchDurations = spyOn(apiClient, "fetchStageDurations").mockResolvedValue(snapshot);
	try {
		await render(<Statistics statuses={statuses} />);
		await chooseTask("demo-1", finished);
		await searchTask("missing-task");
		expect(matchingTasks()).toHaveLength(0);
		expect(document.querySelector('[role="status"]')?.textContent).toBe("Задачи не найдены");
		expect(measurement(region("Показатели задачи"), "Идея → окончание")?.textContent).toBe("7 ч");
		const input = await searchTask("COMPLETED FLOW");
		expect(matchingTasks().map((option) => option.textContent)).toEqual([`${second.id} · ${second.title}`]);
		for (const key of ["ArrowDown", "Enter"]) {
			await act(async () => input.dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true })));
		}
		expect(input.value).toBe(`${second.id} · ${second.title}`);
		expect(measurement(region("Показатели задачи"), "Идея → окончание")?.textContent).toBe("4 ч");
		const clear = [...region("Показатели задачи").querySelectorAll("button")].find((button) => button.textContent === "Сбросить");
		await act(async () => clear?.click());
		expect(input.value).toBe("");
		expect(region("Показатели задачи").querySelector("a")).toBeNull();
		verifyAverage("Идея → окончание", "5 ч 30 мин", 2);
		expect(fetchDurations).toHaveBeenCalledTimes(1);
	} finally {
		fetchDurations.mockRestore();
	}
});

it("shows a failed read separately from an empty project and retries the unparameterized project GET", async () => {
	const requests = spyOn(globalThis, "fetch")
		.mockResolvedValueOnce(Response.json({ error: "read failure" }, { status: 500 }))
		.mockResolvedValueOnce(Response.json({ statuses, tasks: [] }));
	try {
		await render(<Statistics statuses={statuses} />);
		expect(document.querySelector("[role='alert']")?.textContent).toContain("Не удалось загрузить");
		expect(document.body.textContent).not.toContain("Нет данных");
		const retry = [...document.querySelectorAll("button")].find((button) => button.textContent === "Повторить");
		await act(async () => retry?.click());
		expect(requests.mock.calls.map(([url]) => url)).toEqual(["/api/stage-durations", "/api/stage-durations"]);
		verifyAverage("Идея → окончание", "Нет данных", 0);
		expect(taskSearch().disabled).toBe(true);
	} finally {
		requests.mockRestore();
	}
});

it("shows and requests durations in a mounted project but not in aggregate or static export views", async () => {
	const requests = spyOn(globalThis, "fetch").mockResolvedValueOnce(Response.json(snapshot));
	const fetchStatistics = spyOn(apiClient, "fetchStatistics").mockResolvedValue(
		computeProjectStatistics({ tasks: [], statuses }),
	);
	const rootParticipants = spyOn(apiClient, "fetchParticipants").mockResolvedValue([]);
	const participants = spyOn(ApiClient.prototype, "fetchParticipants").mockResolvedValue([]);
	try {
		const content = (
			<>
				<Statistics statuses={statuses} />
				<TaskDetails task={active} onClose={() => {}} />
			</>
		);
		await render(<WorkspaceProvider projects={[]}>{content}</WorkspaceProvider>);
		expect(document.body.textContent).not.toContain("Длительность этапов");
		expect(requests).not.toHaveBeenCalled();
		await render(
			<WorkspaceProvider projects={[]} selectedId="sample">
				<BrowserAccessProvider projectId="sample">{content}</BrowserAccessProvider>
			</WorkspaceProvider>,
		);
		verifyAverage("Queue", "1 ч 20 мин", 3, 1);
		expect([...document.querySelectorAll("summary")].some((item) => item.textContent === "Длительность этапов")).toBe(
			true,
		);
		await render(
			<BrowserAccessProvider
				snapshot={{
					version: "test",
					config: { projectName: "Sample", statuses, labels: [], dateFormat: "yyyy-mm-dd" },
				}}
			>
				{content}
			</BrowserAccessProvider>,
		);
		expect(document.body.textContent).not.toContain("Длительность этапов");
		expect(requests.mock.calls.map(([url]) => url)).toEqual(["/projects/sample/api/stage-durations"]);
	} finally {
		requests.mockRestore();
		fetchStatistics.mockRestore();
		rootParticipants.mockRestore();
		participants.mockRestore();
	}
});
