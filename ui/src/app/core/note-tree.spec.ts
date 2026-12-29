import { describe, expect, it } from 'vitest';
import { buildNoteTreeRows, folderDescendantIds, NoteFolderNode } from './note-tree';

function mkFolder(id: string, name: string, parent_id: string | null = null, path = name, depth = 1): NoteFolderNode {
  return { id, parent_id, name, path, depth, child_count: 0, direct_count: 0, total_count: 0 };
}

describe('note-tree helpers', () => {
  const folders: NoteFolderNode[] = [
    mkFolder('f-res', 'Results', null, 'Results', 1),
    mkFolder('f-met', 'Methods', null, 'Methods', 1),
    mkFolder('f-drf', 'Drafts', 'f-met', 'Methods / Drafts', 2),
  ];

  const notes: Record<string, unknown>[] = [
    { id: 'n1', slug: 'n1', title: 'Draft 1', folder_id: 'f-drf', folder_path: 'Methods / Drafts', body_md: 'alpha' },
    { id: 'n2', slug: 'n2', title: 'Method Notes', folder_id: 'f-met', folder_path: 'Methods', body_md: 'beta' },
    { id: 'n3', slug: 'n3', title: 'Loose Note', folder_id: null, folder_path: '', body_md: 'gamma' },
  ];

  it('builds sorted nested folder tree with root notes at the bottom', () => {
    const rows = buildNoteTreeRows(folders, notes, { collapsedIds: new Set() });
    expect(rows.map((r) => `${r.kind}:${r.depth}:${r.kind === 'folder' ? r.folder.name : r.note['title']}`)).toEqual([
      'folder:0:Methods',
      'folder:1:Drafts',
      'note:2:Draft 1',
      'note:1:Method Notes',
      'folder:0:Results',
      'note:0:Loose Note',
    ]);
    const methodsRow = rows[0];
    expect(methodsRow.kind).toBe('folder');
    if (methodsRow.kind === 'folder') {
      expect(methodsRow.visibleNoteCount).toBe(2);
    }
  });

  it('respects collapsed folders and hideEmptyFolders', () => {
    const rows = buildNoteTreeRows(folders, notes, {
      collapsedIds: new Set(['f-met']),
      hideEmptyFolders: true,
    });
    expect(rows.map((r) => `${r.kind}:${r.kind === 'folder' ? r.folder.name : r.note['title']}`)).toEqual([
      'folder:Methods',
      'note:Loose Note',
    ]);
  });

  it('matches folder path when filtering', () => {
    const rows = buildNoteTreeRows(folders, notes, { collapsedIds: new Set(), filter: 'drafts' });
    expect(rows).toHaveLength(1);
    expect(rows[0].kind).toBe('note');
    if (rows[0].kind === 'note') {
      expect(rows[0].note['id']).toBe('n1');
    }
  });

  it('computes folder descendants for cycle prevention', () => {
    const desc = folderDescendantIds(folders, 'f-met');
    expect([...desc].sort()).toEqual(['f-drf', 'f-met']);
  });
});
