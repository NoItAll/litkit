import '@angular/compiler';
import { describe, expect, it, vi } from 'vitest';
import { ElementRef, Injector, runInInjectionContext, signal } from '@angular/core';
import { DocChatController } from './doc-chat';
import { WorkspaceChatController } from './workspace-chat-controller';
import { ScopedNotesController } from './scoped-notes-controller';
import { ToastService } from './toast.service';
import { UnsavedNotesService } from './unsaved-notes.service';
import { NotePaneComponent } from '../features/synth/note-pane.component';
import { ApiService } from './api.service';
import { CiteModalService } from './cite-modal.service';
import { EventsService } from './events.service';
import { WorkspaceStateService } from './workspace-state.service';
import { FakeDestroyRef, baseAngularProviders } from './test-harness';
import { Router } from '@angular/router';

describe('Angular refactor regressions', () => {
  it('WorkspaceChatController.submitRenameChat does not show success toast or exit rename when PATCH fails', async () => {
    const toast = new ToastService();
    const patchMock = vi.fn(async () => ({ error: { error: 'boom' } }));
    const deleteMock = vi.fn(async () => { throw new Error('offline'); });
    const stopMock = vi.fn(async () => { throw new Error('offline'); });
    const reloadChats = vi.fn(async () => {});

    const ctrl = new WorkspaceChatController({
      kind: 'synth',
      api: { client: { PATCH: patchMock, DELETE: deleteMock, POST: stopMock } } as never,
      toast,
      reloadChats,
      buildNewChatPayload: () => ({ kind: 'synth', title: 'New' }),
      buildTurnBody: () => ({}),
      turnErrorFallback: 'Turn failed',
    });
    ctrl.chats.set([{ id: 'chat-1', title: 'Old Title', running: true }]);
    ctrl.activeChatId.set('chat-1');
    ctrl.renamingChatId.set('chat-1');
    ctrl.renameChatTitle = 'New Title';

    await ctrl.submitRenameChat('chat-1');
    expect(ctrl.renamingChatId()).toBe('chat-1');
    expect(toast.toasts().some((t) => t.kind === 'success' && t.message === 'Chat renamed')).toBe(false);
    expect(toast.toasts().some((t) => t.kind === 'error')).toBe(true);

    // Network rejections in deleteChat and onStopTurn are caught and surfaced as error toasts
    await expect(ctrl.deleteChat('chat-1')).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.message.includes('Delete failed'))).toBe(true);

    await expect(ctrl.onStopTurn()).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.message.includes('Could not stop turn'))).toBe(true);
  });

  it('DocChatController migrates queued draft state forward on promotion and reports HTTP error on stopChat', async () => {
    const toast = new ToastService();
    const migrated: Array<[string, string]> = [];
    const postMock = vi.fn(async (url: string) => {
      if (url === '/api/chats') {
        return { data: { id: 'chat-real-1', kind: 'reader', source_id: 'src-1', messages: [], scope: {} } };
      }
      if (url === '/api/chats/{chat_id}/turn') {
        return { data: { id: 'chat-real-1', kind: 'reader', source_id: 'src-1', messages: [{ role: 'user', content: 'Hi' }, { role: 'assistant', content: 'Hello' }], scope: {} } };
      }
      if (url === '/api/chats/{chat_id}/stop') {
        return { error: { error: 'cannot stop' } };
      }
      return { data: {} };
    });

    const ctrl = new DocChatController({
      mode: 'reader',
      titlePrefix: 'Reader:',
      api: { client: { POST: postMock, GET: vi.fn(), PATCH: vi.fn(), DELETE: vi.fn() } } as never,
      ws: {
        queuedChatMessages: () => [],
        setChatQueuePaused: () => {},
        setChatError: () => {},
        markChatInactive: () => {},
        migrateChatState: (from: string, to: string) => migrated.push([from, to]),
      } as never,
      toast,
      getContextKey: () => 'src-1',
      getTargetSource: () => ({ id: 'src-1', title: 'Paper 1' }),
      getReaderContext: () => ({ page: 1, section: '' }),
      turnErrorFallback: 'Chat failed',
    });

    ctrl.chat.set({ id: '__draft__:reader:src-1', _draft: true, kind: 'reader', source_id: 'src-1', messages: [], scope: {} });
    await ctrl.sendTurn({
      content: 'Hi',
      propose: false,
      model: '',
      thinking: '',
      linkedRefs: [],
      stance: 'discuss',
      fullSource: false,
      searchLibrary: false,
      libraryCollections: [],
      librarySources: [],
      includeCurrentPage: false,
      contextPages: [],
      includeAnnotations: false,
      selectedAnnotationIds: null,
    });
    expect(migrated).toEqual([['__draft__:reader:src-1', 'chat-real-1']]);

    await ctrl.stopChat();
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('cannot stop'))).toBe(true);
  });

  it('ScopedNotesController.onSendToNote catches network rejections cleanly', async () => {
    const toast = new ToastService();
    const ctrl = new ScopedNotesController({
      scope: 'research',
      api: { client: { POST: vi.fn(async () => { throw new Error('offline'); }) } } as never,
      toast,
      unsaved: { isSaving: () => false, has: () => false } as never,
      getNotePane: () => undefined,
      getPrimaryNoteSlug: () => 'note-1',
      getActiveChat: () => null,
      getActiveChatId: () => '',
      patchActiveChatNoteId: async () => {},
      onNoteOpenedInSplit: async () => {},
      reloadNotes: async () => {},
      defaultAppendSlug: 'scratch',
      defaultAppendTitle: 'Scratch',
      defaultReplyTitle: 'Note',
      defaultChatTitle: 'Chat',
      appendErrorLabel: 'Could not append to note',
    });

    await expect(ctrl.onSendToNote('Important quote')).resolves.toBeUndefined();
    expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('Could not append to note'))).toBe(true);
  });

  it('NotePaneComponent.resolveConflictUseTheirs keeps local draft if server reload fails', async () => {
    const toast = new ToastService();
    const drafts = new Map<string, unknown>([['my-note', { title: 'My Local Title', body: 'My precious local draft' }]]);
    const unsavedStub = {
      lastSavedNote: signal<Record<string, unknown> | null>(null),
      has: (s: string) => drafts.has(s),
      get: (s: string) => drafts.get(s),
      isSaving: () => false,
      clearDraft: (s: string) => drafts.delete(s),
      recordKnownHash: () => {},
    };
    const destroyRef = new FakeDestroyRef();
    const env = Injector.create({
      providers: [
        ...baseAngularProviders(destroyRef),
        { provide: ApiService, useValue: { client: { GET: vi.fn(async () => ({ error: { error: 'server down' } })), PUT: vi.fn(), POST: vi.fn() } } },
        { provide: ToastService, useValue: toast },
        { provide: UnsavedNotesService, useValue: unsavedStub },
        { provide: EventsService, useValue: { revision: signal(0), lastTables: signal<string[]>([]), lastEvent: signal(null) } },
        { provide: WorkspaceStateService, useValue: { refresh: vi.fn() } },
        { provide: CiteModalService, useValue: { open: vi.fn() } },
        { provide: ElementRef, useValue: { nativeElement: { querySelector: () => null } } },
        { provide: Router, useValue: { navigate: vi.fn() } },
      ],
    });

    try {
      const comp = runInInjectionContext(env, () => new NotePaneComponent());
      (comp as unknown as { loadedSlug: string }).loadedSlug = 'my-note';
      comp.editTitle.set('My Local Title');
      comp.editBody.set('My precious local draft');
      comp.dirty.set(true);
      comp.saveConflict.set(true);

      await comp.resolveConflictUseTheirs();

      expect(drafts.has('my-note')).toBe(true);
      expect(comp.saveConflict()).toBe(true);
      expect(comp.dirty()).toBe(true);
      expect(toast.toasts().some((t) => t.kind === 'error' && t.message.includes('local draft was kept'))).toBe(true);
    } finally {
      destroyRef.destroy();
    }
  });
});
