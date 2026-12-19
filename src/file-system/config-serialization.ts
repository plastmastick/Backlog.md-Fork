import { isDeepStrictEqual } from "node:util";
import { type Document, isCollection, isMap, isNode, isScalar, parseDocument, visit } from "yaml";
import { CRM_VISIBILITY } from "../core/config-schema.ts";
import type { BacklogConfig } from "../types/index.ts";

/** These YAML keys belong to startup, not to the editable settings snapshot. */
export function readUpgradeSettings(document: Document) {
	const settings: Pick<BacklogConfig, "dataSchemaVersion" | "manageAgentInstructions"> = {};
	if (!isMap(document.contents)) return settings;
	for (const { key, value } of document.contents.items) {
		if (!isScalar(key)) continue;
		if (key.value === "data_schema_version") {
			if (settings.dataSchemaVersion !== undefined) throw new Error("Duplicate data_schema_version.");
			// YAML floats such as 2.0 also become the JavaScript number 2.
			if (!isScalar(value) || (value.value !== 1 && value.value !== 2) || /[.eE]/.test(value.source ?? "")) {
				throw new Error("data_schema_version must be the integer 1 or 2.");
			}
			settings.dataSchemaVersion = value.value;
		} else if (key.value === "manage_agent_instructions") {
			if (settings.manageAgentInstructions !== undefined) throw new Error("Duplicate manage_agent_instructions.");
			if (!isScalar(value) || typeof value.value !== "boolean") {
				throw new Error("manage_agent_instructions must be true or false.");
			}
			settings.manageAgentInstructions = value.value;
		}
	}
	return settings;
}

function commentsIn(value: unknown): string {
	if (!isNode(value)) return "";
	const comments: string[] = [];
	visit(value, {
		Node(_key, node) {
			if (node.commentBefore) comments.push(node.commentBefore);
			if (node.comment) comments.push(node.comment);
		},
	});
	return comments.join("\n");
}

/** Update Backlog-owned values in the user's YAML document, preserving custom entries and comments. */
export function serializeConfig(config: BacklogConfig, original: string | undefined, path: string): string {
	const values: Record<string, unknown> = {
		project_name: config.projectName,
		default_assignee: config.defaultAssignee?.length ? config.defaultAssignee : undefined,
		default_reporter: config.defaultReporter || undefined,
		default_status: config.defaultStatus || undefined,
		statuses: config.statuses,
		// An unreadable manual layout remains in YAML until explicitly replaced, including with [].
		...(config.boardStatusGroups === undefined ? {} : { board_status_groups: config.boardStatusGroups }),
		board_projects: config.boardProjects,
		task_type_colors: Object.keys(config.taskTypeColors ?? {}).length ? config.taskTypeColors : undefined,
		participant_roles: Object.keys(config.participantRoles ?? {}).length ? config.participantRoles : undefined,
		decision_statuses: config.decisionStatuses,
		labels: config.labels,
		types: config.types?.length ? config.types : undefined,
		priorities: config.priorities?.length ? config.priorities : undefined,
		projects: config.projects?.length ? config.projects : undefined,
		definition_of_done: config.definitionOfDone,
		date_format: config.dateFormat,
		max_column_width: config.maxColumnWidth || undefined,
		default_editor: config.defaultEditor || undefined,
		auto_open_browser: config.autoOpenBrowser,
		hide_empty_columns: config.hideEmptyColumns,
		default_port: config.defaultPort || undefined,
		browser_hostname: config.browserHostname,
		remote_operations: config.remoteOperations,
		uuid_task_publication: config.uuidTaskPublication === true,
		auto_commit: config.autoCommit,
		filesystem_only: config.filesystemOnly,
		zero_padded_ids: config.zeroPaddedIds,
		bypass_git_hooks: config.bypassGitHooks,
		auto_assign_document_ids: config.autoAssignDocumentIds,
		check_active_branches: config.checkActiveBranches,
		active_branch_days: config.activeBranchDays,
		onStatusChange: config.onStatusChange || undefined,
		task_prefix: config.prefixes?.task || undefined,
		backlog_directory: config.backlogDirectory || undefined,
	};
	for (const [key, field] of Object.entries(CRM_VISIBILITY)) {
		if (typeof config[field] === "boolean") values[key] = config[field];
	}
	return patchConfigValues(original, path, values);
}

/** A project upgrade changes only its own keys and must not fill in unrelated defaults. */
export function patchConfigValues(original: string | undefined, path: string, values: Record<string, unknown>): string {
	try {
		// Re-init and ordinary saves must preserve opaque integers just like the first upgrade write.
		const document: Document = parseDocument(original ?? "", { uniqueKeys: false, intAsBigInt: true });
		if (document.errors.length) throw document.errors[0];
		visit(document, {
			Scalar(_, node) {
				if (typeof node.value === "bigint" && Number.isSafeInteger(Number(node.value))) node.value = Number(node.value);
			},
		});
		if (!document.contents) document.contents = document.createNode({});
		if (!isMap(document.contents)) throw new Error("Expected a YAML mapping of settings.");
		readUpgradeSettings(document);
		const mapping = document.contents;
		const previous = document.toJS() as Record<string, unknown>;
		for (const [key, value] of Object.entries(values)) {
			const flow = key !== "board_status_groups" && key !== "board_projects" && Array.isArray(value);
			const pairs = mapping.items.filter((pair) => isScalar(pair.key) && pair.key.value === key);
			const pair = pairs.at(-1);
			let hasAlias = false;
			if (isNode(pair?.value))
				visit(pair.value, {
					Alias() {
						hasAlias = true;
					},
				});
			if (value === undefined) {
				for (const removed of pairs) {
					const comments = [commentsIn(removed.key), commentsIn(removed.value)].filter(Boolean).join("\n");
					if (comments) document.comment = [document.comment, comments].filter(Boolean).join("\n");
				}
				mapping.items = mapping.items.filter((item) => !pairs.includes(item));
			} else if (!pair) {
				document.set(key, document.createNode(value, { flow }));
			} else if (hasAlias || !isDeepStrictEqual(previous[key], value)) {
				if (isScalar(pair.value) && (value === null || typeof value !== "object")) {
					pair.value.value = value;
				} else {
					const replacement = document.createNode(value, { flow });
					const comments = commentsIn(pair.value);
					if (comments) replacement.commentBefore = comments;
					if (
						(isScalar(pair.value) || isCollection(pair.value)) &&
						(isScalar(replacement) || isCollection(replacement))
					) {
						replacement.anchor = pair.value.anchor;
					}
					pair.value = replacement;
				}
			}
			const editor = key === "default_editor" ? mapping.get(key, true) : undefined;
			if (isScalar(editor)) editor.type = "QUOTE_SINGLE";
		}
		// An owned anchor must neither disappear nor change a custom value through an alias.
		const next = document.toJS() as Record<string, unknown>;
		for (const [key, value] of Object.entries(previous)) {
			if (!Object.hasOwn(values, key) && !isDeepStrictEqual(value, next[key])) {
				throw new Error(`The change would alter preserved setting "${key}" through a YAML reference.`);
			}
		}
		return document.toString({
			defaultStringType: "QUOTE_DOUBLE",
			defaultKeyType: "PLAIN",
			doubleQuotedAsJSON: true,
			flowCollectionPadding: false,
			lineWidth: 0,
		});
	} catch (error) {
		throw new Error(`Cannot save config ${path}: ${(error as Error).message}`, { cause: error });
	}
}
