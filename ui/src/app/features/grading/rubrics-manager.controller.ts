import { WritableSignal, computed, signal } from '@angular/core';
import { ApiService } from '../../core/api.service';
import { ToastService } from '../../core/toast.service';
import { extractError, runMutation, slugify } from '../../core/ui-utils';
import {
  PRESET_RUBRIC_DEFS,
  RubricCriterionRow,
  buildRubricCriteriaFromRows,
  countRubricUsage,
  findRubricCollision,
  nextUniqueRubricSlug,
  parseBulkCriteriaText,
  rubricCriteria,
  rubricScale,
} from './grading-helpers';

const DEFAULT_SCALE_TEXT = '1.0, 1.3, 1.7, 2.0, 2.3, 2.7, 3.0, 3.3, 3.7, 4.0, 5.0';

export interface RubricsManagerConfig {
  api: ApiService;
  toast: ToastService;
  saving: WritableSignal<boolean>;
  getRubrics: () => Record<string, unknown>[];
  getDossiers: () => Record<string, unknown>[];
  loadLists: () => Promise<void>;
  scrollRubricForm: () => void;
}

/**
 * Plain-TS Signal controller for the `/grading/rubrics` manager
 * (preset seeding, collision handling, create/edit/delete rubric forms).
 */
export class RubricsManagerController {
  readonly rubricFormOpen = signal(false);
  readonly confirmDeleteRubricId = signal('');
  readonly pendingPresetCollision = signal('');
  readonly rubricFormCollision = signal<Record<string, unknown> | null>(null);
  readonly confirmSaveInUseRubric = signal(false);
  readonly rubricFormError = signal('');
  readonly editingRubricId = signal('');

  editingRubricSlug = '';
  private editingRubricOrigScale = '';
  private editingRubricOrigKeys = '';
  rbTitle = '';
  rbScaleText = DEFAULT_SCALE_TEXT;
  rbCriteriaText = '';
  rbCriteriaRows: RubricCriterionRow[] = [{ key: '', label: '', description: '' }];

  readonly editingRubricUsageCount = computed(() =>
    this.editingRubricId() ? countRubricUsage(this.editingRubricId(), this.cfg.getDossiers()) : 0,
  );

  constructor(private readonly cfg: RubricsManagerConfig) {}

  rubricUsageCount(rubricId: string): number {
    return countRubricUsage(rubricId, this.cfg.getDossiers());
  }

  presetTitle(templateKey: string): string {
    return PRESET_RUBRIC_DEFS[templateKey]?.title ?? templateKey;
  }

  nextCopySlugForTitle(title: string): string {
    return nextUniqueRubricSlug(
      slugify(title, 48) || 'rubric',
      this.cfg.getRubrics().map((r) => String(r['slug'] ?? '')),
    );
  }

  async seedRubric(templateKey: string): Promise<void> {
    if (this.cfg.saving()) return;
    const exists = this.cfg.getRubrics().some((r) => String(r['slug'] ?? '') === templateKey);
    if (exists) {
      this.pendingPresetCollision.set(templateKey);
      return;
    }
    await this.confirmOverwritePreset(templateKey);
  }

  async confirmOverwritePreset(templateKey: string): Promise<void> {
    if (this.cfg.saving()) return;
    await runMutation({
      busy: this.cfg.saving,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/rubrics/seed/{template_key}', {
          params: { path: { template_key: templateKey } },
        }),
      okMsg: 'Rubric preset added',
      errMsg: 'Could not load preset',
      onSuccess: async () => {
        this.pendingPresetCollision.set('');
        await this.cfg.loadLists();
      },
    });
    this.pendingPresetCollision.set('');
  }

  async addPresetCopy(templateKey: string): Promise<void> {
    if (this.cfg.saving()) return;
    const tpl = PRESET_RUBRIC_DEFS[templateKey];
    if (!tpl) {
      await this.confirmOverwritePreset(templateKey);
      return;
    }
    const copySlug = nextUniqueRubricSlug(
      templateKey,
      this.cfg.getRubrics().map((r) => String(r['slug'] ?? '')),
    );
    const suffix = copySlug.replace(new RegExp(`^${templateKey}-`), '') || 'copy';
    await runMutation({
      busy: this.cfg.saving,
      toast: this.cfg.toast,
      task: () =>
        this.cfg.api.client.POST('/api/rubrics', {
          body: {
            slug: copySlug,
            title: `${tpl.title} (${suffix})`,
            scale: [...tpl.scale],
            criteria: tpl.criteria.map((c) => ({ ...c })),
          },
        }),
      okMsg: 'Rubric copy added',
      errMsg: 'Could not add preset copy',
      onSuccess: async () => {
        this.pendingPresetCollision.set('');
        await this.cfg.loadLists();
      },
    });
    this.pendingPresetCollision.set('');
  }

  private resetRubricForm(open: boolean): void {
    this.editingRubricSlug = '';
    this.editingRubricId.set('');
    this.editingRubricOrigScale = '';
    this.editingRubricOrigKeys = '';
    this.rbTitle = '';
    if (open) this.rbScaleText = DEFAULT_SCALE_TEXT;
    this.rbCriteriaText = '';
    this.rbCriteriaRows = [{ key: '', label: '', description: '' }];
    this.rubricFormCollision.set(null);
    this.confirmSaveInUseRubric.set(false);
    this.rubricFormError.set('');
    this.rubricFormOpen.set(open);
  }

  toggleRubricForm(): void {
    this.resetRubricForm(!this.rubricFormOpen());
  }

  editRubric(rb: Record<string, unknown>): void {
    this.editingRubricSlug = String(rb['slug'] ?? '');
    this.editingRubricId.set(String(rb['id'] ?? ''));
    this.rbTitle = String(rb['title'] ?? '');
    const scale = rubricScale(rb);
    this.rbScaleText = scale.join(', ');
    this.editingRubricOrigScale = scale.join('|');
    const crits = rubricCriteria(rb);
    this.editingRubricOrigKeys = crits.map((c) => c.key).join('|');
    this.rbCriteriaRows =
      crits.length > 0
        ? crits.map((c) => ({ key: c.key, label: c.label, description: c.description ?? '' }))
        : [{ key: '', label: '', description: '' }];
    this.rbCriteriaText = '';
    this.rubricFormCollision.set(null);
    this.confirmSaveInUseRubric.set(false);
    this.rubricFormError.set('');
    this.rubricFormOpen.set(true);
    setTimeout(() => this.cfg.scrollRubricForm(), 0);
  }

  cancelRubricForm(): void {
    this.resetRubricForm(false);
  }

  addCriterionRow(): void {
    this.rbCriteriaRows = [...this.rbCriteriaRows, { key: '', label: '', description: '' }];
    this.rubricFormError.set('');
  }

  updateCriterionRow(index: number, field: 'label' | 'description', value: string): void {
    this.rbCriteriaRows = this.rbCriteriaRows.map((row, idx) =>
      idx === index ? { ...row, [field]: value } : row,
    );
    this.rubricFormError.set('');
  }

  removeCriterionRow(index: number): void {
    if (this.rbCriteriaRows.length <= 1) return;
    this.rbCriteriaRows = this.rbCriteriaRows.filter((_, idx) => idx !== index);
  }

  onBulkCriteriaTextChange(val: string): void {
    this.rbCriteriaText = val;
    this.rubricFormError.set('');
  }

  private collectFormCriteria(): Array<{ key: string; label: string; description: string }> {
    const structured = buildRubricCriteriaFromRows(this.rbCriteriaRows);
    const bulk = parseBulkCriteriaText(this.rbCriteriaText);
    if (structured.length === 0) return bulk;
    if (bulk.length === 0) return structured;
    return buildRubricCriteriaFromRows([...structured, ...bulk]);
  }

  async saveRubric(confirmedInUse = false, forceCopySlug = ''): Promise<void> {
    if (this.cfg.saving()) return;
    const title = this.rbTitle.trim();
    const scale = [...new Set(this.rbScaleText.split(',').map((s) => s.trim()).filter(Boolean))];
    const criteria = this.collectFormCriteria();
    if (!title) {
      this.rubricFormError.set('Enter a rubric title.');
      return;
    }
    if (criteria.length === 0) {
      this.rubricFormError.set('Add at least one criterion.');
      this.cfg.toast.show('Add at least one criterion', 'error');
      return;
    }
    this.rubricFormError.set('');

    if (!this.editingRubricSlug && !forceCopySlug) {
      const collision = findRubricCollision(title, this.cfg.getRubrics());
      if (collision) {
        this.rubricFormCollision.set(collision);
        return;
      }
    }

    if (this.editingRubricSlug && !confirmedInUse && this.editingRubricUsageCount() > 0) {
      const scaleChanged = scale.join('|') !== this.editingRubricOrigScale;
      const keysChanged = criteria.map((c) => c.key).join('|') !== this.editingRubricOrigKeys;
      if (scaleChanged || keysChanged) {
        this.confirmSaveInUseRubric.set(true);
        return;
      }
    }

    const slug = forceCopySlug || this.editingRubricSlug || slugify(title, 48) || 'rubric';
    await runMutation({
      busy: this.cfg.saving,
      toast: this.cfg.toast,
      task: () => this.cfg.api.client.POST('/api/rubrics', { body: { slug, title, scale, criteria } }),
      okMsg: 'Rubric saved',
      errMsg: 'Save rubric failed',
      onSuccess: async () => {
        this.cancelRubricForm();
        await this.cfg.loadLists();
      },
    });
  }

  async saveRubricAsCopy(): Promise<void> {
    const copySlug = this.nextCopySlugForTitle(this.rbTitle);
    this.rubricFormCollision.set(null);
    await this.saveRubric(false, copySlug);
  }

  async deleteRubric(id: string): Promise<void> {
    const res = await this.cfg.api.client.DELETE('/api/rubrics/{ref}', { params: { path: { ref: id } } });
    this.confirmDeleteRubricId.set('');
    if (res.error) {
      this.cfg.toast.show(extractError(res.error, 'Delete rubric failed'), 'error');
      return;
    }
    this.cfg.toast.show('Rubric deleted', 'info');
    await this.cfg.loadLists();
  }
}
