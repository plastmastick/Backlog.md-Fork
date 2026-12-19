import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { JSDOM } from "jsdom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { HashRouter, MemoryRouter, Route, Routes } from "react-router-dom";
import { type TaskDetail, toTaskDetail } from "../core/task-detail.ts";
import type { Decision, Document, Task } from "../types/index.ts";
import DecisionEditor from "../web/components/DecisionEditor.tsx";
import DecisionPageLayout from "../web/components/DecisionPageLayout.tsx";
import { AppContent } from "../web/App.tsx";
import DecisionDetail from "../web/components/DecisionDetail.tsx";
import DecisionReviewDrawer from "../web/components/DecisionReviewDrawer.tsx";
import DecisionLog from "../web/components/DecisionLog.tsx";
import DocumentationDetail from "../web/components/DocumentationDetail.tsx";
import DocumentationIndex from "../web/components/DocumentationIndex.tsx";
import MarkdownEditor from "../web/components/MarkdownEditor.tsx";
import MermaidMarkdown from "../web/components/MermaidMarkdown.tsx";
import { RecordBacklinksSection } from "../web/components/RecordPage.tsx";
import TaskDetails from "../web/components/TaskDetails.tsx";
import WorkspaceNavigation from "../web/components/WorkspaceNavigation.tsx";
import WorkspaceRecords from "../web/components/WorkspaceRecords.tsx";
import { BrowserAccessProvider } from "../web/contexts/BrowserAccessContext.tsx";
import { I18nProvider } from "../web/contexts/I18nContext.tsx";
import { TaskIdIndexProvider } from "../web/contexts/TaskIdIndexContext.tsx";
import { ThemeProvider } from "../web/contexts/ThemeContext.tsx";
import { WorkspaceProvider } from "../web/contexts/WorkspaceContext.tsx";
import type { DecisionWithDetail, DocumentWithDetail } from "../web/lib/api.ts";
import type { BrowserSnapshot } from "../web/lib/browser-snapshot.ts";
import { setNativeInputValue } from "./react-dom-input.ts";

const originalFetch = globalThis.fetch;
const globals = [
	"window",
	"document",
	"navigator",
	"localStorage",
	"Element",
	"Node",
	"HTMLElement",
	"HTMLInputElement",
	"HTMLTextAreaElement",
	"HTMLSelectElement",
	"Event",
	"CustomEvent",
	"WebSocket",
	"EventSource",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"IS_REACT_ACT_ENVIRONMENT",
] as const;
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

let dom: JSDOM | undefined;
let root: Root | undefined;
let container: HTMLElement;
let socket: TestWebSocket | undefined;

class TestWebSocket {
	onmessage: ((message: { data: string }) => void) | null = null;

	constructor() { socket = this; }
	close() {}
}

beforeEach(() => {
	dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
		url: "http://localhost",
	});
	const { window } = dom;
	Object.assign(window.HTMLElement.prototype, {
		attachEvent() {},
		detachEvent() {},
		scrollIntoView() {},
	});
	if (!window.matchMedia) {
		window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
	}
	const bindings: Record<string, unknown> = {
		window,
		document: window.document,
		navigator: window.navigator,
		localStorage: window.localStorage,
		Element: window.Element,
		Node: window.Node,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		HTMLSelectElement: window.HTMLSelectElement,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		WebSocket: TestWebSocket,
		EventSource: class { close() {} },
		requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(cb, 0),
		cancelAnimationFrame: (id: number) => window.clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const key of globals) {
		savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: bindings[key] });
	}
	container = window.document.getElementById("root")!;
	root = createRoot(container);
});

afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	socket = undefined;
	dom?.window.close();
	dom = undefined;
	globalThis.fetch = originalFetch;
	for (const [key, descriptor] of savedGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	savedGlobals.clear();
});

async function mount(node: ReactNode, initialEntry = "/", basename?: string) {
	await act(async () => {
		root?.render(
			<ThemeProvider>
				<BrowserAccessProvider>
					<MemoryRouter key={initialEntry} initialEntries={[initialEntry]} basename={basename}>
						{node}
					</MemoryRouter>
				</BrowserAccessProvider>
			</ThemeProvider>,
		);
	});
}

function findButton(label: string, scope: ParentNode = container): HTMLButtonElement | undefined {
	return Array.from(scope.querySelectorAll("button")).find(
		(button) => !button.closest("[hidden]") && button.textContent?.trim() === label,
	);
}

it("reviews a proposal with the owner’s allowed actions and keeps it open on failure", async () => {
	const decision: Decision = {
		id: "decision-1", title: "Use trace headers", date: "2026-04-04", status: "proposed",
		context: "Correlation", decision: "Use W3C", consequences: "Linked traces",
		rawContent: "## Context\n\nCorrelation\n\n## Evidence\n\nTraces.",
	};
	const requests: string[] = [];
	globalThis.fetch = (async (input, init) => {
		const url = String(input);
		if (url.endsWith("/workspace/api/decision-statuses")) return Response.json(["Proposed", "Accepted"]);
		if (init?.method === "PUT") {
			requests.push(`${url} ${JSON.parse(String(init.body)).status}`);
			if (requests.length > 1) return Response.json({});
			return Response.json({ error: "Review changed" }, { status: 409 });
		}
		return Response.json({}, { status: 404 });
	}) as typeof fetch;
	let resolved = 0;
	let closed = 0;
	await mount(<DecisionReviewDrawer decision={decision} project={{ id: ".", path: "/workspace", name: "Team" }}
		onResolved={() => { resolved++; }} onClose={() => { closed++; }} />);
	expect(findButton("Reject")).toBeUndefined();
	expect(container.querySelector("aside a")?.getAttribute("href")).toBe("/workspace/decisions/1/use-trace-headers");
	const accept = findButton("Accept")!;
	await act(async () => { accept.click(); accept.click(); });
	expect(requests).toEqual(["/workspace/api/decisions/decision-1 Accepted"]);
	expect(resolved).toBe(0);
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("Review changed");
	await act(async () => accept.click());
	expect(resolved).toBe(1);
	expect(closed).toBe(0);
});

describe("Task architecture references", () => {
	async function addReference(value: string) {
		const label = Array.from(container.querySelectorAll("label")).find((item) => item.textContent === "Add reference");
		const field = label?.control as HTMLInputElement;
		expect(field).toBeTruthy();
		await act(async () => {
			setNativeInputValue(field, value);
			field.form!.requestSubmit();
		});
	}

	it("includes a new reference only when the user creates the task", async () => {
		const created: Partial<Task>[] = [];
		await mount(
			<TaskDetails
				onClose={() => {}}
				onSubmit={async (data) => {
					created.push(data);
				}}
			/>,
		);
		const title = container.querySelector<HTMLInputElement>('input[aria-label="Title"]')!;
		await act(async () => setNativeInputValue(title, "Build cart"));
		await addReference("cart");
		expect(created).toHaveLength(0);
		await act(async () => findButton("Create")?.click());
		expect(created).toMatchObject([{ title: "Build cart", references: ["cart"] }]);
	});

	it("saves the first reference from the compact task panel and still allows adding one after removal", async () => {
		const task: Task = {
			id: "TASK-12",
			title: "Build cart",
			status: "To Do",
			assignee: [],
			createdDate: "2026-01-10",
			labels: [],
			dependencies: [],
		};
		const writes: string[][] = [];
		globalThis.fetch = (async (_input, init) => {
			const { references } = JSON.parse(String(init?.body));
			writes.push(references);
			return Response.json({ ...task, references });
		}) as typeof fetch;
		await mount(<TaskDetails presentation="panel" task={task} onClose={() => {}} />);
		await addReference("cart");
		await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Remove reference cart"]')?.click());
		await addReference("catalog");
		expect(writes).toEqual([["cart"], [], ["catalog"]]);
	});
});

function folderContents(button: HTMLButtonElement): HTMLElement {
	const contents = document.getElementById(button.getAttribute("aria-controls") ?? "");
	if (!contents) throw new Error(`Missing contents for folder ${button.textContent}`);
	return contents;
}

function visibleDocumentHrefs(scope: ParentNode = container): (string | null)[] {
	return Array.from(scope.querySelectorAll('a[aria-label^="Open "]'))
		.filter((link) => !link.closest("[hidden]"))
		.map((link) => link.getAttribute("href"));
}

const sampleDocument = { createdDate: "2026-01-01", rawContent: "" };

describe("Backlog 2.0 Web UI docs, decisions, assets, and governance", () => {
	it("masks only the document's own leading ID and the task-materials segment, without changing either href", async () => {
		const config = {
			projectName: "Example board",
			prefixes: { task: "item" },
			statuses: ["To Do", "Done"],
			boardProjects: [
				{ key: "sample", name: "Sample", code: "SMP" },
				{ key: "other", name: "Other sample", code: "OTH" },
			],
		};
		const task = (id: string, extra: Partial<Task> = {}): Task => ({
			id, title: "Sample task", status: "To Do", assignee: [], labels: [], dependencies: [],
			createdDate: "2026-01-01", projectKey: "sample", ...extra,
		});
		const file = (path: string, title: string) => ({
			id: "", kind: "file", path, title, createdDate: "2026-01-01", rawContent: "",
		}) satisfies DocumentWithDetail;
		const managed = {
			...file("task-materials/item-009.02/notes/doc-21.md", "[ITEM-9.2] Managed ITEM-10"),
			kind: "managed" as const,
			id: "doc-21",
		};
		const ordinary = file("task-materials/ITEM-10/extra notes.md", "ITEM-010: Plain ITEM-9.2");
		const collision = file("task-materials/ITEM-12/collision.md", "[ITEM-12] Canonical collision");
		const foreignPrefix = file("task-materials/OTHER-16/nested/context.md", "[ITEM-16] Different prefix");
		const moving = file("task-materials/ITEM-16/move.md", "[ITEM-16] Moved task");
		const exactA = file("task-materials/ITEM-18/first.md", "[ITEM-18] First exact collision");
		const exactB = file("task-materials/ITEM-19/second.md", "[ITEM-19] Second exact collision");
		const docs = [
			managed,
			ordinary,
			collision,
			foreignPrefix,
			moving,
			exactA,
			exactB,
			file("task-materials/ITEM-10/conflict.md", "[ITEM-9.2] Different task"),
			file("task-materials/ITEM-10/no-token.md", "Notes for ITEM-10"),
			file("task-materials/ITEM-10/legacy.md", "ITEM-10-extra: Not an ID token"),
			file("task-materials/ITEM-11/missing.md", "ITEM-11: Missing task"),
			file("task-materials/ITEM-11/mismatch.md", "ITEM-10: Different even if path is missing"),
			file("task-materials/ITEM-13/unknown.md", "ITEM-13: Unknown key"),
			file("task-materials/ITEM-14/archive.md", "ITEM-14: Archived task"),
			file("task-materials/ITEM-15/draft.md", "ITEM-15: True draft"),
			file("task-materials/ITEM-16-suffix/ITEM-16/segment.md", "ITEM-16"),
			file("task-materials/ITEM-17/archive-flag.md", "ITEM-17: Archived flag only"),
		];
		let activeTasks = [
			task("ITEM-009.02"), task("ITEM-12"), task("ITEM-13", { projectKey: "unknown" }),
			task("ITEM-14", { source: "archived" }), task("ITEM-15", { filePath: "backlog/drafts/item-15.md" }),
			task("ITEM-16"), { ...task("ITEM-17"), archived: true },
			task("ITEM-18", { title: "First active sample", filePath: "backlog/tasks/item-18-active.md" }),
			task("ITEM-19", { title: "Second active sample", filePath: "backlog/tasks/item-19-active.md", projectKey: "other" }),
		];
		const completed = (id: string, extra?: Partial<Task>) => ({
			...task(id, { status: "Done", source: "archived", ...extra }), archived: true,
		});
		const completedTasks = [
			completed("ITEM-10"), completed("ITEM-012"),
			completed("ITEM-18", { title: "First independent history", filePath: "backlog/completed/item-18-history.md", projectKey: "other" }),
			completed("ITEM-19", { title: "Second independent history", filePath: "backlog/completed/item-19-history.md" }),
		];
		const completedPath = "/api/tasks?state=completed";
		const completedReads: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
		const unavailable = () => Response.json({ error: "Supplement unavailable" }, { status: 403 });
		const requests: string[] = [];
		globalThis.fetch = (async (input) => {
			const { pathname: path, search } = new URL(String(input), "http://localhost");
			requests.push(`${path}${search}`);
			if (`${path}${search}` === completedPath) {
				const request = Promise.withResolvers<Response>();
				completedReads.push(request);
				return request.promise;
			}
			if (path === "/api/status") return Response.json({ initialized: true });
			if (path === "/api/config") return Response.json(config);
			if (path === "/api/statuses") return Response.json(config.statuses);
			if (path === "/api/search") return Response.json([
				...activeTasks.map((task) => ({ type: "task", task })),
				...docs.map((document) => ({ type: "document", document })),
			]);
			return Response.json([]);
		}) as typeof fetch;
		await mount(<I18nProvider initialPreference="en"><AppContent onDependencyCleanup={() => {}} /></I18nProvider>, "/documentation");
		const managedLink = () => container.querySelector('a[href="/documentation/21/item-92-managed-item-10"]');
		const linkFor = (path: string) => container.querySelector(`a[href="/documentation/file?${new URLSearchParams({ path })}"]`);
		const refresh = () => act(async () => socket?.onmessage?.({ data: "tasks-updated" }));
		const finish = (index: number, response: Response) => act(async () => completedReads[index]!.resolve(response));
		const folderIn = (scope: ParentNode, name: string) =>
			[...scope.querySelectorAll<HTMLButtonElement>(":scope > li > h3 > button")].find(
				(button) => button.querySelector("span")?.textContent === name,
			);
		const contentsOf = (button: HTMLButtonElement) => document.getElementById(button.getAttribute("aria-controls")!)!;
		const toggle = (button: HTMLButtonElement) => act(async () => button.click());
		const materials = [...container.querySelectorAll<HTMLButtonElement>("h3 > button")].find(
			(button) => button.querySelector("span")?.textContent === "task-materials",
		)!;
		expect(managedLink()).toBeNull();
		await toggle(materials);
		const materialsContents = contentsOf(materials);
		const managedFolder = folderIn(materialsContents, "item-009.02")!;
		await toggle(managedFolder);
		const notes = folderIn(contentsOf(managedFolder), "notes")!;
		await toggle(notes);
		for (const name of ["ITEM-10", "ITEM-11", "ITEM-12", "ITEM-13", "ITEM-14", "ITEM-15", "ITEM-16", "ITEM-17", "ITEM-18", "ITEM-19"]) {
			await toggle(folderIn(materialsContents, name)!);
		}
		for (const [name, child] of [["OTHER-16", "nested"], ["ITEM-16-suffix", "ITEM-16"]] as const) {
			const folder = folderIn(materialsContents, name)!;
			await toggle(folder);
			await toggle(folderIn(contentsOf(folder), child)!);
		}
		expect(managedLink()?.textContent).toContain("[ITEM-9.2] Managed ITEM-10");
		expect(linkFor(ordinary.path)?.textContent).toContain("ITEM-010: Plain ITEM-9.2");
		await finish(0, unavailable());
		expect(managedLink()?.textContent).toContain("[ITEM-9.2] Managed ITEM-10");
		expect(container.querySelector('[role="alert"]')).toBeNull();
		await refresh();
		await finish(1, Response.json(completedTasks));
		expect(managedLink()?.textContent).toContain("[SMP-9.2] Managed ITEM-10");
		expect(linkFor(ordinary.path)?.textContent).toContain("SMP-010: Plain ITEM-9.2");
		expect(linkFor(collision.path)?.textContent).toContain("[ITEM-12] Canonical collision");
		expect(linkFor(foreignPrefix.path)?.textContent).toContain("[ITEM-16] Different prefix");
		expect(linkFor(moving.path)?.textContent).toContain("[SMP-16] Moved task");
		expect(linkFor(exactA.path)?.textContent).toContain("[ITEM-18] First exact collision");
		expect(linkFor(exactB.path)?.textContent).toContain("[ITEM-19] Second exact collision");
		expect(folderIn(materialsContents, "SMP-009.02")).toBe(managedFolder);
		expect(folderIn(contentsOf(managedFolder), "notes")).toBe(notes);
		await toggle(managedFolder);
		expect(managedLink()).toBeNull();
		await toggle(managedFolder);
		expect(managedLink()?.closest("ul")?.id).toBe(contentsOf(folderIn(contentsOf(managedFolder), "notes")!).id);
		for (const label of [
			"[ITEM-9.2] Different task", "Notes for ITEM-10", "ITEM-10-extra: Not an ID token",
			"ITEM-11: Missing task", "ITEM-10: Different even if path is missing", "ITEM-13: Unknown key",
			"ITEM-14: Archived task", "ITEM-15: True draft", "ITEM-17: Archived flag only",
		]) expect(container.textContent).toContain(label);
		for (const label of ["SMP-10", "ITEM-11", "ITEM-12", "ITEM-13", "ITEM-14", "ITEM-15", "SMP-16", "ITEM-17", "ITEM-18", "ITEM-19"]) {
			expect(folderIn(materialsContents, label)).toBeDefined();
		}
		expect(folderIn(contentsOf(folderIn(materialsContents, "OTHER-16")!), "nested")).toBeDefined();
		expect(folderIn(contentsOf(folderIn(materialsContents, "ITEM-16-suffix")!), "ITEM-16")).toBeDefined();
		const search = container.querySelector<HTMLInputElement>('input[aria-label="Search docs"]')!;
		await act(async () => setNativeInputValue(search, "ITEM-010: Plain"));
		expect(container.textContent).toContain("SMP-010: Plain");
		await act(async () => setNativeInputValue(search, "SMP-010: Plain"));
		expect(container.textContent).not.toContain("Plain ITEM-9.2");
		await act(async () => setNativeInputValue(search, ""));
		const taskListReads = () => requests.filter((url) => url === "/api/tasks" || url.startsWith("/api/tasks?"));
		expect(taskListReads()).toEqual([completedPath, completedPath]);

		// The same card may temporarily appear in both sources during a move.
		const afterMove = [...completedTasks, completed("ITEM-16")];
		await refresh();
		await finish(2, Response.json(afterMove));
		expect(linkFor(moving.path)?.textContent).toContain("[ITEM-16] Moved task");
		activeTasks = activeTasks.filter(({ id }) => id !== "ITEM-16");
		await refresh();
		expect(linkFor(moving.path)?.textContent).toContain("[ITEM-16] Moved task");
		await finish(3, Response.json(afterMove));
		expect(linkFor(moving.path)?.textContent).toContain("[SMP-16] Moved task");

		// Neither an in-flight read nor a failed read may turn a known collision into a match.
		await refresh();
		expect(taskListReads()).toEqual(Array(5).fill(completedPath));
		expect(managedLink()?.textContent).toContain("[ITEM-9.2] Managed ITEM-10");
		expect(linkFor(exactA.path)?.textContent).toContain("[ITEM-18] First exact collision");
		expect(linkFor(exactB.path)?.textContent).toContain("[ITEM-19] Second exact collision");
		await refresh();
		expect(taskListReads()).toEqual(Array(6).fill(completedPath));
		await finish(5, unavailable());
		// A successful but superseded response does not restore masks after the newer failure.
		await finish(4, Response.json([]));
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(linkFor(ordinary.path)?.textContent).toContain("ITEM-010: Plain ITEM-9.2");
		expect(managedLink()?.textContent).toContain("[ITEM-9.2] Managed ITEM-10");
		expect(linkFor(exactA.path)?.textContent).toContain("[ITEM-18] First exact collision");
		expect(linkFor(exactB.path)?.textContent).toContain("[ITEM-19] Second exact collision");
	});

	it("localizes the empty documents list and distinguishes a missing document from a server error", async () => {
		let status = 404;
		globalThis.fetch = (async () => Response.json({ error: "Sample diagnostic" }, { status })) as unknown as typeof fetch;
		await mount(<I18nProvider initialPreference="ru"><Routes>
			<Route path="/documentation" element={<DocumentationIndex docs={[]} isLoading={false} onRetry={() => {}} />} />
		</Routes></I18nProvider>, "/documentation");
		expect(container.textContent).toContain("Документов пока нет");
		await mount(<I18nProvider initialPreference="ru"><Routes>
			<Route path="/documentation/:id" element={<DocumentationDetail refreshVersion={0} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />} />
		</Routes></I18nProvider>, "/documentation/doc-980");
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Документ doc-980 не найден");
		status = 403;
		await mount(<I18nProvider initialPreference="ru"><Routes>
			<Route path="/documentation/:id" element={<DocumentationDetail refreshVersion={1} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />} />
		</Routes></I18nProvider>, "/documentation/doc-980");
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Sample diagnostic");
		expect(findButton("Повторить")).toBeDefined();
	});

	it("shows root documents and reveals one folder level at a time without changing document links", async () => {
		const docs: DocumentWithDetail[] = [
			{ ...sampleDocument, id: "", kind: "file", title: "Notes", path: "beta/reference/Notes & Tips.MD" },
			{ ...sampleDocument, id: "", kind: "file", title: "Notes", path: "alpha/reference/examples/Notes & Tips.MD" },
			{
				...sampleDocument,
				id: "doc-12",
				title: "Notes",
				path: "alpha/reference/examples/doc-12 - Notes.md",
				updatedDate: "2026-01-02",
			},
			{ ...sampleDocument, id: "doc-13", title: "Start", path: "alpha/doc-13 - Start.md" },
			{ ...sampleDocument, id: "doc-11", title: "Intro", path: "doc-11 - Intro.md" },
		];
		await mount(<DocumentationIndex docs={docs} isLoading={false} onRetry={() => {}} />, "/documentation");

		const alpha = findButton("alpha3")!;
		const beta = findButton("beta1")!;
		expect(findButton("Top level1")?.getAttribute("aria-expanded")).toBe("true");
		expect(alpha.compareDocumentPosition(beta) & window.Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		expect(alpha.getAttribute("aria-expanded")).toBe("false");
		expect(beta.getAttribute("aria-expanded")).toBe("false");
		expect(visibleDocumentHrefs()).toEqual(["/documentation/11/intro"]);
		expect(findButton("reference2")).toBeUndefined();

		await act(async () => alpha.click());
		const alphaReference = findButton("reference2", folderContents(alpha))!;
		expect(alphaReference.getAttribute("aria-expanded")).toBe("false");
		expect(visibleDocumentHrefs(folderContents(alpha))).toEqual(["/documentation/13/start"]);
		expect(findButton("examples2")).toBeUndefined();
		await act(async () => alphaReference.click());
		const examples = findButton("examples2", folderContents(alphaReference))!;
		expect(examples.getAttribute("aria-expanded")).toBe("false");
		await act(async () => examples.click());
		const exampleLinks = [
			"/documentation/12/notes",
			"/documentation/file?path=alpha%2Freference%2Fexamples%2FNotes+%26+Tips.MD",
		];
		expect(visibleDocumentHrefs(folderContents(examples))).toEqual(exampleLinks);

		await act(async () => beta.click());
		const betaReference = findButton("reference1", folderContents(beta))!;
		expect(betaReference.getAttribute("aria-expanded")).toBe("false");
		await act(async () => betaReference.click());
		await act(async () => alpha.click());
		expect(alpha.getAttribute("aria-expanded")).toBe("false");
		expect(betaReference.getAttribute("aria-expanded")).toBe("true");
		expect(visibleDocumentHrefs()).toEqual([
			"/documentation/11/intro",
			"/documentation/file?path=beta%2Freference%2FNotes+%26+Tips.MD",
		]);
		await act(async () => alpha.click());
		expect(findButton("reference2", folderContents(alpha))?.getAttribute("aria-expanded")).toBe("true");
		expect(visibleDocumentHrefs(folderContents(alpha))).toEqual(["/documentation/13/start", ...exampleLinks]);
	});

	it("preserves browse expansion while the normalized search owns a separate collapse state", async () => {
		const docs: DocumentWithDetail[] = [
			{ ...sampleDocument, id: "doc-21", title: "Aurora", path: "alpha/reference/aurora.md", labels: ["guide"] },
			{ ...sampleDocument, id: "doc-22", title: "Aurora Draft", path: "alpha/reference/draft.md" },
			{ ...sampleDocument, id: "doc-23", title: "Atlas", path: "alpha/reference/atlas.md", labels: ["guide"] },
			{ ...sampleDocument, id: "doc-24", title: "Appendix", path: "beta/reference/appendix.md", labels: ["guide"] },
		];
		await mount(<DocumentationIndex docs={docs} isLoading={false} onRetry={() => {}} />, "/documentation");
		await act(async () => findButton("beta1")!.click());
		await act(async () => findButton("reference1")!.click());
		const search = container.querySelector<HTMLInputElement>('input[aria-label="Search docs"]')!;

		await act(async () => setNativeInputValue(search, "aurora"));
		expect(visibleDocumentHrefs()).toEqual(["/documentation/21/aurora", "/documentation/22/aurora-draft"]);
		await act(async () => findButton("reference2")!.click());
		await act(async () => setNativeInputValue(search, "AURORA"));
		expect(findButton("reference2")?.getAttribute("aria-expanded")).toBe("false");

		await act(async () => findButton("LabelsAll")!.click());
		const guide = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
		await act(async () => guide.click());
		expect(findButton("reference1")?.getAttribute("aria-expanded")).toBe("false");
		expect(visibleDocumentHrefs()).toEqual([]);

		await act(async () => setNativeInputValue(search, "atlas"));
		expect(visibleDocumentHrefs()).toEqual(["/documentation/23/atlas"]);
		await act(async () => setNativeInputValue(search, "no match"));
		expect(container.textContent).toContain("No documents match these filters");
		await act(async () => setNativeInputValue(search, ""));
		expect(findButton("alpha2")?.getAttribute("aria-expanded")).toBe("false");
		expect(visibleDocumentHrefs()).toEqual(["/documentation/24/appendix"]);
	});

	it("keeps all 22 levels accessible in search while limiting folder indentation", async () => {
		const levels = Array.from({ length: 22 }, (_, index) => `level-${index + 1}`);
		const doc: DocumentWithDetail = {
			...sampleDocument,
			id: "",
			kind: "file",
			title: "Deep Guide",
			path: `${levels.join("/")}/Deep Guide.MD`,
		};
		await mount(
			<DocumentationIndex docs={[doc]} isLoading={false} onRetry={() => {}} />,
			"/documentation?search=deep+guide",
		);

		let scope = container;
		for (const [depth, level] of levels.entries()) {
			const button = findButton(`${level}1`, scope)!;
			expect(button.getAttribute("aria-expanded")).toBe("true");
			scope = folderContents(button);
			expect(scope).toMatchObject({ tagName: "UL", hidden: false });
			// JSDOM does not lay out the page; verify where the padding utility is applied.
			expect(scope.classList.contains("pl-3")).toBe(depth < 4);
		}

		const deepest = findButton("level-221")!;
		expect(deepest.matches('[aria-label], [aria-labelledby], [aria-hidden="true"]')).toBe(false);
		const nameParts = Array.from(deepest.children)
			.filter((child) => !child.matches('[aria-hidden="true"], [hidden]'))
			.map((child) => child.textContent);
		expect(nameParts).toEqual(["level-22", "1"]);
		const href = `/documentation/file?path=${levels.join("%2F")}%2FDeep+Guide.MD`;
		expect(visibleDocumentHrefs(scope)).toEqual([href]);
		await act(async () => deepest.click());
		expect(deepest.getAttribute("aria-expanded")).toBe("false");
		expect(visibleDocumentHrefs(scope)).toEqual([]);
		await act(async () => deepest.click());
		expect(visibleDocumentHrefs(scope)).toEqual([href]);
	});

	it("merges folder paths across workspace projects and preserves local and cross-project links", async () => {
		const docs: DocumentWithDetail[] = [
			{
				...sampleDocument,
				id: "doc-31",
				title: "Root Guide",
				path: "shared/root.md",
				labels: ["guide"],
				projectScope: { id: ".", treePath: ".", projectName: "Sample Workspace" },
			},
			{
				...sampleDocument,
				id: "doc-31",
				title: "Child Guide",
				path: "shared/child.md",
				labels: ["guide"],
				projectScope: { id: "sample", treePath: "sample", projectName: "Sample Project" },
			},
		];
		const index = <DocumentationIndex docs={docs} isLoading={false} onRetry={() => {}} />;
		await mount(
			<BrowserAccessProvider workspaceRecords>{index}</BrowserAccessProvider>,
			"/workspace/documentation?label=guide",
			"/workspace",
		);
		const shared = findButton("shared2")!;
		await act(async () => shared.click());
		expect(visibleDocumentHrefs(folderContents(shared))).toEqual([
			"/workspace/documentation/31/root-guide",
			"/projects/sample/documentation/31/child-guide",
		]);

		await mount(
			<BrowserAccessProvider workspaceRecords projectId="sample">{index}</BrowserAccessProvider>,
			"/projects/sample/documentation?project=sample",
			"/projects/sample",
		);
		await act(async () => findButton("shared1")!.click());
		expect(visibleDocumentHrefs()).toEqual(["/projects/sample/documentation/31/child-guide"]);
	});

	it("opens a nested snapshot document in the hash router and returns to the filtered index", async () => {
		const docs: DocumentWithDetail[] = [
			{
				...sampleDocument,
				id: "doc-41",
				title: "Snapshot Guide",
				path: "reference/examples/guide.md",
				labels: ["guide"],
				rawContent: "Published sample content.",
			},
		];
		const snapshot: BrowserSnapshot = {
			version: "1.0.0",
			config: { projectName: "Sample Snapshot", statuses: [], labels: [], dateFormat: "YYYY-MM-DD" },
			docs,
		};
		const indexHash = "#/documentation?search=snapshot&label=guide";
		window.history.replaceState(null, "", `/snapshot.html${indexHash}`);
		await act(async () => {
			root?.render(
				<ThemeProvider>
					<BrowserAccessProvider snapshot={snapshot}>
						<HashRouter window={window} useTransitions={false}>
							<Routes>
								<Route
									path="documentation"
									element={<DocumentationIndex docs={docs} isLoading={false} onRetry={() => {}} />}
								/>
								<Route
									path="documentation/:id/:title?"
									element={<DocumentationDetail refreshVersion={0} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />}
								/>
							</Routes>
						</HashRouter>
					</BrowserAccessProvider>
				</ThemeProvider>,
			);
		});
		const detailHash = "#/documentation/41/snapshot-guide";
		const reference = findButton("reference1")!;
		expect(findButton("examples1", folderContents(reference))?.getAttribute("aria-expanded")).toBe("true");
		expect(visibleDocumentHrefs()).toEqual([detailHash]);
		expect(container.querySelector('a[href="#/documentation/new"]')).toBeNull();
		await act(async () => container.querySelector<HTMLAnchorElement>(`a[href="${detailHash}"]`)!.click());
		expect(window.location.hash).toBe(detailHash);
		expect(container.textContent).toContain("Published sample content.");
		const close = container.querySelector<HTMLAnchorElement>('a[aria-label="Close document"]')!;
		expect(close.getAttribute("href")).toBe(indexHash);
		await act(async () => close.click());
		expect(window.location.hash).toBe(indexHash);
		expect(visibleDocumentHrefs()).toEqual([detailHash]);
	});

	it("auto-links doc-N and decision-N references outside code/paths and rewrites workspace/standalone asset URLs", () => {
		const docs: Document[] = [
			{
				id: "doc-1",
				title: "Architecture Guide",
				createdDate: "2026-01-01",
				rawContent: "",
				path: "doc-1.md",
			},
		];
		const decisions: Decision[] = [
			{
				id: "decision-4",
				title: "Use Postgres",
				date: "2026-01-02",
				status: "accepted",
				context: "",
				decision: "",
				consequences: "",
				rawContent: "",
			},
		];

		const html = renderToString(
			<MemoryRouter basename="/workspace" initialEntries={["/workspace/documentation/1"]}>
				<BrowserAccessProvider workspaceRecords>
					<TaskIdIndexProvider tasks={[]} docs={docs} decisions={decisions}>
						<MermaidMarkdown
							source={
								"Read doc-1 and DECISION-04 (`doc-1` in code and backlog/docs/doc-1.md stay plain).\n\n![Diagram](assets/arch.png)"
							}
						/>
					</TaskIdIndexProvider>
				</BrowserAccessProvider>
			</MemoryRouter>,
		);
		const parsed = new JSDOM(html).window.document;
		const hrefs = Array.from(parsed.querySelectorAll("a"), (a) => a.getAttribute("href"));
		expect(hrefs).toEqual([
			"/workspace/documentation/1/architecture-guide",
			"/workspace/decisions/4/use-postgres",
		]);
		expect(parsed.querySelector("img")?.getAttribute("src")).toBe("/workspace/assets/arch.png");

		const standaloneHtml = renderToString(
			<MemoryRouter initialEntries={["/documentation/1/architecture-guide"]}>
				<BrowserAccessProvider>
					<MermaidMarkdown source="![Local](assets/local.png)" />
				</BrowserAccessProvider>
			</MemoryRouter>,
		);
		const standaloneDoc = new JSDOM(standaloneHtml).window.document;
		expect(standaloneDoc.querySelector("img")?.getAttribute("src")).toBe("/assets/local.png");
	});

	for (const section of ["documentation", "decisions"]) {
		it(`focuses the title and requires text before creating a record in ${section}`, async () => {
			globalThis.fetch = (async (input) => {
				if (String(input).endsWith("/api/decision-statuses")) return Response.json(["Proposed"]);
				return Response.json({}, { status: 404 });
			}) as typeof fetch;
			await mount(
				<Routes>
					<Route path="/documentation/:id" element={<DocumentationDetail refreshVersion={0} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />} />
					<Route path="/decisions/:id" element={<DecisionDetail decisions={[]} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />} />
				</Routes>,
				`/${section}/new`,
			);
			const title = container.querySelector<HTMLInputElement>("input[required]")!;
			const create = findButton("Create")!;
			expect(create.disabled).toBe(true);
			expect(document.activeElement).toBe(title);
			await act(async () => setNativeInputValue(title, "   "));
			expect(create.disabled).toBe(true);
			await act(async () => setNativeInputValue(title, "Security review"));
			expect(create.disabled).toBe(false);
		});
	}

	it("keeps a decision title on declined navigation, Cancel and Escape and lets a reverted edit close", async () => {
		let cancels = 0;
		let prompts = 0;
		window.confirm = () => { prompts++; return false; };
		globalThis.fetch = (async () => Response.json(["Proposed", "Accepted"])) as unknown as typeof fetch;
		const record: Decision = { id: "decision-1", title: "Use traces", date: "2026-01-01", status: "Proposed", context: "", decision: "", consequences: "", rawContent: "" };
		await mount(<><a href="/tasks">Tasks</a><DecisionEditor record={record} onCancel={() => { cancels++; }} onSaved={() => {}} /></>, "/decisions/1");
		const title = container.querySelector<HTMLInputElement>("input[required]")!;
		await act(async () => setNativeInputValue(title, "Keep this title"));
		await act(async () => {
			container.querySelector<HTMLAnchorElement>('a[href="/tasks"]')!.click();
			findButton("Cancel")!.click();
			title.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
		});
		expect(prompts).toBe(3);
		expect(cancels).toBe(0);
		expect(title.value).toBe("Keep this title");
		await act(async () => setNativeInputValue(title, record.title));
		await act(async () => findButton("Cancel")!.click());
		expect(prompts).toBe(3);
		expect(cancels).toBe(1);
	});

	it("switches shared record lists in place and asks before leaving unsaved Markdown", async () => {
		await act(async () => {
			root?.render(
				<ThemeProvider>
					<MemoryRouter basename="/workspace" initialEntries={["/workspace/documentation/new"]}>
						<WorkspaceProvider projects={[]}>
							<BrowserAccessProvider workspaceRecords>
								<WorkspaceNavigation collapsed={false}>{null}</WorkspaceNavigation>
								<Routes>
									<Route path="documentation/:id" element={<DocumentationDetail refreshVersion={0} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />} />
									<Route path="documentation" element={<DocumentationIndex docs={[]} isLoading={false} onRetry={() => {}} />} />
									<Route path="decisions" element={<DecisionLog decisions={[]} statuses={[]} />} />
								</Routes>
							</BrowserAccessProvider>
						</WorkspaceProvider>
					</MemoryRouter>,
				</ThemeProvider>
			);
		});
		const docs = container.querySelector<HTMLAnchorElement>('nav a[href="/workspace/documentation"]')!;
		const decisions = container.querySelector<HTMLAnchorElement>('nav a[href="/workspace/decisions"]')!;
		const body = container.querySelector<HTMLElement>('[role="textbox"][aria-label="Document text"]')!;
		await act(async () => {
			const paste = new window.Event("paste", { bubbles: true, cancelable: true });
			Object.defineProperty(paste, "clipboardData", {
				value: {
					files: [],
					items: [],
					getData: (type: string) => type === "text/html" ? "<p>Keep this text</p>" : "Keep this text",
				},
			});
			body.dispatchEvent(paste);
		});
		let prompts = 0;
		window.confirm = () => {
			prompts++;
			return prompts === 2;
		};
		await act(async () => decisions.click());
		expect(prompts).toBe(1);
		expect(body.isConnected).toBe(true);
		expect(body.textContent).toBe("Keep this text");

		await act(async () => decisions.click());
		expect(decisions.getAttribute("aria-current")).toBe("page");
		expect(container.querySelector('a[href="/workspace/decisions/new"]')).toBeTruthy();
		await act(async () => docs.click());
		expect(docs.getAttribute("aria-current")).toBe("page");
		expect(container.querySelector('a[href="/workspace/documentation/new"]')).toBeTruthy();
		expect(prompts).toBe(2);
	});

	it("uploads pasted images into MarkdownEditor, toggles Write/Split/Preview, and guards dirty beforeunload", async () => {
		let uploads = 0;
		globalThis.fetch = (async (input) => {
			if (String(input).endsWith("/api/assets")) {
				uploads += 1;
				return Response.json(
					{
						filename: "sketch.png",
						relativePath: "assets/sketch.png",
						absolutePath: "/tmp/assets/sketch.png",
						mimeType: "image/png",
						size: 4,
						markdown: "![sketch](assets/sketch.png)",
						deduplicated: false,
					},
					{ status: 201 },
				);
			}
			return Response.json({}, { status: 404 });
		}) as typeof fetch;

		function Harness() {
			const [value, setValue] = useState("Intro");
			return <MarkdownEditor value={value} onChange={setValue} height={240} label="Body" />;
		}

		await mount(<Harness />);
		const inputs = container.querySelectorAll<HTMLElement>('[aria-label="Body"]');
		expect(inputs).toHaveLength(1);
		const editor = inputs[0]!;
		expect(editor.textContent).toBe("Intro");

		const file = new File([new Uint8Array([1, 2, 3, 4])], "sketch.png", { type: "image/png" });
		await act(async () => {
			const pasteEvent = new window.Event("paste", { bubbles: true, cancelable: true });
			Object.defineProperty(pasteEvent, "clipboardData", {
				value: { files: [file], items: [] },
			});
			editor.dispatchEvent(pasteEvent);
		});

		expect(uploads).toBe(1);
		expect(editor.textContent).toContain("![sketch](assets/sketch.png)");

		// Switch to Preview mode and verify the uploaded asset renders as an <img> with /assets/sketch.png
		await act(async () => findButton("Preview")?.click());
		expect(container.querySelector("img")?.getAttribute("src")).toBe("/assets/sketch.png");

		// Verify beforeunload listener prevents accidental unload while dirty
		const unloadEvent = new window.Event("beforeunload", { cancelable: true });
		window.dispatchEvent(unloadEvent);
		expect(unloadEvent.defaultPrevented).toBe(true);
	});

	it("renders document backlinks, adopts an unmanaged file, and restores/deletes archived documents", async () => {
		let adoptedCalled = false;
		let restoredCalled = false;
		window.confirm = () => true;

		const unmanagedFile: DocumentWithDetail = {
			id: "",
			kind: "file",
			path: "notes.md",
			title: "Notes",
			createdDate: "2026-01-01",
			rawContent: "Plain notes.",
			capabilities: {
				canEdit: true,
				canEditMetadata: false,
				canAdopt: true,
				canArchive: false,
				canRestore: false,
				canDelete: false,
			},
		};
		const adoptedDoc: DocumentWithDetail = {
			id: "doc-7",
			title: "Notes",
			path: "doc-7 - Notes.md",
			createdDate: "2026-01-01",
			rawContent: "Plain notes.",
			capabilities: {
				canEdit: true,
				canEditMetadata: true,
				canAdopt: false,
				canArchive: true,
				canRestore: false,
				canDelete: false,
			},
			referencedBy: {
				tasks: [{ id: "TASK-3", title: "Write notes", status: "In Progress", relation: "explicit" }],
				documents: [],
				decisions: [],
			},
		};

		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (url.includes("/api/document-files/adopt") && init?.method === "POST") {
				adoptedCalled = true;
				return Response.json({ success: true, ...adoptedDoc });
			}
			if (url.includes("/api/document-files")) {
				return Response.json(unmanagedFile);
			}
			if (url.endsWith("/api/docs/doc-7/restore") && init?.method === "POST") {
				restoredCalled = true;
				return Response.json({ success: true });
			}
			if (url.endsWith("/api/docs/doc-7/delete") && init?.method === "POST") {
				return Response.json({ success: true, cleanedRecordIds: ["TASK-3"], notCleaned: [] });
			}
			if (url.endsWith("/api/docs/doc-7")) {
				return Response.json(
					restoredCalled || adoptedCalled
						? adoptedDoc
						: {
								...adoptedDoc,
								archived: true,
								capabilities: {
									canEdit: false,
									canEditMetadata: false,
									canAdopt: false,
									canArchive: false,
									canRestore: true,
									canDelete: true,
								},
							},
				);
			}
			return Response.json({}, { status: 404 });
		}) as typeof fetch;

		await mount(
			<Routes>
				<Route
					path="/documentation/:id/:title?"
					element={<DocumentationDetail refreshVersion={0} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />}
				/>
			</Routes>,
			"/documentation/file?path=notes.md",
		);

		expect(findButton("Adopt as doc")).toBeTruthy();
		await act(async () => findButton("Adopt as doc")?.click());
		expect(adoptedCalled).toBe(true);
		expect(container.textContent).toContain("doc-7");
		expect(container.querySelector('section[aria-label="Referenced by"]')?.textContent).toContain("TASK-3");

		// Now open an archived doc-7 in a fresh router instance and restore it in place
		adoptedCalled = false;
		await mount(
			<Routes key="archived-session">
				<Route
					path="/documentation/:id/:title?"
					element={<DocumentationDetail key="archived-doc" refreshVersion={1} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />}
				/>
			</Routes>,
			"/documentation/7/notes",
		);
		expect(findButton("Restore")).toBeTruthy();
		expect(findButton("Delete")).toBeTruthy();
		await act(async () => findButton("Restore")?.click());
		expect(restoredCalled).toBe(true);

		// Delete the archived doc-7 in another session: the page reports the records that lost their link.
		restoredCalled = false;
		const reported: unknown[] = [];
		await mount(
			<Routes key="delete-session">
				<Route
					path="/documentation/:id/:title?"
					element={
						<DocumentationDetail
							key="deleted-doc"
							refreshVersion={2}
							onRefreshData={async () => {}}
							onDependencyCleanup={(id, report) => reported.push([id, report])}
						/>
					}
				/>
			</Routes>,
			"/documentation/7/notes",
		);
		await act(async () => findButton("Delete")?.click());
		expect(reported).toEqual([["doc-7", { success: true, cleanedRecordIds: ["TASK-3"], notCleaned: [] }]]);
	});

	it.each(["api", "store"])("checks the answer owner in an old link when %s uses the same IDs", async (owner) => {
		const decision: Decision = {
			id: "decision-1", title: "Use UTC", date: "2026-01-01", status: "accepted",
			context: "", decision: "", consequences: "", rawContent: "",
			sourceQuestion: { taskId: "TASK-1", index: 1 }, sourceProject: owner,
		};
		globalThis.fetch = (async (input) =>
			Response.json(String(input).endsWith("/api/decision-statuses") ? ["proposed", "accepted"] : decision)) as typeof fetch;
		await mount(
			<Routes>
				<Route path="/decisions/:id/:title?"
					element={<DecisionDetail decisions={[decision]} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />} />
			</Routes>,
			"/decisions/1/use-utc?fromQuestion=api%3A%3ATASK-1%23q1",
		);
		expect(container.textContent?.includes(decision.title)).toBe(owner === "api");
	});

	it("renders decision lineage and supersedes via the modal", async () => {
		let supersedePayload: unknown = null;
		const oldDecision: DecisionWithDetail = {
			id: "decision-1",
			title: "Use SQLite",
			date: "2026-01-01",
			status: "accepted",
			context: "Small app",
			decision: "SQLite",
			consequences: "Single node",
			rawContent: "## Context\n\nSmall app\n\n## Decision\n\nSQLite\n\n## Consequences\n\nSingle node",
			capabilities: {
				canEdit: true,
				canAccept: false,
				canReject: true,
				canSupersede: true,
				canArchive: true,
				canRestore: false,
				canDelete: false,
				acceptedStatus: "accepted",
				rejectedStatus: "rejected",
				supersededStatus: "superseded",
			},
			lineage: {
				supersedes: [{ id: "decision-0", title: "Flat files", status: "superseded" }],
			},
			referencedBy: {
				tasks: [],
				documents: [{ id: "doc-2", selector: "doc-2", title: "Storage Spec" }],
				decisions: [],
			},
		};
		const newDecision: DecisionWithDetail = {
			id: "decision-2",
			title: "Use Postgres",
			date: "2026-02-01",
			status: "accepted",
			context: "Multi-node",
			decision: "Postgres",
			consequences: "Managed DB",
			rawContent: "## Context\n\nMulti-node\n\n## Decision\n\nPostgres\n\n## Consequences\n\nManaged DB",
		};

		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/decision-statuses")) {
				return Response.json(["proposed", "accepted", "rejected", "superseded"]);
			}
			if (url.endsWith("/api/decisions/decision-1/supersede") && init?.method === "POST") {
				supersedePayload = JSON.parse(String(init.body));
				return Response.json({
					superseded: { ...oldDecision, status: "superseded", supersededBy: "decision-2" },
					successor: newDecision,
					createdSuccessor: true,
				});
			}
			if (url.endsWith("/api/decisions/decision-2")) {
				return Response.json(newDecision);
			}
			return Response.json(oldDecision);
		}) as typeof fetch;

		await mount(
			<Routes>
				<Route
					path="/decisions/:id/:title?"
					element={<DecisionDetail decisions={[oldDecision]} onRefreshData={async () => {}} onDependencyCleanup={() => {}} />}
				/>
			</Routes>,
			"/decisions/1/use-sqlite",
		);

		expect(container.textContent).toContain("Supersedes");
		expect(container.textContent).toContain("decision-0");
		expect(container.querySelector('section[aria-label="Referenced by"]')?.textContent).toContain("Storage Spec");

		const moreActions = container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
		await act(async () => moreActions.click());
		await act(async () => findButton("Supersede")?.click());

		const modalInput = container.querySelector<HTMLInputElement>('form#supersede-decision-form input[type="text"]')!;
		await act(async () => setNativeInputValue(modalInput, "Use Postgres"));
		const submitBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("form") === "supersede-decision-form",
		)!;
		await act(async () => submitBtn.click());

		expect(supersedePayload).toEqual({ title: "Use Postgres" });
		expect(container.querySelector("h1")?.textContent).toBe("Use Postgres");
	});

	it("keeps the owner's records first and keeps matching IDs, folder names and new records in their own project", async () => {
		const own = { id: ".", treePath: ".", projectName: "Commerce" };
		const api = { id: "api", treePath: "api", projectName: "API Service" };
		const docs: DocumentWithDetail[] = [
			{ id: "doc-1", title: "API Guide", path: "ops/guide.md", createdDate: "2026-03-01", rawContent: "", projectScope: api },
			{ id: "doc-1", title: "Team Charter", path: "ops/charter.md", createdDate: "2026-01-01", rawContent: "", projectScope: own },
			{ id: "doc-2", title: "Handbook", path: "handbook.md", createdDate: "2026-02-01", rawContent: "", projectScope: own },
		];
		const decision = {
			id: "decision-1", status: "accepted", date: "2026-01-01", context: "", decision: "", consequences: "", rawContent: "",
		};
		const decisions = [
			{ ...decision, title: "API Policy", date: "2026-02-01", projectScope: api, supersededBy: "decision-2", status: "superseded" },
			{ ...decision, title: "Return Policy", projectScope: own },
		];
		const renderIndex = async (route: string, node: ReactNode) => {
			await act(async () => {
				root?.render(
					<ThemeProvider>
						<BrowserAccessProvider workspaceRecords projectId="commerce">
							<MemoryRouter key={route} basename="/projects/commerce" initialEntries={[`/projects/commerce/${route}`]}>
								{node}
							</MemoryRouter>
						</BrowserAccessProvider>
					</ThemeProvider>,
				);
			});
		};
		const headings = () => [...container.querySelectorAll("h2")].map((heading) => heading.textContent);
		const findRecord = (title: string) =>
			[...container.querySelectorAll("a")].find((item) => item.textContent?.includes(title));
		const chooseProject = async (value: string) => {
			const filter = container.querySelector<HTMLSelectElement>('select[aria-label="Project scope"]')!;
			await act(async () => {
				filter.value = value;
				filter.dispatchEvent(new window.Event("change", { bubbles: true }));
			});
		};
		// New creates the record in the project the list is filtered to, so it opens that project's own new-record page.
		const newRecordHref = (label: string) =>
			[...container.querySelectorAll("a")].find((link) => link.textContent === label)?.getAttribute("href");
		await renderIndex("documentation", <DocumentationIndex docs={docs} isLoading={false} onRetry={() => {}} />);
		expect(findRecord("Team Charter")?.getAttribute("href")).toBe("/projects/commerce/documentation/1/team-charter");
		expect(findRecord("API Guide")?.getAttribute("href")).toBe("/projects/api/documentation/1/api-guide");
		expect(headings()).toEqual([expect.stringContaining(own.projectName), expect.stringContaining(api.projectName)]);
		const folders = [...container.querySelectorAll<HTMLButtonElement>("h3 button")].filter((item) =>
			item.textContent?.includes("ops"),
		);
		expect(folders).toHaveLength(2);
		await act(async () => folders[0]!.click());
		expect(findRecord("Team Charter")?.closest("[hidden]")).toBeTruthy();
		expect(findRecord("API Guide")?.closest("[hidden]")).toBeNull();
		expect(container.querySelector('select[aria-label="Project scope"]')).toBeTruthy();
		expect(newRecordHref("New doc")).toBe("/projects/commerce/documentation/new");
		await chooseProject("api");
		expect(findRecord("Handbook")).toBeUndefined();
		expect(findRecord("API Guide")).toBeTruthy();
		expect(newRecordHref("New doc")).toBe("/projects/api/documentation/new");
		await renderIndex(
			"decisions",
			<DecisionLog decisions={decisions} statuses={["proposed", "accepted", "superseded"]} />,
		);
		expect(container.querySelector('select[aria-label="Project scope"]')).toBeTruthy();
		expect(findRecord("Return Policy")?.getAttribute("href")).toBe("/projects/commerce/decisions/1/return-policy");
		expect(findRecord("API Policy")?.getAttribute("href")).toBe("/projects/api/decisions/1/api-policy");
		expect(findRecord("decision-2")?.getAttribute("href")).toStartWith("/projects/api/decisions/2");
		expect(headings()).toEqual([expect.stringContaining(own.projectName), expect.stringContaining(api.projectName)]);
		expect(newRecordHref("New decision")).toBe("/projects/commerce/decisions/new");
		await chooseProject("api");
		expect(newRecordHref("New decision")).toBe("/projects/api/decisions/new");
		await chooseProject(".");
		expect(newRecordHref("New decision")).toBe("/projects/commerce/decisions/new");
	});

	it("links the owner's task IDs in its own documents to the task's page, from the text and from the editor", async () => {
		const task = (id: string, title: string) => ({
			id, title, status: "To Do", assignee: [], labels: [], dependencies: [], createdDate: "2026-12-01",
		});
		const tasksByOverview: Record<string, ReturnType<typeof task>[]> = {
			"/projects/@root/api/overview": [task("ORB-1", "Roll out the cluster")],
			"/projects/commerce/api/overview": [task("COM-1", "Open the storefront")],
		};
		const doc: DocumentWithDetail = {
			id: "doc-1", title: "Orbit overview", path: "doc-1 - Orbit-overview.md", createdDate: "2026-12-01",
			rawContent: "Related rollout task: [[ORB-1]], also ORB-1. Storefront: COM-1.",
		};
		const requests: string[] = [];
		globalThis.fetch = (async (input) => {
			const { pathname, search } = new URL(String(input), "http://localhost");
			requests.push(pathname + search);
			if (pathname.endsWith("/api/record-index")) return Response.json({ docs: [doc], decisions: [], statuses: [] });
			if (pathname.endsWith("/api/docs/doc-1")) return Response.json(doc);
			// The Overview's read of a project, which the sidebar also makes: its counts and, with its records, its tasks.
			const tasks = tasksByOverview[pathname];
			if (tasks) return Response.json({ projectName: "Orbit", openTasks: tasks.length, tasks });
			return Response.json({}, { status: 404 });
		}) as typeof fetch;
		let pageLoads = 0;
		const openDocument = async ({ projectId, query = "", rootHasBacklog = true }: {
			projectId?: string;
			query?: string;
			rootHasBacklog?: boolean;
		} = {}) => {
			const base = projectId ? `/projects/${projectId}` : "/workspace";
			const page = ++pageLoads;
			await act(async () => {
				root?.render(
					// Each call loads a fresh page: the workspace provider reads its root name only when it mounts.
					<ThemeProvider key={page}>
						<WorkspaceProvider
							rootName={rootHasBacklog ? "Orbit" : undefined}
							projects={[{ id: "commerce", path: "./commerce", isSuperproject: true }]}
						>
							<MemoryRouter basename={base} initialEntries={[`${base}/documentation/1${query}`]}>
								<BrowserAccessProvider workspaceRecords projectId={projectId}>
									<WorkspaceRecords onDependencyCleanup={() => {}} />
								</BrowserAccessProvider>
							</MemoryRouter>
						</WorkspaceProvider>
					</ThemeProvider>,
				);
			});
			// The records, then the document, arrive in turn.
			for (let step = 0; step < 5; step++) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
		};
		const taskLinks = (id: string) =>
			[...container.querySelectorAll<HTMLAnchorElement>(".wmde-markdown a")].filter((link) => link.textContent === id);
		// Compare addresses, never elements: printing a failed comparison of DOM elements does not finish.
		const taskHrefs = (id: string) => taskLinks(id).map((link) => link.getAttribute("href"));
		const rootTaskPage = "/projects/@root/board/ORB-1/roll-out-the-cluster";

		await openDocument();
		expect(taskHrefs("ORB-1")).toEqual([rootTaskPage, rootTaskPage]);
		expect(taskHrefs("COM-1")).toEqual([]);
		// The records router has no task routes, so a plain click is left to the browser, which loads the task's page.
		let followed: boolean | undefined;
		document.addEventListener("click", (event) => {
			followed = !event.defaultPrevented;
			event.preventDefault();
		}, { once: true });
		await act(async () => taskLinks("ORB-1")[0]!.click());
		expect(followed).toBe(true);

		// A parent project's records link its own tasks only.
		await openDocument({ projectId: "commerce" });
		expect(taskHrefs("COM-1")).toEqual(["/projects/commerce/board/COM-1/open-the-storefront"]);
		expect(taskHrefs("ORB-1")).toEqual([]);

		// A workspace root without its own Backlog project has no tasks to read: its document still opens, unlinked.
		requests.length = 0;
		await openDocument({ rootHasBacklog: false });
		expect(container.querySelector(".wmde-markdown")?.textContent).toContain("Related rollout task");
		expect(taskHrefs("ORB-1")).toEqual([]);
		expect(requests.filter((request) => request.startsWith("/projects/@root/api/overview"))).toEqual([]);

		await openDocument({ query: "?edit=true" });
		const mark = container.querySelector<HTMLElement>('.cm-record-link[data-record-id="ORB-1"]')!;
		// Cmd or Ctrl click in the editor opens this address in a new tab.
		expect(mark.dataset.recordHref).toBe(rootTaskPage);
		await act(async () => mark.dispatchEvent(new window.MouseEvent("mouseover", { bubbles: true })));
		const cardLinks = [...container.querySelectorAll<HTMLAnchorElement>("a")].filter((link) =>
			link.textContent?.startsWith("Open in"),
		);
		expect(cardLinks.map((link) => [link.textContent?.trim(), link.getAttribute("href")])).toEqual([
			["Open in new tab↗", rootTaskPage],
		]);
		// Reading the task list (/api/tasks) would create the owner's missing backlog folders.
		expect(requests.filter((path) => path.endsWith("/api/tasks"))).toEqual([]);
	});

	it("opens return links and the source question in a parent project using its remembered layout", async () => {
		localStorage.setItem("backlog.tasks.layout", "flow");
		const record: Decision = {
			id: "decision-1", title: "Stock", status: "Accepted", date: "2026-01-01",
			context: "", decision: "", consequences: "", rawContent: "",
			sourceQuestion: { taskId: "COM-1", index: 2 },
		};
		await mount(
			<BrowserAccessProvider workspaceRecords projectId="commerce">
				<DecisionPageLayout outlineKey="decision-1" record={{...record, referencedBy: {
					tasks: [{ id: "COM-1", title: "Check orders", status: "Done", relation: "explicit" }],
					documents: [], decisions: [],
				}}} title={record.title} status={record.status}>{record.context}</DecisionPageLayout>
			</BrowserAccessProvider>, "/decisions/1",
		);
		expect(container.querySelector('a[href="/projects/commerce/flow/COM-1/check-orders"]')).toBeTruthy();
		expect(container.querySelector('a[href="/projects/commerce/flow/COM-1#q2"]')?.textContent).toBe("commerce::COM-1#q2");
	});

	it("opens the owning record from a task, Markdown and the return links after a workspace move", async () => {
		const task: Task = {
			id: "TASK-12",
			title: "Migrate storage layer",
			status: "In Progress",
			assignee: [],
			createdDate: "2026-01-10",
			labels: [],
			dependencies: [],
			decisions: [".::decision-1"],
			documentation: [".::doc-2#export"],
			references: ["ops::doc-2", "src/index.ts"],
			description: "See [[.::doc-2]] and ops::decision-1.",
		};
		const detail: TaskDetail = {
			...toTaskDetail(task, { tasks: [task], archivedTasks: [], statuses: ["To Do", "In Progress", "Done"] }),
			resolvedDecisions: [{ id: ".::decision-1", title: "Use SQLite", status: "accepted" }],
			resolvedDocuments: [{ id: ".::doc-2", selector: ".::doc-2", title: "Storage guide" }],
		};
		await mount(
			<BrowserAccessProvider projectId="api"><TaskDetails task={detail} onClose={() => {}} /></BrowserAccessProvider>,
			"/tasks/TASK-12",
		);
		const destinations = () => [...container.querySelectorAll("a")].map((link) => link.getAttribute("href"));
		expect(destinations()).toEqual(expect.arrayContaining([
			"/workspace/decisions/1/use-sqlite",
			"/workspace/documentation/2/storage-guide#export",
			"/projects/ops/documentation/2",
			"/workspace/documentation/2",
			"/projects/ops/decisions/1",
		]));
		await mount(
			<BrowserAccessProvider workspaceRecords>
				<RecordBacklinksSection referencedBy={{
					tasks: [{ id: "api::TASK-12", title: task.title, status: task.status, relation: "explicit" }],
					documents: [{id:"api::doc-1",selector:"api::doc-1",title:"Notes"}],
					decisions: [{id:"ops::decision-1",title:"Replicas",status:"accepted"}],
				}} />
			</BrowserAccessProvider>,
			"/documentation/2",
		);
		expect(destinations()).toEqual([
			"/projects/api/tasks/TASK-12/migrate-storage-layer",
			"/projects/api/documentation/1/notes",
			"/projects/ops/decisions/1/replicas",
		]);
	});

	it("surfaces governing decisions and supersession warnings with active successor link on TaskDetails", async () => {
		const baseTask: Task = {
			id: "TASK-12",
			title: "Migrate storage layer",
			status: "In Progress",
			assignee: [],
			createdDate: "2026-01-10",
			labels: [],
			dependencies: [],
			decisions: ["decision-1"],
		};
		const task: TaskDetail = {
			...toTaskDetail(baseTask, {
				tasks: [baseTask],
				archivedTasks: [],
				statuses: ["To Do", "In Progress", "Done"],
			}),
			resolvedDecisions: [{ id: "decision-1", title: "Use SQLite", status: "superseded" }],
			decisionNotices: [
				{
					decisionId: "decision-1",
					title: "Use SQLite",
					status: "superseded",
					supersededBy: "decision-2",
					activeSuccessorId: "decision-3",
					activeSuccessorTitle: "Use Managed Postgres",
				},
			],
		};

		await mount(<TaskDetails task={task} onClose={() => {}} />, "/tasks/TASK-12");
		expect(container.textContent).toContain("Governing decision decision-1 was superseded.");
		expect(container.textContent).toContain("Use Managed Postgres");
		expect(container.querySelector('a[href="/decisions/3"]')?.textContent).toBe("decision-3");
		expect(container.textContent).toContain("Use SQLite");
	});
});
