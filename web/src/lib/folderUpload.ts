import { api } from './api';
import { startUpload } from './upload';

// Uploading whole folders, from a drop or from a directory picker. The tus
// endpoint only knows about single files, so the tree is recreated here: each
// folder through the regular API (its parent first), then its files into it.
// A name collision needs nothing special: the backend suffixes the top folder
// ("Docs (1)", see ItemService.uniqueName), so an upload is always a separate
// copy and never touches what is already there.

export interface FolderTree {
	name: string;
	files: File[];
	folders: FolderTree[];
	unreadable: string[]; // names the browser listed but could not read
}

const emptyTree = (name: string): FolderTree => ({ name, files: [], folders: [], unreadable: [] });

/** Splits a drop into loose files and folders. Must be called synchronously
 * from the drop handler: the browser empties dataTransfer right after it. */
export function readDrop(data: DataTransfer): { files: File[]; folders: FileSystemDirectoryEntry[] } {
	const files: File[] = [];
	const folders: FileSystemDirectoryEntry[] = [];
	for (const item of data.items) {
		if (item.kind !== 'file') continue;
		const entry = item.webkitGetAsEntry();
		if (entry?.isDirectory) {
			folders.push(entry as FileSystemDirectoryEntry);
			continue;
		}
		const file = item.getAsFile();
		if (file) files.push(file);
	}
	return { files, folders };
}

export async function readFolder(dir: FileSystemDirectoryEntry): Promise<FolderTree> {
	const tree = emptyTree(dir.name);
	const reader = dir.createReader();
	for (;;) {
		// Returns a batch at a time (100 in Chromium), empty once done.
		const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
		if (batch.length === 0) return tree;
		for (const entry of batch) {
			try {
				if (entry.isDirectory) {
					tree.folders.push(await readFolder(entry as FileSystemDirectoryEntry));
				} else {
					tree.files.push(await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject)));
				}
			} catch {
				tree.unreadable.push(entry.name);
			}
		}
	}
}

/** Rebuilds the tree from an <input webkitdirectory> selection. Files without
 * a relative path (a browser that ignored the attribute) come back as loose. */
export function readPicked(fileList: Iterable<File>): { files: File[]; folders: FolderTree[] } {
	const root = emptyTree('');
	for (const file of fileList) {
		let node = root;
		for (const name of file.webkitRelativePath.split('/').slice(0, -1)) {
			let next = node.folders.find((f) => f.name === name);
			if (!next) node.folders.push((next = emptyTree(name)));
			node = next;
		}
		node.files.push(file);
	}
	return { files: root.files, folders: root.folders };
}

export interface FolderProgress {
	percent: number;
	done: number;
	total: number;
}

const PARALLEL_UPLOADS = 4;

/** Uploads tree into parentId and returns the paths that did not make it.
 * One failure never stops the rest; throws only if the top folder itself
 * can't be created, i.e. nothing was uploaded at all. */
export async function uploadFolder(
	tree: FolderTree,
	parentId: string | null,
	onCreated: () => void,
	onProgress: (progress: FolderProgress) => void
): Promise<{ failed: string[]; total: number }> {
	const failed: string[] = [];
	const queue: { file: File; folderId: string; path: string }[] = [];

	const skip = (node: FolderTree, path: string) => {
		failed.push(`${path}/`, ...[...node.files.map((f) => f.name), ...node.unreadable].map((n) => `${path}/${n}`));
		for (const child of node.folders) skip(child, `${path}/${child.name}`);
	};
	const createChildren = async (node: FolderTree, folderId: string, path: string) => {
		failed.push(...node.unreadable.map((n) => `${path}/${n}`));
		for (const file of node.files) queue.push({ file, folderId, path: `${path}/${file.name}` });
		for (const child of node.folders) {
			const childPath = `${path}/${child.name}`;
			let id: string;
			try {
				id = (await api.createFolder(child.name, folderId)).id;
			} catch {
				skip(child, childPath);
				continue;
			}
			await createChildren(child, id, childPath);
		}
	};

	const top = await api.createFolder(tree.name, parentId);
	onCreated();
	await createChildren(tree, top.id, top.name);

	// Progress by bytes, plus one per file so that empty files count too.
	const total = queue.length;
	const weight = (file: File) => file.size + 1;
	const totalWeight = queue.reduce((sum, { file }) => sum + weight(file), 0);
	let settledWeight = 0;
	let done = 0;
	const inFlight = new Map<File, number>();
	const report = () => {
		const current = [...inFlight.values()].reduce((a, b) => a + b, settledWeight);
		onProgress({ percent: totalWeight ? Math.floor((current / totalWeight) * 100) : 100, done, total });
	};
	report();

	let next = 0;
	const worker = async () => {
		while (next < queue.length) {
			const { file, folderId, path } = queue[next++];
			const ok = await new Promise<boolean>((resolve) => {
				startUpload(file, folderId, {
					onProgress: (percent) => {
						inFlight.set(file, (weight(file) * percent) / 100);
						report();
					},
					onSuccess: () => resolve(true),
					onError: () => resolve(false)
				});
			});
			inFlight.delete(file);
			settledWeight += weight(file);
			if (ok) done++;
			else failed.push(path);
			report();
		}
	};
	await Promise.all(Array.from({ length: PARALLEL_UPLOADS }, worker));
	return { failed, total };
}
