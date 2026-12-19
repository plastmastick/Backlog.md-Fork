import { afterEach, beforeEach, expect, it, jest, spyOn } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { applyBrowserConfigUpdates } from "../core/config-schema.ts";
import type { BacklogConfig } from "../types/index.ts";
import Settings from "../web/components/Settings.tsx";
import UsersPage from "../web/components/UsersPage.tsx";
import { BrowserAccessProvider } from "../web/contexts/BrowserAccessContext.tsx";
import { I18nProvider, useI18n } from "../web/contexts/I18nContext.tsx";
import { ApiClient } from "../web/lib/api.ts";
import { comboboxValue, findCombobox, selectComboboxOption, setNativeInputValue } from "./react-dom-input.ts";

const originalFetch = globalThis.fetch;
const globals = ["window", "document", "navigator", "Element", "HTMLElement", "Event", "IS_REACT_ACT_ENVIRONMENT"];
const originalGlobals = new Map(globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
let root: Root | undefined;
let dom: JSDOM | undefined;

beforeEach(() => {
	dom = new JSDOM("<div id='root'></div>", { url: "http://localhost" });
	(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
	globalThis.window = dom.window as unknown as Window & typeof globalThis;
	globalThis.document = dom.window.document as unknown as Document;
	globalThis.navigator = dom.window.navigator as unknown as Navigator;
	globalThis.Element = dom.window.Element;
	globalThis.HTMLElement = dom.window.HTMLElement;
	globalThis.Event = dom.window.Event;
	// See react-dom-input.ts: typing into a field needs these no-ops.
	const prototype = dom.window.HTMLElement.prototype as unknown as { attachEvent: () => void; detachEvent: () => void };
	prototype.attachEvent = () => {};
	prototype.detachEvent = () => {};
});

afterEach(() => {
	jest.useRealTimers();
	act(() => root?.unmount());
	dom?.window.close();
	globalThis.fetch = originalFetch;
	for (const [name, descriptor] of originalGlobals) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
});

const config: BacklogConfig = {
	projectName: "Settings test",
	statuses: ["To Do", "Done"],
	labels: [],
	dateFormat: "YYYY-MM-DD",
	definitionOfDone: ["Old item"],
	defaultEditor: "vim",
};

/**
 * Answers the page's requests with `config` and returns the body of every save it receives. With `refuseSaves` set,
 * the server answers every save with an error.
 */
function serveConfig({ refuseSaves = false, initial = config }: { refuseSaves?: boolean; initial?: BacklogConfig } = {}): Record<string, unknown>[] {
	const writes: Record<string, unknown>[] = [];
	let current = initial;
	globalThis.fetch = (async (input, init) => {
		const path = String(input);
		if (path.endsWith("/statuses")) return Response.json(config.statuses);
		if (init?.method === "PUT") {
			const body = JSON.parse(String(init.body)) as Record<string, unknown>;
			writes.push(body);
			if (refuseSaves) return Response.json({ error: "Refused" }, { status: 500 });
			const applied = applyBrowserConfigUpdates(current, body);
			if (!applied.ok) return Response.json({ error: applied.error }, { status: 400 });
			current = applied.next;
			return Response.json(current);
		}
		return Response.json(current);
	}) as typeof fetch;
	return writes;
}

/** Renders the Settings page, as a published site shows it when `readOnly` is set. */
function SetRussian() {
	const { setPreference } = useI18n();
	return <button type="button" onClick={() => setPreference("ru")}>Switch to RU</button>;
}

async function renderSettings({ readOnly = false, languageTest = false } = {}) {
	const container = document.getElementById("root")!;
	root = createRoot(container);
	const page = readOnly ? (
		<BrowserAccessProvider snapshot={{ version: "1.0.0", config }}>
			<Settings />
		</BrowserAccessProvider>
	) : (
		<Settings />
	);
	await act(async () => root?.render(languageTest ? <I18nProvider initialPreference="en"><SetRussian />{page}</I18nProvider> : page));
	return container;
}

function button(name: string) {
	const result = Array.from(document.querySelectorAll("button")).find((item) => item.textContent?.trim() === name);
	if (!result) throw new Error(`Missing button: ${name}`);
	return result;
}

function field<Field extends HTMLElement = HTMLInputElement>(selector: string) {
	const result = document.querySelector<Field>(selector);
	if (!result) throw new Error(`Missing field: ${selector}`);
	return result;
}

it("only sends explicitly changed CRM flags and localizes the section", async () => {
	const writes = serveConfig({ initial: { ...config, webShowUsers: false, webShowTracker: true, webShowReleases: true, webShowStageDurations: true } });
	const page = await renderSettings({ languageTest: true });
	expect(page.textContent).toContain("CRM extensions");
	expect(field("#webShowUsers").checked).toBe(false);
	await act(async () => field("#webShowUsers").click());
	await act(async () => field("#webShowReleases").click());
	await act(async () => field("#webShowReleases").click());
	jest.useFakeTimers();
	await act(async () => button("Save").click());
	expect(Object.entries(writes[0] ?? {}).filter(([key]) => key.startsWith("webShow"))).toEqual([["webShowUsers", true]]);
	await act(async () => jest.runAllTimers());
	await act(async () => button("Switch to RU").click());
	expect(page.textContent).toContain("Расширения CRM");
});

it("keeps newer CRM visibility from another tab on a partial save", async () => {
	const writes = serveConfig({ initial: { ...config, webShowTracker: true, webShowUsers: true } });
	await renderSettings();
	await new ApiClient().updateConfig({ ...config, webShowTracker: false });
	await act(async () => field("#webShowUsers").click());
	jest.useFakeTimers();
	await act(async () => button("Save").click());
	expect(writes[1]).not.toHaveProperty("webShowTracker");
	expect(writes[1]?.webShowUsers).toBe(false);
	expect(field("#webShowTracker").checked).toBe(false);
	await act(async () => jest.runAllTimers());
});

it("keeps CRM flags editable after refusal and cancels back to the snapshot", async () => {
	serveConfig({ refuseSaves: true });
	const page = await renderSettings();
	await act(async () => field("#webShowStageDurations").click());
	await act(async () => button("Save").click());
	expect(page.textContent).toContain("Refused");
	expect(button("Save").disabled).toBe(false);
	await act(async () => button("Cancel").click());
	expect(field("#webShowStageDurations").checked).toBe(true);
});

it("offers no editor command field and saves an empty checklist after its last item is removed", async () => {
	const writes = serveConfig();
	const container = await renderSettings();
	expect(container.querySelector("#defaultEditor")).toBeNull();
	await act(async () => button("Remove").click());
	// A successful save starts a 3 second timer that hides its message. Fake timers let the test
	// finish that timer without waiting for it.
	jest.useFakeTimers();
	await act(async () => button("Save").click());
	expect(writes).toHaveLength(1);
	expect(writes[0]?.definitionOfDone).toEqual([]);
	await act(async () => jest.runAllTimers());
});

it("keeps Save disabled while the only change is an empty Definition of Done item", async () => {
	serveConfig();
	await renderSettings();
	await act(async () => button("Add item").click());
	const added = field('input[aria-label="Definition of Done item 2"]');
	expect(document.activeElement).toBe(added);
	// Save leaves out empty items, so saving now would rewrite the config with the values it already holds.
	expect(button("Save").disabled).toBe(true);
	await act(async () => setNativeInputValue(added, "New item"));
	expect(button("Save").disabled).toBe(false);
});

it("offers None for a default status that is not set, and choosing it again leaves nothing to save", async () => {
	serveConfig();
	await renderSettings();
	// The fixture stores no default status.
	const defaultStatus = findCombobox(document, "Default status");
	expect(comboboxValue(defaultStatus)).toBe("");
	expect(defaultStatus.textContent).toBe("None");
	await selectComboboxOption(defaultStatus, "To Do");
	expect(button("Save").disabled).toBe(false);
	await selectComboboxOption(defaultStatus, "");
	expect(button("Save").disabled).toBe(true);
});

it("returns to the stored settings on Cancel, after a save the server refused", async () => {
	serveConfig({ refuseSaves: true });
	await renderSettings();
	// The fixture leaves auto commit unset.
	const autoCommit = field("#autoCommit");
	await act(async () => autoCommit.click());
	await act(async () => button("Save").click());
	expect(document.querySelectorAll('[role="alert"]')).toHaveLength(1);
	await act(async () => button("Cancel").click());
	expect(autoCommit.checked).toBe(false);
	expect(document.querySelectorAll('[role="alert"]')).toHaveLength(0);
	expect(button("Save").disabled).toBe(true);
});

it("moves focus to the first field Save finds invalid, and sends nothing", async () => {
	const writes = serveConfig();
	await renderSettings();
	const projectName = field("#projectName");
	await act(async () => setNativeInputValue(projectName, " "));
	await act(async () => setNativeInputValue(field("#defaultPort"), "70000"));
	await act(async () => button("Save").click());
	// Save sits in the header, so the message under the field can be out of view.
	expect(document.activeElement).toBe(projectName);
	expect(writes).toHaveLength(0);
});

it.each([
	["key", "bad key", "must start with a letter or digit", "Ключ проекта должен начинаться"],
	["name", " ", "non-empty project name", "Введите непустое название проекта"],
	["code", "1a", "The code must start", "Код должен начинаться"],
	["code", "sam", "ignoring case", "без учёта регистра"],
] as const)("retranslates the displayed project %s error without saving or changing fields (%s)", async (fieldName, value, en, ru) => {
	const writes = serveConfig({ initial: { ...config, boardProjects: [{ key: "sample", name: "Sample project", code: "SAM" }] } });
	await renderSettings({ languageTest: true });
	await act(async () => button("Add project").click());
	const newFields = { key: field("#board-project-1-key"), name: field("#board-project-1-name"), code: field("#board-project-1-code") };
	const values = { key: "other", name: "Sample actual input", code: "OTH", [fieldName]: value };
	await act(async () => {
		for (const name of ["key", "name", "code"] as const) setNativeInputValue(newFields[name], values[name]);
	});
	await act(async () => button("Save").click());
	const invalid = newFields[fieldName];
	const issue = () => document.getElementById(invalid.getAttribute("aria-describedby") ?? "")?.textContent;
	expect(issue()).toContain(en);
	expect(document.activeElement).toBe(invalid);
	await act(async () => button("Switch to RU").click());
	expect(issue()).toContain(ru);
	for (const name of ["key", "name", "code"] as const) expect(newFields[name].value).toBe(values[name]);
	expect(writes).toEqual([]);
});

it("validates color input and can reset the saved override", async () => {
	const writes = serveConfig();
	await renderSettings();
	const color = field("#task-type-color-0");
	await act(async () => setNativeInputValue(color, "red"));
	await act(async () => button("Save").click());
	expect(writes).toEqual([]);
	expect(color.getAttribute("aria-invalid")).toBe("true");
	expect(document.activeElement).toBe(color);
	await act(async () => setNativeInputValue(color, "#16354a"));
	jest.useFakeTimers();
	await act(async () => button("Save").click());
	expect(writes[0]?.taskTypeColors).toEqual({ bug: "#16354a" });
	const reset = color.parentElement?.querySelector("button");
	if (!reset) throw new Error("Missing reset control");
	await act(async () => reset.click());
	await act(async () => button("Save").click());
	expect(writes[1]?.taskTypeColors).toEqual({});
	await act(async () => jest.runAllTimers());
});

it("does not undo a color reset from another tab when saving only the port", async () => {
	const writes = serveConfig({ initial: { ...config, taskTypeColors: { bug: "#16354a" } } });
	await renderSettings();
	const color = field("#task-type-color-0");
	expect(color.value).toBe("#16354a");
	const reset = await new ApiClient().updateConfig({ ...config, taskTypeColors: {} });
	expect(reset.taskTypeColors).toEqual({});
	await act(async () => setNativeInputValue(field("#defaultPort"), "7342"));
	jest.useFakeTimers();
	await act(async () => button("Save").click());
	expect(writes).toHaveLength(2);
	expect(writes[1]?.defaultPort).toBe(7342);
	expect(writes[1]).not.toHaveProperty("taskTypeColors");
	expect(color.value).toBe("");
	await act(async () => jest.runAllTimers());
});

it.each(["rename", "add"] as const)("keeps a catalog updated by another tab (%s) when saving the port", async (change) => {
	const first = { key: "sample", name: "Sample project", code: "SMP" };
	const original = { ...config, boardProjects: [first] };
	const writes = serveConfig({ initial: original });
	await renderSettings();
	const name = field("#board-project-0-name");
	const externalCatalog = change === "rename"
		? [{ ...first, name: "Renamed project" }]
		: [first, { key: "other", name: "Other project", code: "OTH" }];
	await new ApiClient().updateConfig({ ...original, boardProjects: externalCatalog });
	// The normalized name is unchanged even if the user typed surrounding spaces.
	await act(async () => {
		setNativeInputValue(name, ` ${first.name} `);
		setNativeInputValue(field("#defaultPort"), "7342");
	});
	jest.useFakeTimers();
	await act(async () => button("Save").click());
	expect(writes).toHaveLength(2);
	expect(writes[1]?.defaultPort).toBe(7342);
	const saved = await new ApiClient().fetchConfig();
	expect(saved.defaultPort).toBe(7342);
	expect(saved.boardProjects).toEqual(externalCatalog);
	expect(writes[1]).not.toHaveProperty("boardProjects");
	expect(name.value).toBe(externalCatalog[0]!.name);
	expect(document.querySelector('[role="alert"]')).toBeNull();
	await act(async () => setNativeInputValue(name, "Project renamed on purpose"));
	await act(async () => button("Save").click());
	const editedCatalog = externalCatalog.map((entry) => entry.key === first.key ? { ...entry, name: "Project renamed on purpose" } : entry);
	expect(writes[2]?.boardProjects).toEqual(editedCatalog);
	expect((await new ApiClient().fetchConfig()).boardProjects).toEqual(editedCatalog);
	await act(async () => jest.runAllTimers());
});

it("sets and resets a color for the custom task type constructor", async () => {
	const writes = serveConfig({ initial: { ...config, types: ["constructor"], taskTypeColors: {} } });
	await renderSettings();
	const fieldColor = field("#task-type-color-0");
	expect(fieldColor.value).toBe("");
	await act(async () => setNativeInputValue(fieldColor, "#16354a"));
	jest.useFakeTimers();
	await act(async () => button("Save").click());
	expect(writes[0]?.taskTypeColors).toEqual({ constructor: "#16354a" });
	await act(async () => button("Reset color").click());
	await act(async () => button("Save").click());
	expect(writes[1]?.taskTypeColors).toEqual({});
	expect(fieldColor.value).toBe("");
	expect(fieldColor.parentElement?.querySelector("span")?.style.backgroundColor).toBe("");
	expect(button("Save").disabled).toBe(true);
	await act(async () => jest.runAllTimers());
});

it.each([false, true])("shows participant roles without optimistic writes (read-only: %s)", async (readOnly) => {
	const read = spyOn(ApiClient.prototype, "fetchParticipantRoles").mockResolvedValue([
		{ login: "@sample-first", role: "Analyst" }, { login: "@sample-second", role: null },
	]);
	const updates = spyOn(ApiClient.prototype, "updateParticipantRole").mockResolvedValue(undefined);
	try {
		const container = document.getElementById("root")!;
		root = createRoot(container);
		await act(async () => root?.render(<BrowserAccessProvider snapshot={readOnly ? { version: "test", config } : undefined}>
			<UsersPage />
		</BrowserAccessProvider>));
		expect(container.textContent).toContain("@sample-first");
		expect(container.textContent).toContain("@sample-second");
		if (readOnly) {
			expect(container.querySelector("select")).toBeNull();
			expect(container.textContent).toContain("Analyst");
			expect(updates).not.toHaveBeenCalled();
			return;
		}
		const select = field<HTMLSelectElement>('select[aria-label="Role for @sample-first"]');
		const choose = (value: string) => act(async () => {
			select.value = value;
			select.dispatchEvent(new Event("change", { bubbles: true }));
		});
		updates.mockRejectedValueOnce(new Error("Refused"));
		await choose("PO");
		expect(select.value).toBe("Analyst");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("previous value");
		await choose("QA");
		expect(select.value).toBe("QA");
		await choose("");
		expect(select.value).toBe("");
		expect(updates.mock.calls).toEqual([["@sample-first", "PO"], ["@sample-first", "QA"], ["@sample-first", null]]);
	} finally {
		read.mockRestore();
		updates.mockRestore();
	}
});

it("adds a board project, validates its fields, and locks its key and code after save", async () => {
	const writes = serveConfig();
	await renderSettings();
	await act(async () => button("Add project").click());
	await act(async () => button("Save").click());
	expect(writes).toEqual([]);
	const key = field('input[name="key"]');
	const name = field('input[name="name"]');
	const code = field('input[name="code"]');
	expect(document.activeElement).toBe(key);
	expect(key.getAttribute("aria-invalid")).toBe("true");
	expect(document.getElementById(key.getAttribute("aria-describedby") ?? "")?.textContent).toContain("The project key");
	await act(async () => {
		setNativeInputValue(key, "alpha");
		setNativeInputValue(name, "Sample Alpha");
		setNativeInputValue(code, "ALP");
	});
	jest.useFakeTimers();
	await act(async () => button("Save").click());
	expect(writes[0]?.boardProjects).toEqual([{ key: "alpha", name: "Sample Alpha", code: "ALP" }]);
	expect(key.readOnly).toBe(true);
	expect(name.readOnly).toBe(false);
	expect(code.readOnly).toBe(true);
	await act(async () => button("Add project").click());
	const nextKey = field("#board-project-1-key");
	const nextName = field("#board-project-1-name");
	const nextCode = field("#board-project-1-code");
	await act(async () => {
		setNativeInputValue(nextKey, "beta");
		setNativeInputValue(nextName, "Sample Beta");
		setNativeInputValue(nextCode, "alp");
		button("Save").click();
	});
	expect(writes).toHaveLength(1);
	expect(document.activeElement).toBe(nextCode);
	expect(nextCode.getAttribute("aria-invalid")).toBe("true");
	expect(document.getElementById(nextCode.getAttribute("aria-describedby") ?? "")?.textContent).toContain("ignoring case");
	expect(document.querySelector('[aria-label="Remove unsaved project 1"]')).toBeNull();
	await act(async () => button("Remove row").click());
	expect(document.querySelector("#board-project-1-key")).toBeNull();
	expect(key.value).toBe("alpha");
	expect(button("Save").disabled).toBe(true);
	await act(async () => jest.runAllTimers());
});

it("shows a published site's settings as text, without controls that cannot save", async () => {
	const container = await renderSettings({ readOnly: true });
	expect(container.textContent).toContain("Settings test");
	expect(container.textContent).toContain("Old item");
	expect(container.querySelectorAll("input, select, textarea, button")).toHaveLength(0);
});
