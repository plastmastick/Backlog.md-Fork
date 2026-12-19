import type {
	AcceptanceCriterion,
	ChecklistItemNumbers,
	Task,
	TaskStageEntry,
	TaskUpdateInput,
	WorkflowHistoryEntry,
} from "../types/index.ts";
import { validateStageHistory } from "../utils/stage-durations.ts";

export type StoredEvent = WorkflowHistoryEntry & { initial?: true };

/** Append only the new command, never the projected legacy prefix. */
export function storedHistory(task: Task, previous?: Task, raw?: unknown) {
	if (previous) {
		const additions = task.workflowHistory?.slice(previous.workflowHistory?.length ?? 0) ?? [];
		if (!additions.length) return raw;
		return [...(Array.isArray(raw) ? raw : []), ...additions];
	}
	const stages = task.statusHistory;
	const events =
		task.workflowHistory ??
		stages?.map(({ status, enteredAt }, i) => ({
			at: enteredAt,
			status,
			...(i && { from: stages[i - 1]?.status }),
		}));
	if (!events?.length) return;
	return stages?.[0]?.initial ? [{ ...events[0], initial: true }, ...events.slice(1)] : events;
}

export function projectHistory(
	stages: TaskStageEntry[] | undefined,
	raw: unknown,
	status: string,
	history: StoredEvent[] = [],
) {
	const legacy = stages ?? [];
	const matches = new Map<number, StoredEvent>();
	const consumed = new Set<StoredEvent>();
	// Reserve precise matches before assigning original second-only commands in file order.
	for (const precise of [true, false]) {
		for (const event of history) {
			if (!event.status || event.at.includes(".") !== precise) continue;
			const index = legacy.findIndex(
				(stage, i) =>
					!matches.has(i) &&
					stage.status === event.status &&
					(precise ? stage.enteredAt === event.at : stage.enteredAt.slice(0, 19) === event.at.slice(0, 19)),
			);
			if (index < 0) continue;
			matches.set(index, event);
			consumed.add(event);
		}
	}
	const events = [...history];
	const firstTransition = events.find((event) => event.status);
	const tail = legacy.at(-1);
	// An unrelated manual edit can leave a stale prefix. Start measurements at the next observed change.
	const stale =
		!matches.size &&
		tail &&
		firstTransition?.from &&
		tail.enteredAt.slice(0, 19) < firstTransition.at.slice(0, 19) &&
		tail.status.toLowerCase() !== firstTransition.from.toLowerCase();
	const oldEvents = new Set<StoredEvent>();
	legacy.forEach(({ status, enteredAt, initial }, i) => {
		const stage = Array.isArray(raw) ? raw[i] : undefined;
		const index = Number.isSafeInteger(stage?.workflow_index) && stage.workflow_index >= 0 ? stage.workflow_index : i;
		// Split checklist positions count restored visits, not pending duplicate commands.
		const current = stage?.with_checklist === true ? events.filter((event) => !consumed.has(event))[index] : undefined;
		const combined = current && !current.status;
		const match = matches.get(i);
		const from = stage?.from ?? match?.from ?? legacy[i - 1]?.status;
		const restored: StoredEvent = {
			...match,
			at: enteredAt,
			status,
			...(initial && { initial }),
			...(typeof from === "string" && { from }),
		};
		if (combined) {
			for (const action of ["checked", "unchecked"] as const) {
				const split = current[action];
				if (!split) continue;
				const other = match?.[action];
				restored[action] = itemNumbers(
					[...new Set([...(split.ac ?? []), ...(other?.ac ?? [])])],
					[...new Set([...(split.dod ?? []), ...(other?.dod ?? [])])],
				);
			}
		}
		oldEvents.add(restored);
		// A match refines a workflow command in place. Only missing visits need insertion.
		if (match) {
			events[events.indexOf(match)] = restored;
			if (combined) events.splice(events.indexOf(current), 1);
		} else if (combined) {
			events[events.indexOf(current)] = restored;
		} else {
			events.splice(index, 0, restored);
		}
	});
	// A second-only command cannot precede the precise visit it follows in that second.
	const times = new Map<StoredEvent, number>();
	let previousTime = 0;
	for (const event of events) {
		let time = Date.parse(event.at);
		if (!event.at.includes(".") && Math.floor(previousTime / 1000) === time / 1000) time = previousTime;
		times.set(event, time);
		previousTime = time;
	}
	events.sort(
		(a, b) => (times.get(a) ?? 0) - (times.get(b) ?? 0) || Number(oldEvents.has(b)) - Number(oldEvents.has(a)),
	);
	const visits: TaskStageEntry[] = [];
	for (const event of events) {
		if (!event.status || (stale && oldEvents.has(event))) continue;
		const last = visits.at(-1);
		if (last?.status === "Draft" && !event.from) visits.length = 0;
		visits.push({
			status: event.status,
			enteredAt: new Date(times.get(event) ?? event.at).toISOString(),
			...(event.initial && { initial: true }),
		});
	}
	return {
		workflowHistory: events.length
			? events.map((source) => {
					const { initial: _, ...event } = source;
					const time = times.get(source);
					// Branch merging sorts the projection again. Keep the same lower bound there.
					if (time !== undefined && time > Date.parse(event.at)) event.at = new Date(time).toISOString();
					return event;
				})
			: undefined,
		statusHistory: validateStageHistory(visits, status),
	};
}

/*
 * Workflow history: one entry per Backlog command that put a task on the board or changed its status
 * or checkboxes. Every interface saves tasks through core, and core calls these functions, so each
 * recording rule lives here and nowhere else. An entry never names who ran the command.
 */

/**
 * The status a command changes from: the displayed status when the command sets one, otherwise the
 * file's. `saveLockedTask` also passes it to the status change callback, so changing it changes that too.
 */
export function statusBefore(previous: Task, visible?: Task, input?: TaskUpdateInput): string {
	return (input?.status !== undefined ? visible?.status : undefined) ?? previous.status ?? "";
}

/** A created task or a promoted draft starts on the board. There is no status before it. */
export function recordEnteredBoard(task: Task): void {
	const at = task.statusHistory?.[0]?.enteredAt ?? new Date().toISOString();
	task.workflowHistory = [...(task.workflowHistory ?? []), { at, status: task.status }];
}

/**
 * Keep the history of the file being saved, plus an entry when the command changed the status or
 * ticked or cleared checkboxes. `previous` is that file before the command; `visible` and `input`
 * are the displayed task and the requested edit, when the command has them.
 */
export function recordWorkflowChanges(previous: Task, task: Task, visible?: Task, input?: TaskUpdateInput): void {
	appendChange(previous, task, statusBefore(previous, visible, input), task.status);
}

/**
 * Demotion takes a task off the board even when the draft keeps its status for a later promotion.
 * The entry starts from the status the person saw.
 */
export function recordMovedToDrafts(previous: Task, draft: Task, visible: Task): void {
	appendChange(previous, draft, visible.status, "Draft");
}

// Projected and fully stored events can have different property order. Keep array order intact.
function eventKey(entry: object) {
	return JSON.stringify(entry, (_, value) =>
		value && typeof value === "object" && !Array.isArray(value)
			? Object.fromEntries(
					Object.keys(value)
						.sort()
						.map((name) => [name, value[name]]),
				)
			: value,
	);
}

/** Match the nth occurrence across copies, not repeated commands within a copy. */
export function mergeEventHistories<T extends { at: string }>(histories: (T[] | undefined)[]): T[] | undefined {
	const counts = new Map<string, number>();
	const merged: T[] = [];
	for (const history of histories) {
		const seen = new Map<string, number>();
		for (const entry of history ?? []) {
			const key = eventKey(entry);
			const occurrence = (seen.get(key) ?? 0) + 1;
			seen.set(key, occurrence);
			if (occurrence <= (counts.get(key) ?? 0)) continue;
			counts.set(key, occurrence);
			merged.push(entry);
		}
	}
	merged.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
	return merged.length ? merged : undefined;
}

export function mergeWorkflowHistories(histories: (WorkflowHistoryEntry[] | undefined)[]) {
	if (histories.length < 2 || !histories.some((list) => list?.some((e) => !e.at.includes(".")))) {
		return mergeEventHistories(histories);
	}
	const precise = mergeEventHistories(histories.map((list) => list?.filter((e) => e.at.includes("."))));
	if (!precise) return mergeEventHistories(histories);
	// Each copy can claim a precise occurrence once. Reserve its exact entries first.
	const bySecond = (event: WorkflowHistoryEntry) => eventKey({ ...event, at: event.at.slice(0, 19) });
	const aligned = histories.map((list) => {
		const available = new Map<string, WorkflowHistoryEntry[]>();
		for (const event of precise) {
			const key = bySecond(event);
			const group = available.get(key) ?? [];
			group.push(event);
			available.set(key, group);
		}
		for (const event of list ?? []) {
			if (!event.at.includes(".")) continue;
			const group = available.get(bySecond(event));
			const index = group?.findIndex((other) => other.at === event.at) ?? -1;
			if (index >= 0) group?.splice(index, 1);
		}
		return list?.map((event) => (event.at.includes(".") ? event : (available.get(bySecond(event))?.shift() ?? event)));
	});
	return mergeEventHistories(aligned);
}

function appendChange(previous: Task, task: Task, from: string, status: string): void {
	const ac = checklistFlips(previous.acceptanceCriteriaItems, task.acceptanceCriteriaItems);
	const dod = checklistFlips(previous.definitionOfDoneItems, task.definitionOfDoneItems);

	// Entries never carry undefined values: the YAML writer would not round-trip them.
	const last = previous.workflowHistory?.at(-1);
	const entry: WorkflowHistoryEntry = {
		at: new Date(Math.max(Date.now(), last ? Date.parse(last.at) : 0)).toISOString(),
	};
	if (from.toLowerCase() !== status.toLowerCase()) {
		entry.from = from;
		entry.status = status;
	}
	const checked = itemNumbers(ac.checked, dod.checked);
	if (checked) entry.checked = checked;
	const unchecked = itemNumbers(ac.unchecked, dod.unchecked);
	if (unchecked) entry.unchecked = unchecked;

	// The list always continues from the file before the command, whatever `task` carries, so entries
	// typed or deleted by hand in the terminal editor are discarded. Assign it even when nothing is recorded.
	const recorded = entry.status !== undefined || checked || unchecked;
	task.workflowHistory = recorded ? [...(previous.workflowHistory ?? []), entry] : previous.workflowHistory;
}

/**
 * An item counts as ticked or cleared only when its text is unchanged; added, removed or reworded
 * items are not recorded. Items are matched by text and reported by their number in the saved list.
 */
function checklistFlips(
	before: AcceptanceCriterion[] | undefined,
	after: AcceptanceCriterion[] | undefined,
): { checked: number[]; unchecked: number[] } {
	// Items with the same text pair up in list order.
	const earlier = new Map<string, AcceptanceCriterion[]>();
	for (const item of before ?? []) earlier.set(item.text, [...(earlier.get(item.text) ?? []), item]);

	const flips = { checked: [] as number[], unchecked: [] as number[] };
	// The saved list is numbered 1, 2, 3... in index order.
	const saved = [...(after ?? [])].sort((a, b) => a.index - b.index);
	saved.forEach((item, position) => {
		const match = earlier.get(item.text)?.shift();
		if (!match || match.checked === item.checked) return;
		(item.checked ? flips.checked : flips.unchecked).push(position + 1);
	});
	return flips;
}

function itemNumbers(ac: number[], dod: number[]): ChecklistItemNumbers | undefined {
	if (!ac.length && !dod.length) return undefined;
	const numbers: ChecklistItemNumbers = {};
	if (ac.length) numbers.ac = ac;
	if (dod.length) numbers.dod = dod;
	return numbers;
}
