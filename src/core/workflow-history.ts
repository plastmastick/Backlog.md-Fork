import type {
	AcceptanceCriterion,
	ChecklistItemNumbers,
	Task,
	TaskStageEntry,
	TaskUpdateInput,
	WorkflowHistoryEntry,
} from "../types/index.ts";
import { formatUtcTimestamp } from "../utils/utc-timestamp.ts";

/** A position, not a timestamp, distinguishes a combined edit from two commands in the same second. */
export function storedHistory(stages: TaskStageEntry[] | undefined, history: WorkflowHistoryEntry[] = []) {
	const remaining: (WorkflowHistoryEntry | undefined)[] = [...history];
	let cursor = history.length;
	const status_history = stages?.map(({ status, enteredAt, initial }) => ({
		status,
		entered_at: enteredAt,
		...(initial && { initial }),
	}));
	for (let i = (stages?.length ?? 0) - 1; i >= 0; i--) {
		const stage = status_history?.[i];
		if (!stage) continue;
		while (cursor > 0 && !history[cursor - 1]?.status) cursor--;
		const event = history[cursor - 1];
		if (!event || event.status !== stage.status) continue;
		cursor--;
		const { at, checked, unchecked, from } = event;
		const combined = !!(checked || unchecked);
		Object.assign(stage, {
			...(cursor !== i && { workflow_index: cursor }),
			...(combined && { with_checklist: true }),
			...(from && from !== stages?.[i - 1]?.status && { from }),
		});
		remaining[cursor] = combined ? { at, ...(checked && { checked }), ...(unchecked && { unchecked }) } : undefined;
	}
	const workflow = remaining.filter((event) => event !== undefined);
	return { status_history, workflow_history: workflow.length ? workflow : undefined };
}

export function projectHistory(
	stages: TaskStageEntry[] | undefined,
	raw: unknown,
	history: WorkflowHistoryEntry[] = [],
) {
	const events = [...history];
	if (Array.isArray(raw))
		stages?.forEach(({ status, enteredAt }, i) => {
			const stage = raw[i];
			const at = formatUtcTimestamp(new Date(enteredAt));
			const from = typeof stage.from === "string" ? stage.from : stages[i - 1]?.status;
			const index =
				Number.isSafeInteger(stage.workflow_index) && stage.workflow_index >= 0
					? Math.min(stage.workflow_index, events.length)
					: i;
			const current = events[index];
			if (current?.status === status && current.at === at) return;
			const combined = stage.with_checklist === true && current && !current.status;
			events.splice(index, combined ? 1 : 0, { ...(combined && current), at, ...(from && { from }), status });
		});
	return events.length ? events : undefined;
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
	task.workflowHistory = [...(task.workflowHistory ?? []), { at: formatUtcTimestamp(), status: task.status }];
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

/** Match the nth occurrence across copies, not repeated commands within a copy. */
export function mergeEventHistories<T extends { at: string }>(histories: (T[] | undefined)[]): T[] | undefined {
	const counts = new Map<string, number>();
	const merged: T[] = [];
	for (const history of histories) {
		const seen = new Map<string, number>();
		for (const entry of history ?? []) {
			// Projected and fully stored events can have different property order. Keep array order intact.
			const key = JSON.stringify(entry, (_, value) =>
				value && typeof value === "object" && !Array.isArray(value)
					? Object.fromEntries(
							Object.keys(value)
								.sort()
								.map((name) => [name, value[name]]),
						)
					: value,
			);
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

export const mergeWorkflowHistories = mergeEventHistories<WorkflowHistoryEntry>;

function appendChange(previous: Task, task: Task, from: string, status: string): void {
	const ac = checklistFlips(previous.acceptanceCriteriaItems, task.acceptanceCriteriaItems);
	const dod = checklistFlips(previous.definitionOfDoneItems, task.definitionOfDoneItems);

	// Entries never carry undefined values: the YAML writer would not round-trip them.
	const entry: WorkflowHistoryEntry = { at: formatUtcTimestamp() };
	if (from !== status) {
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
