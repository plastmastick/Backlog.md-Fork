import type { BigIntStats } from "node:fs";
import { copyFile, lstat, open, readlink, realpath, symlink, unlink } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { legacyTaskGeneration, preserveTaskGeneration } from "../utils/task-generation.ts";
import { installFileNoReplace } from "./duplicate-task-repair.ts";

/**
 * `link` answers with one of these when the filesystem has no hard links or the folders are on two
 * filesystems. EPERM is in the list because that is how FAT and some network filesystems say "no
 * hard links"; when it is a real permission problem, the copy fails for the same reason.
 */
const HARD_LINK_UNAVAILABLE = new Set(["EXDEV", "EPERM", "ENOTSUP", "EOPNOTSUPP"]);

/** The file operations a move is made of. A test passes its own to stand in for one that fails. */
export interface MoveFileOperations {
	link: (sourcePath: string, targetPath: string) => Promise<void>;
	copyFile: (sourcePath: string, targetPath: string) => Promise<void>;
	unlink: (path: string) => Promise<void>;
}

const sameFile = (a: BigIntStats, b: BigIntStats) => a.dev === b.dev && a.ino === b.ino;

/**
 * Move one record file to another folder without ever replacing a file that is already there. It
 * fails with EEXIST when the target name is taken. Tasks and documents move between their own
 * folder and the archive through this function.
 *
 * Demotion is not a move: it rewrites the task into a new draft file.
 *
 * Title changes use `writeRecordFile` in `src/file-system/operations.ts`. It handles names that
 * differ only in letter case on a case-insensitive file system. This function would refuse the
 * new spelling as already taken.
 *
 * The record is one file before the move and one file after it, also when the move fails: the
 * target is created first, under a name that was free, and the source is removed last. If anything
 * fails in between, the target is removed again and the source is still the record. Two files for
 * one record would make every read of its ID ambiguous, so if the target cannot be removed either,
 * the error names it as the file to delete by hand.
 *
 * A regular file is hard-linked under its new name. Where a hard link is not possible, the name is
 * claimed with an empty file first and the content is copied into it. For tasks, the copy can
 * carry forward the legacy file identity in the header without rewriting the source. A symbolic link
 * is recreated rather than followed, so the record stays a link to the same file; a relative link is rewritten,
 * because the path it stores is resolved from the directory the link itself lives in.
 */
export async function moveWithoutReplacing(
	sourcePath: string,
	targetPath: string,
	operations: Partial<MoveFileOperations> & { preserveGeneration?: boolean; forbidCopy?: boolean } = {},
): Promise<void> {
	const files: MoveFileOperations = { link: installFileNoReplace, copyFile, unlink, ...operations };
	const source = await lstat(sourcePath, { bigint: true });
	let copyTarget: Awaited<ReturnType<typeof open>> | undefined;
	let targetIdentity: BigIntStats | undefined;

	// Each of these creates the target or fails with EEXIST because the name is taken.
	if (source.isSymbolicLink()) {
		const linkTarget = await readlink(sourcePath);
		const sourceDirectory = await realpath(dirname(sourcePath));
		const targetDirectory = await realpath(dirname(targetPath));
		await symlink(
			isAbsolute(linkTarget) ? linkTarget : relative(targetDirectory, resolve(sourceDirectory, linkTarget)),
			targetPath,
		);
	} else {
		try {
			await files.link(sourcePath, targetPath);
		} catch (error) {
			if (!HARD_LINK_UNAVAILABLE.has((error as NodeJS.ErrnoException).code ?? "")) throw error;
			if (operations.forbidCopy) {
				throw new Error(`Cannot preserve legacy task identity without a hard link: ${sourcePath}`, { cause: error });
			}
			// Keep the handle to the name we claimed so the marked copy never reopens a substituted path.
			copyTarget = await open(targetPath, "wx", Number(source.mode & 0o777n) | 0o200);
		}
	}

	// The target exists and this call created it, so the name is this call's own to remove.
	try {
		if (copyTarget) {
			targetIdentity = await copyTarget.stat({ bigint: true });
			const generation = operations.preserveGeneration && source.isFile() ? legacyTaskGeneration(source) : undefined;
			let replacement: string | undefined;
			if (generation) {
				const input = await open(sourcePath, "r");
				try {
					if (legacyTaskGeneration(await input.stat({ bigint: true })) !== generation) {
						throw new Error("Task changed before it could be copied.");
					}
					const bytes = await input.readFile();
					const text = bytes.toString("utf8");
					if (!bytes.equals(Buffer.from(text))) throw new Error("Cannot preserve task identity in a non-UTF-8 file.");
					replacement = preserveTaskGeneration(text, generation);
				} finally {
					await input.close();
				}
			}
			if (replacement === undefined) {
				await copyTarget.close();
				copyTarget = undefined;
				await files.copyFile(sourcePath, targetPath);
			} else {
				await copyTarget.writeFile(replacement);
				await copyTarget.chmod(Number(source.mode & 0o777n));
				await copyTarget.sync();
				await copyTarget.close();
				copyTarget = undefined;
			}
			if (!sameFile(targetIdentity, await lstat(targetPath, { bigint: true }))) {
				throw new Error("Move target changed while the task was being copied.");
			}
			if (generation) {
				const current = await lstat(sourcePath, { bigint: true });
				if (
					legacyTaskGeneration(current) !== generation ||
					current.mtimeNs !== source.mtimeNs ||
					current.ctimeNs !== source.ctimeNs
				) {
					throw new Error("Task changed while it was being copied.");
				}
			}
		}
		await files.unlink(sourcePath);
	} catch (error) {
		await copyTarget?.close().catch(() => undefined);
		// The failure above is the one to report. If the target cannot be removed either, two files
		// are left for one record, so the report also names the target as the file to delete.
		if (targetIdentity) {
			const current = await lstat(targetPath, { bigint: true }).catch(() => undefined);
			if (!current || !sameFile(targetIdentity, current)) throw error;
		}
		try {
			await files.unlink(targetPath);
		} catch {
			const reason = error instanceof Error ? error.message : String(error);
			throw new Error(
				`${reason}\nThe second file this move created at ${targetPath} could not be removed. Delete that file by hand.`,
				{ cause: error },
			);
		}
		throw error;
	}
}
