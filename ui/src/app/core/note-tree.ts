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

  const folderIds = new Set(folders.map((f) => f.id));
  const childrenByParent = new Map<string | null, NoteFolderNode[]>();
  for (const f of folders) {
    const pid = f.parent_id && folderIds.has(f.parent_id) && f.parent_id !== f.id ? f.parent_id : null;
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
  const countSubtree = (fid: string, visiting = new Set<string>()): number => {
    if (subtreeNoteCount.has(fid)) return subtreeNoteCount.get(fid)!;
    if (visiting.has(fid)) return 0;
    visiting.add(fid);
    let total = (notesByFolder.get(fid) ?? []).length;
    for (const ch of childrenByParent.get(fid) ?? []) {
      total += countSubtree(ch.id, visiting);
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
