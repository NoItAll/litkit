import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Injector, runInInjectionContext, signal } from '@angular/core';
import { describe, expect, it, vi } from 'vitest';
import { ApiService } from './api.service';
import { ClaimSubmissionService } from './claim-submission.service';
import { parseMarkdown } from './markdown-ast';
import {
  applyTreeSelectionClick,
  buildNoteTreeRows,
  canDropTreeBatchOnTarget,
  type NoteFolderNode,
  resolveTreeDragBatch,
} from './note-tree';
import { installRelativeRequest, restoreRequest } from './test-harness';
import { ToastService } from './toast.service';
import {
  type NoteTodoItem,
  formatDeadlineBadge,
  parseTodoBlockConfig,
  replaceTodoFenceInMarkdown,
  serializeTodoBlockConfig,
  toggleNoteTodo,
} from './todo-block';

describe('TODO container helpers, tree multi-select, multi-quote findings, and UI layout contracts', () => {
  it('parses, serializes, formats deadlines, and replaces ```todo fences cleanly', () => {
    const cfg = parseTodoBlockConfig(`
deadline: upcoming
days: 6
files: alpha, beta
folders: Research / Drafts
done: true
`);
    expect(cfg).toEqual({
      deadline: 'upcoming',
      days: 6,
      from: '',
      to: '',
      files: ['alpha', 'beta'],
      folders: ['Research / Drafts'],
      done: true,
    });
    expect(parseTodoBlockConfig(serializeTodoBlockConfig(cfg))).toEqual(cfg);

    expect(formatDeadlineBadge('2026-12-26', -2, false)).toEqual({
      label: 'Overdue 2d · 2026-12-26',
      tone: 'overdue',
    });
    expect(formatDeadlineBadge('2026-12-28', 0, false)).toEqual({
      label: 'Today · 2026-12-28',
      tone: 'soon',
    });
    expect(formatDeadlineBadge('2026-12-30', 2, true)).toEqual({
      label: '2026-12-30',
      tone: 'done',
    });

    const md = '# Notes\n\n```todo\ndeadline: all\ndone: false\n```\n\n- [ ] Write @due(2026-12-30)\n';
    const blocks = parseMarkdown(md);
    expect(blocks[1]).toMatchObject({ kind: 'todo', todoIndex: 0 });
    expect(blocks[2]?.kind).toBe('task_list');
    if (blocks[2]?.kind === 'task_list') {
      expect(blocks[2].items[0].tokens.some((t) => t.kind === 'due_date' && t.date === '2026-12-30')).toBe(true);
    }

    const updated = replaceTodoFenceInMarkdown(md, 0, 'deadline: overdue\ndone: false');
    expect(updated).toContain('```todo\ndeadline: overdue\ndone: false\n```');
  });

  it('supports Shift+Click range selection, Ctrl+Click toggle, and ancestor-deduplicated multi-item drag batches', () => {
    const folders: NoteFolderNode[] = [
      { id: 'f1', parent_id: null, name: 'Alpha', path: 'Alpha', depth: 0, child_count: 1, direct_count: 1, total_count: 1 },
      { id: 'f2', parent_id: 'f1', name: 'Sub', path: 'Alpha / Sub', depth: 1, child_count: 0, direct_count: 0, total_count: 0 },
      { id: 'f3', parent_id: null, name: 'Beta', path: 'Beta', depth: 0, child_count: 0, direct_count: 0, total_count: 0 },
    ];
    const notes: Record<string, unknown>[] = [
      { id: 'n1', slug: 'one', title: 'One', folder_id: 'f1', updated_at: '2026-01-01' },
      { id: 'n2', slug: 'two', title: 'Two', folder_id: null, updated_at: '2026-01-02' },
      { id: 'n3', slug: 'three', title: 'Three', folder_id: null, updated_at: '2026-01-03' },
    ];
    const rows = buildNoteTreeRows(folders, notes, { collapsedIds: new Set() });
    // Order: f1, f2, n1, f3, n2, n3
    const keys = rows.map((r) => r.key);
    expect(keys).toEqual(['folder:f1', 'folder:f2', 'note:n1', 'folder:f3', 'note:n2', 'note:n3']);

    // Plain click on f1
    const s1 = applyTreeSelectionClick(rows, 'folder:f1', {
      shiftKey: false,
      ctrlKey: false,
      metaKey: false,
      selected: new Set(),
      anchor: null,
    });
    expect(Array.from(s1.selected)).toEqual(['folder:f1']);

    // Shift+Click on f3 selects f1..f3 inclusive
    const s2 = applyTreeSelectionClick(rows, 'folder:f3', {
      shiftKey: true,
      ctrlKey: false,
      metaKey: false,
      selected: s1.selected,
      anchor: s1.anchor,
    });
    expect(Array.from(s2.selected)).toEqual(['folder:f1', 'folder:f2', 'note:n1', 'folder:f3']);

    // Ctrl+Click on n3 adds n3 to selection
    const s3 = applyTreeSelectionClick(rows, 'note:n3', {
      shiftKey: false,
      ctrlKey: true,
      metaKey: false,
      selected: s2.selected,
      anchor: s2.anchor,
    });
    expect(s3.selected.has('note:n3')).toBe(true);
    expect(s3.selected.size).toBe(5);

    // Dragging batch prunes f2 and n1 because ancestor f1 is already in the batch
    const batch = resolveTreeDragBatch('folder:f1', s3.selected, rows, folders);
    expect(batch.folderIds).toEqual(['f1', 'f3']);
    expect(batch.noteSlugs).toEqual(['three']);
    // Cannot drop batch containing f1 into its own descendant f2 or itself
    expect(canDropTreeBatchOnTarget(batch, 'f2', folders)).toBe(false);
    expect(canDropTreeBatchOnTarget(batch, 'f1', folders)).toBe(false);
    expect(canDropTreeBatchOnTarget(batch, null, folders)).toBe(true);
  });

  it('submits multiple verbatim quotations for a finding in ClaimSubmissionService', async () => {
    const postCalls: Array<{ path: string; body: Record<string, unknown> }> = [];
    let qSeq = 0;
    const origFetch = globalThis.fetch;
    installRelativeRequest();
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const path = new URL(req.url).pathname;
      const body = (await req.json()) as Record<string, unknown>;
      postCalls.push({ path, body });
      if (path === '/api/quotes') {
        qSeq += 1;
        return new Response(JSON.stringify({ id: `q-${qSeq}`, text: body['text'] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      if (path === '/api/knowledge/items') {
        return new Response(JSON.stringify({ id: 'fn-1', ...body }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;

    try {
      const injector = Injector.create({
        providers: [
          { provide: ApiService, useClass: ApiService, deps: [] },
          { provide: ToastService, useClass: ToastService, deps: [] },
          { provide: ClaimSubmissionService, useClass: ClaimSubmissionService, deps: [] },
        ],
      });
      const svc = runInInjectionContext(injector, () => injector.get(ClaimSubmissionService));
      const res = await svc.submitGroundedEntry({
        sourceId: 'src-1',
        kind: 'finding',
        statement: 'Checklists reduce release defects across teams',
        quotes: [
          { text: 'First verbatim quote from results.', page: 3, locatorType: 'page' },
          { quoteId: 'q-existing', text: 'Existing quote.' },
          { text: 'Second verbatim quote from discussion.', page: 7, locatorType: 'page' },
        ],
      });
      expect(res.ok).toBe(true);
      expect(res.quoteIds).toEqual(['q-1', 'q-existing', 'q-2']);
      const itemCall = postCalls.find((c) => c.path === '/api/knowledge/items');
      expect(itemCall?.body['quote_ids']).toEqual(['q-1', 'q-existing', 'q-2']);
    } finally {
      globalThis.fetch = origFetch;
      restoreRequest();
    }
  });

  it('enforces note header Saved order, Note-on-left Split view, and Drag-n-Drop-only folder rename', () => {
    const noteHeaderSrc = readFileSync(
      fileURLToPath(new URL('../features/synth/note-header-bar.component.ts', import.meta.url)),
      'utf-8',
    );
    const titleIdx = noteHeaderSrc.indexOf('class="note-title-input"');
    const savedIdx = noteHeaderSrc.indexOf('class="autosave-pill"');
    const evidenceIdx = noteHeaderSrc.indexOf('class="evidence-toggle"');
    const ownerIdx = noteHeaderSrc.indexOf('<lk-owner-badge');
    expect(titleIdx).toBeGreaterThan(-1);
    expect(savedIdx).toBeGreaterThan(titleIdx);
    expect(savedIdx).toBeLessThan(ownerIdx);
    expect(savedIdx).toBeLessThan(evidenceIdx);
    expect(noteHeaderSrc).not.toContain('aria-label="Move note to folder"');

    const synthSrc = readFileSync(
      fileURLToPath(new URL('../features/synth/synth.component.ts', import.meta.url)),
      'utf-8',
    );
    const noteColIdx = synthSrc.indexOf('class="note-column"');
    const chatColIdx = synthSrc.indexOf('class="chat-column"');
    expect(noteColIdx).toBeGreaterThan(-1);
    expect(chatColIdx).toBeGreaterThan(noteColIdx);
    expect(synthSrc).toContain('.split-stage .note-column { border-right: 1px solid var(--border); }');

    const railSrc = readFileSync(
      fileURLToPath(new URL('../features/synth/synth-rail.component.ts', import.meta.url)),
      'utf-8',
    );
    expect(railSrc).not.toContain('renameFolderParentId');
  });

  it('toggleNoteTodo handles success, API error, and network rejection while reverting checkbox state', async () => {
    const item: NoteTodoItem = {
      note_id: 'n1',
      note_slug: 'alpha',
      note_title: 'Alpha',
      folder_id: null,
      folder_path: '',
      line_no: 4,
      text: 'Finish draft',
      raw_text: '- [ ] Finish draft',
      done: false,
      deadline: '2026-12-30',
      overdue: false,
      due_in_days: 1,
    };

    const toasts: Array<{ msg: string; kind?: string }> = [];
    const toast = { show: (msg: string, kind?: 'info' | 'success' | 'error') => toasts.push({ msg, kind }) };
    const togglingKey = signal('');

    // 1. API error reverts checkbox and toasts error
    const cbErr = { checked: true };
    const apiErr = {
      client: {
        POST: vi.fn(async () => ({ error: { error: 'line changed' }, data: undefined })),
      },
    } as unknown as Pick<ApiService, 'client'>;
    const okErr = await toggleNoteTodo({ api: apiErr, toast, item, done: true, checkbox: cbErr, togglingKey });
    expect(okErr).toBe(false);
    expect(cbErr.checked).toBe(false);
    expect(togglingKey()).toBe('');
    expect(toasts.at(-1)).toEqual({ msg: 'line changed', kind: 'error' });

    // 2. Network throw reverts checkbox and toasts error
    const cbThrow = { checked: true };
    const apiThrow = {
      client: {
        POST: vi.fn(async () => {
          throw new TypeError('offline');
        }),
      },
    } as unknown as Pick<ApiService, 'client'>;
    const okThrow = await toggleNoteTodo({ api: apiThrow, toast, item, done: true, checkbox: cbThrow, togglingKey });
    expect(okThrow).toBe(false);
    expect(cbThrow.checked).toBe(false);
    expect(togglingKey()).toBe('');
    expect(toasts.at(-1)).toEqual({ msg: 'offline', kind: 'error' });

    // 3. Success runs beforeToggle, POST, afterToggle, successToast, and onSuccess
    const order: string[] = [];
    const cbOk = { checked: true };
    const apiOk = {
      client: {
        POST: vi.fn(async () => {
          order.push(`post:${togglingKey()}`);
          return { data: { ok: true }, error: undefined };
        }),
      },
    } as unknown as Pick<ApiService, 'client'>;
    const okRes = await toggleNoteTodo({
      api: apiOk,
      toast,
      item,
      done: true,
      checkbox: cbOk,
      togglingKey,
      beforeToggle: async (slug) => {
        order.push(`before:${slug}`);
      },
      afterToggle: async (slug) => {
        order.push(`after:${slug}`);
      },
      successToast: 'TODO marked done',
      onSuccess: () => {
        order.push('onSuccess');
      },
    });
    expect(okRes).toBe(true);
    expect(cbOk.checked).toBe(true);
    expect(togglingKey()).toBe('');
    expect(order).toEqual(['before:alpha', 'post:alpha:4', 'after:alpha', 'onSuccess']);
    expect(toasts.at(-1)).toEqual({ msg: 'TODO marked done', kind: 'success' });
  });
});
