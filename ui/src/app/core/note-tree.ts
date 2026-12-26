export interface NoteFolderNode {
  id: string;
  parent_id: string | null;
  name: string;
  path: string;
  depth: number;
  child_count: number;
  direct_count: number;
  total_count: number;
}

export type NoteTreeRow =
  | {
      kind: 'folder';
      key: string;
      folder: NoteFolderNode;
      depth: number;
      visibleNoteCount: number;
      hasChildren: boolean;
    }
  | {
      kind: 'note';
      key: string;
      note: Record<string, unknown>;
      depth: number;
    };

export function folderDescendantIds(folders: ReadonlyArray<NoteFolderNode>, rootId: string): Set<string> {
  const byParent = new Map<string, string[]>();
  for (const f of folders) {
    if (f.parent_id) {
      const list = byParent.get(f.parent_id) ?? [];
      list.push(f.id);
      byParent.set(f.parent_id, list);
    }
  }
  const out = new Set<string>();
  const stack = [rootId];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (out.has(cur)) continue;
    out.add(cur);
    for (const ch of byParent.get(cur) ?? []) {
      stack.push(ch);
    }
  }
  return out;
}

export function buildNoteTreeRows(
  folders: ReadonlyArray<NoteFolderNode>,
  notes: ReadonlyArray<Record<string, unknown>>,
  opts: {
    collapsedIds: ReadonlySet<string>;
    filter?: string;
    hideEmptyFolders?: boolean;
  },
): NoteTreeRow[] {
  const q = (opts.filter ?? '').trim().toLowerCase();
  if (q) {
    return notes
      .filter((n) => {
        const hay = `${n['title'] ?? ''} ${n['slug'] ?? ''} ${n['folder_path'] ?? ''} ${n['body_md'] ?? ''}`.toLowerCase();
        return hay.includes(q);
      })
      .map((note) => ({
        kind: 'note' as const,
        key: `note:${String(note['id'] ?? note['slug'])}`,
        note,
        depth: 0,
      }));
  }

  const folderById = new Map(folders.map((f) => [f.id, f]));
  const folderIds = new Set(folderById.keys());
  // Break any multi-node parent_id cycles up front so childrenByParent is a true acyclic forest.
  const brokenCycleRoots = new Set<string>();
  const walkState = new Map<string, number>();
  for (const f of folders) {
    if (walkState.get(f.id) === 2) continue;
    const path: NoteFolderNode[] = [];
    const pathIndex = new Map<string, number>();
    let cur: NoteFolderNode | undefined = f;
    while (cur && walkState.get(cur.id) !== 2) {
      const idx = pathIndex.get(cur.id);
      if (idx !== undefined) {
        const cycle = path.slice(idx);
        cycle.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        brokenCycleRoots.add(cycle[0].id);
        break;
      }
      pathIndex.set(cur.id, path.length);
      path.push(cur);
      walkState.set(cur.id, 1);
      const pid: string | null =
        cur.parent_id && folderIds.has(cur.parent_id) && cur.parent_id !== cur.id ? cur.parent_id : null;
      cur = pid ? folderById.get(pid) : undefined;
    }
    for (const node of path) walkState.set(node.id, 2);
  }

  const childrenByParent = new Map<string | null, NoteFolderNode[]>();
  for (const f of folders) {
    const pid =
      !brokenCycleRoots.has(f.id) && f.parent_id && folderIds.has(f.parent_id) && f.parent_id !== f.id
        ? f.parent_id
        : null;
    const list = childrenByParent.get(pid) ?? [];
    list.push(f);
    childrenByParent.set(pid, list);
  }
  for (const list of childrenByParent.values()) {
    list.sort((a, b) => a.name.localeCompare(b.name));
  }

  const notesByFolder = new Map<string | null, Record<string, unknown>[]>();
  for (const n of notes) {
    const rawFid = String(n['folder_id'] ?? '').trim();
    const fid = rawFid && folderIds.has(rawFid) ? rawFid : null;
    const list = notesByFolder.get(fid) ?? [];
    list.push(n);
    notesByFolder.set(fid, list);
  }

  const subtreeNoteCount = new Map<string, number>();
  const countSubtree = (fid: string): number => {
    const cached = subtreeNoteCount.get(fid);
    if (cached !== undefined) return cached;
    let total = (notesByFolder.get(fid) ?? []).length;
    for (const ch of childrenByParent.get(fid) ?? []) {
      total += countSubtree(ch.id);
    }
    subtreeNoteCount.set(fid, total);
    return total;
  };
  for (const f of folders) countSubtree(f.id);

  const out: NoteTreeRow[] = [];
  const visitFolder = (folder: NoteFolderNode, depth: number) => {
    const visibleCount = subtreeNoteCount.get(folder.id) ?? 0;
    if (opts.hideEmptyFolders && visibleCount === 0) return;
    const subFolders = (childrenByParent.get(folder.id) ?? []).filter(
      (ch) => !opts.hideEmptyFolders || (subtreeNoteCount.get(ch.id) ?? 0) > 0,
    );
    const directNotes = notesByFolder.get(folder.id) ?? [];
    const hasChildren = subFolders.length > 0 || directNotes.length > 0;
    out.push({
      kind: 'folder',
      key: `folder:${folder.id}`,
      folder,
      depth,
      visibleNoteCount: visibleCount,
      hasChildren,
    });
    if (opts.collapsedIds.has(folder.id)) return;
    for (const ch of subFolders) {
      visitFolder(ch, depth + 1);
    }
    for (const note of directNotes) {
      out.push({
        kind: 'note',
        key: `note:${String(note['id'] ?? note['slug'])}`,
        note,
        depth: depth + 1,
      });
    }
  };

  for (const rootFolder of childrenByParent.get(null) ?? []) {
    visitFolder(rootFolder, 0);
  }
  for (const rootNote of notesByFolder.get(null) ?? []) {
    out.push({
      kind: 'note',
      key: `note:${String(rootNote['id'] ?? rootNote['slug'])}`,
      note: rootNote,
      depth: 0,
    });
  }
  return out;
}
