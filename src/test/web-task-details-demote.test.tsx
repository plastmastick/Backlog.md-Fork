import { afterEach, describe, expect, it } from "bun:test";
import { EditorView } from "@codemirror/view";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { Task } from "../types/index.ts";
import TaskDetails from "../web/components/TaskDetails.tsx";
import { I18nProvider, useI18n } from "../web/contexts/I18nContext.tsx";
import { ThemeProvider } from "../web/contexts/ThemeContext.tsx";
import { ApiError, apiClient, NetworkError } from "../web/lib/api.ts";

let root: Root | null = null;
let dom: JSDOM | null = null;

const localTask: Task = {
	id: "BACK-419",
	title: "Demote action",
	status: "To Do",
	assignee: [],
	labels: [],
	dependencies: [],
	createdDate: "2026-01-01",
	source: "local",
};

function setupDom(): HTMLElement {
	dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
		url: "http://localhost",
	});
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	globalThis.window = dom.window as unknown as Window & typeof globalThis;
	globalThis.document = dom.window.document as Document;
	globalThis.navigator = dom.window.navigator as Navigator;
	globalThis.localStorage = dom.window.localStorage;
	globalThis.Element = dom.window.Element;
	globalThis.HTMLElement = dom.window.HTMLElement;
	globalThis.HTMLInputElement = dom.window.HTMLInputElement;
	globalThis.HTMLTextAreaElement = dom.window.HTMLTextAreaElement;
	globalThis.requestAnimationFrame = (callback: FrameRequestCallback) => window.setTimeout(callback, 0);
	globalThis.cancelAnimationFrame = (handle: number) => window.clearTimeout(handle);
	window.matchMedia = () =>
		({
			matches: false,
			media: "",
			onchange: null,
			addListener: () => {},
			removeListener: () => {},
			addEventListener: () => {},
			removeEventListener: () => {},
			dispatchEvent: () => false,
		}) as MediaQueryList;

	const container = document.getElementById("root");
	if (!container) throw new Error("Missing test root");
	root = createRoot(container);
	return container;
}

// Renders the task page for `task`, or nothing for null: the page closed.
function SetRussian() {
	const { setPreference } = useI18n();
	return <button type="button" onClick={() => setPreference("ru")}>Switch to RU</button>;
}

async function renderPage(
	task: Task | null,
	props: {
		isDraftMode?: boolean;
		onClose?: () => void;
		onSaved?: () => Promise<void> | void;
		languageTest?: boolean;
	} = {},
): Promise<void> {
	await act(async () => {
		const page = (
			<MemoryRouter initialEntries={[task ? `/tasks/${task.id}` : "/tasks"]}>
				<ThemeProvider>
					{task && (
						<TaskDetails
							task={task}
							isDraftMode={props.isDraftMode}
							onClose={props.onClose ?? (() => {})}
							onSaved={props.onSaved}
							onArchive={() => {}}
						/>
					)}
				</ThemeProvider>
			</MemoryRouter>
		);
		root?.render(props.languageTest ? <I18nProvider initialPreference="en"><SetRussian />{page}</I18nProvider> : page);
		await Promise.resolve();
	});
}

const moreActionsButton = (container: HTMLElement) =>
	container.querySelector<HTMLButtonElement>("button[aria-label='More actions']");

// The Demote to draft action of the More actions menu, which this opens; undefined when the task does not offer it.
async function findDemoteAction(container: HTMLElement): Promise<HTMLButtonElement | undefined> {
	const menuButton = moreActionsButton(container);
	if (!menuButton) return undefined;
	if (menuButton.getAttribute("aria-expanded") !== "true") await click(menuButton);
	return Array.from(container.querySelectorAll<HTMLButtonElement>("[role='menuitem']")).find(
		(item) => item.textContent === "Demote to draft",
	);
}

async function click(element: Element): Promise<void> {
	await act(async () => {
		element.dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
		await Promise.resolve();
	});
}

async function waitFor(predicate: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 20; attempt += 1) {
		if (predicate()) return;
		await act(async () => {
			await new Promise((resolve) => setTimeout(resolve, 0));
		});
	}
	throw new Error("Condition was not met");
}

afterEach(() => {
	if (root) {
		act(() => root?.unmount());
		root = null;
	}
	dom?.window.close();
	dom = null;
});

describe("Web task demotion from the task page", () => {
	it("translates the four Markdown field names without remounting editors or losing unsaved edits", async () => {
		const container = setupDom();
		const fields = [
			{ en: "Description", ru: "Описание", markdown: "Sample `Markdown` description." },
			{ en: "Implementation plan", ru: "План реализации", markdown: "1. Review the sample." },
			{ en: "Implementation notes", ru: "Заметки о реализации", markdown: "- Sample **note**." },
			{ en: "Final summary", ru: "Итоговая сводка", markdown: "Sample *result*." },
		];
		await renderPage(localTask, { languageTest: true });
		const edit = [...container.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Edit");
		if (!edit) throw new Error("Missing edit action");
		await click(edit);
		for (const field of fields) {
			const toggle = [...container.querySelectorAll('button[aria-expanded="false"]')].find(item => item.textContent?.includes(field.en));
			if (toggle) await click(toggle as HTMLButtonElement);
		}
		const editorByName = (name: string) => container.querySelector<HTMLElement>(`.cm-content[aria-label="${name}"]`);
		const editors = fields.map((field) => {
			const element = editorByName(field.en);
			const view = element && EditorView.findFromDOM(element);
			if (!element || !view) throw new Error(`Missing editor: ${field.en}`);
			return { ...field, element, view };
		});
		await act(async () => {
			for (const { view, markdown } of editors) {
				view.dispatch({ changes: { from: 0, insert: markdown }, selection: { anchor: markdown.length } });
			}
		});
		const language = [...container.querySelectorAll("button")].find((item) => item.textContent === "Switch to RU");
		if (!language) throw new Error("Missing language switch");
		await click(language);
		for (const { ru, markdown, element, view } of editors) {
			expect(editorByName(ru)).toBe(element);
			expect(EditorView.findFromDOM(element)).toBe(view);
			expect(view.state.doc.toString()).toBe(markdown);
			expect(view.state.selection.main.anchor).toBe(markdown.length);
		}
	});

	it("shows the action for a local active task", async () => {
		const container = setupDom();
		await renderPage(localTask);

		expect(await findDemoteAction(container)).toBeTruthy();
	});

	it("hides the action when demotion is not applicable", async () => {
		const container = setupDom();
		const inapplicable: Array<{ task: Task; isDraftMode?: boolean }> = [
			{ task: { ...localTask, id: "DRAFT-1", status: "Draft" }, isDraftMode: true },
			{ task: { ...localTask, id: "DRAFT-419", status: "Draft", filePath: "backlog/drafts/draft-419 - Sample.md" } },
			{ task: { ...localTask, source: "archived" } },
			{ task: { ...localTask, source: "local-branch", branch: "tasks/elsewhere" } },
		];

		for (const candidate of inapplicable) {
			await renderPage(candidate.task, { isDraftMode: candidate.isDraftMode });
			expect(await findDemoteAction(container), candidate.task.id).toBeUndefined();
		}
	});

	it("shows the action for an active task whose configured prefix is DRAFT", async () => {
		const container = setupDom();
		await renderPage({ ...localTask, id: "DRAFT-419" });

		expect(await findDemoteAction(container)).toBeTruthy();
		expect(container.querySelector("#history")).not.toBeNull();
	});

	it("requires confirmation before calling the API", async () => {
		const container = setupDom();
		let apiCalls = 0;
		const originalDemoteTask = apiClient.demoteTask.bind(apiClient);
		apiClient.demoteTask = async () => {
			apiCalls += 1;
			return { success: true, cleanedRecordIds: [], notCleaned: [] };
		};
		window.confirm = () => false;

		try {
			await renderPage(localTask);
			await click((await findDemoteAction(container)) as HTMLButtonElement);
			expect(apiCalls).toBe(0);
		} finally {
			apiClient.demoteTask = originalDemoteTask;
		}
	});

	it("refreshes tasks and drafts before closing after success", async () => {
		const container = setupDom();
		const events: string[] = [];
		const originalDemoteTask = apiClient.demoteTask.bind(apiClient);
		apiClient.demoteTask = async (id) => {
			events.push(`api:${id}`);
			return { success: true, cleanedRecordIds: [], notCleaned: [] };
		};
		window.confirm = () => true;
		window.addEventListener("drafts-updated", () => events.push("drafts"), { once: true });

		try {
			await renderPage(localTask, {
				onSaved: async () => {
					events.push("saved");
				},
				onClose: () => events.push("closed"),
			});
			await click((await findDemoteAction(container)) as HTMLButtonElement);
			await waitFor(() => events.includes("closed"));

			expect(events).toEqual(["api:BACK-419", "drafts", "saved", "closed"]);
		} finally {
			apiClient.demoteTask = originalDemoteTask;
		}
	});

	it("keeps the page open and reports an API failure", async () => {
		const container = setupDom();
		let closeCalls = 0;
		const originalDemoteTask = apiClient.demoteTask.bind(apiClient);
		apiClient.demoteTask = async () => {
			throw new Error("Demotion failed");
		};
		window.confirm = () => true;

		try {
			await renderPage(localTask, { onClose: () => closeCalls++ });
			await click((await findDemoteAction(container)) as HTMLButtonElement);
			await waitFor(() => container.textContent?.includes("Demotion failed") ?? false);

			expect(closeCalls).toBe(0);
			expect(moreActionsButton(container)?.disabled).toBe(false);
			expect(container.querySelector("[role='alert']")?.textContent).toContain("Demotion failed");
		} finally {
			apiClient.demoteTask = originalDemoteTask;
		}
	});

	it("points to stale dependent references when cleanup fails after demotion", async () => {
		const container = setupDom();
		let alertMessage = "";
		let closeCalls = 0;
		const originalDemoteTask = apiClient.demoteTask.bind(apiClient);
		apiClient.demoteTask = async () => {
			throw new ApiError("dependent file is not writable", 500, "Internal Server Error", {
				demotionState: "moved",
				demotionFailureCause: "cleanup",
			});
		};
		window.confirm = () => true;
		window.alert = (message) => {
			alertMessage = String(message);
		};

		try {
			await renderPage(localTask, { onClose: () => closeCalls++ });
			await click((await findDemoteAction(container)) as HTMLButtonElement);
			await waitFor(() => closeCalls === 1);

			expect(alertMessage).toContain("dependent tasks may still reference it");
			expect(alertMessage).not.toContain("Git commit");
		} finally {
			apiClient.demoteTask = originalDemoteTask;
		}
	});

	it.each([
		[new NetworkError(), "Ответ о переносе не получен", "Могут остаться и задача, и черновик"],
		[new ApiError("Sample original diagnostic", 500, "Internal Server Error", { demotionState: "partial" }), "Могут остаться и задача, и черновик", "Ответ о переносе не получен"],
	] as const)("uses the current language when demotion fails with %s", async (failure, expected, other) => {
		const container = setupDom();
		const original = apiClient.demoteTask;
		let reject: (error: unknown) => void = () => {};
		let requests = 0;
		const events: string[] = [];
		apiClient.demoteTask = () => {
			requests++;
			return new Promise((_resolve, rejectRequest) => { reject = rejectRequest; });
		};
		window.confirm = () => true;
		window.alert = (message) => { events.push(String(message)); };
		try {
			await renderPage(localTask, { languageTest: true, onSaved: () => { events.push("refreshed"); }, onClose: () => { events.push("closed"); } });
			const demote = await findDemoteAction(container);
			if (!demote) throw new Error("Missing demotion action");
			await click(demote);
			const language = [...container.querySelectorAll("button")].find((item) => item.textContent === "Switch to RU");
			if (!language) throw new Error("Missing language switch");
			await click(language);
			await act(async () => reject(failure));
			expect(events).toEqual(["refreshed", expect.stringContaining(expected), "closed"]);
			expect(events[1]).not.toContain(other);
			expect(requests).toBe(1);
		} finally {
			apiClient.demoteTask = original;
		}
	});

	it("ignores a deferred demotion after the page closes and opens for another task", async () => {
		const container = setupDom();
		let resolveRequest: (() => void) | undefined;
		let markStarted: (() => void) | undefined;
		const requestStarted = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const requestRelease = new Promise<void>((resolve) => {
			resolveRequest = resolve;
		});
		let closeCalls = 0;
		let saveCalls = 0;
		let draftEvents = 0;
		const originalDemoteTask = apiClient.demoteTask.bind(apiClient);
		apiClient.demoteTask = async () => {
			markStarted?.();
			await requestRelease;
			return { success: true, cleanedRecordIds: [], notCleaned: [] };
		};
		window.confirm = () => true;
		const onDraftsUpdated = () => draftEvents++;
		window.addEventListener("drafts-updated", onDraftsUpdated);
		const callbacks = {
			onClose: () => closeCalls++,
			onSaved: () => {
				saveCalls += 1;
			},
		};

		try {
			await renderPage(localTask, callbacks);
			await click((await findDemoteAction(container)) as HTMLButtonElement);
			await requestStarted;

			expect(moreActionsButton(container)?.disabled).toBe(true);
			expect((container.querySelector("button[aria-label='Close task']") as HTMLButtonElement | null)?.disabled).toBe(
				true,
			);

			await renderPage(null, callbacks);
			const replacement = { ...localTask, id: "DRAFT-420", title: "Replacement task" };
			await renderPage(replacement, callbacks);
			expect(moreActionsButton(container)?.disabled).toBe(false);

			resolveRequest?.();
			await act(async () => {
				await requestRelease;
				await new Promise<void>((resolve) => setImmediate(resolve));
			});

			expect(closeCalls).toBe(0);
			expect(saveCalls).toBe(0);
			expect(draftEvents).toBe(0);
			expect(container.querySelector("article")?.getAttribute("aria-label")).toBe("DRAFT-420: Replacement task");
		} finally {
			resolveRequest?.();
			window.removeEventListener("drafts-updated", onDraftsUpdated);
			apiClient.demoteTask = originalDemoteTask;
		}
	});
});
