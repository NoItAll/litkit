import { Injectable, inject } from '@angular/core';
import { ApiService } from './api.service';
import { ToastService } from './toast.service';
import { extractError } from './ui-utils';

export type HlColor = 'yellow' | 'green' | 'red' | 'blue';

export const HL_COLORS: readonly HlColor[] = ['yellow', 'green', 'red', 'blue'];

@Injectable({ providedIn: 'root' })
export class AnnotationsService {
  private readonly api = inject(ApiService);
  private readonly toast = inject(ToastService);

  async saveNote(
    annId: string,
    note: string,
    opts?: { silent?: boolean; errMsg?: string },
  ): Promise<boolean> {
    if (!annId) return false;
    try {
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { note: note.trim() },
      });
      if (res.error) {
        if (!opts?.silent) {
          this.toast.show(extractError(res.error, opts?.errMsg ?? 'Could not save comment'), 'error');
        }
        return false;
      }
      return true;
    } catch (e) {
      if (!opts?.silent) {
        this.toast.show(extractError(e, opts?.errMsg ?? 'Could not save comment'), 'error');
      }
      return false;
    }
  }

  async recolor(annId: string, color: HlColor, opts?: { errMsg?: string }): Promise<boolean> {
    if (!annId) return false;
    try {
      const res = await this.api.client.PATCH('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
        body: { color },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, opts?.errMsg ?? 'Could not update annotation color'), 'error');
        return false;
      }
      return true;
    } catch (e) {
      this.toast.show(extractError(e, opts?.errMsg ?? 'Could not update annotation color'), 'error');
      return false;
    }
  }

  async approve(annId: string): Promise<boolean> {
    if (!annId) return false;
    try {
      const res = await this.api.client.POST('/api/annotations/{ann_id}/approve', {
        params: { path: { ann_id: annId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not approve annotation'), 'error');
        return false;
      }
      return true;
    } catch (e) {
      this.toast.show(extractError(e, 'Could not approve annotation'), 'error');
      return false;
    }
  }

  async remove(annId: string): Promise<boolean> {
    if (!annId) return false;
    try {
      const res = await this.api.client.DELETE('/api/annotations/{ann_id}', {
        params: { path: { ann_id: annId } },
      });
      if (res.error) {
        this.toast.show(extractError(res.error, 'Could not delete annotation'), 'error');
        return false;
      }
      return true;
    } catch (e) {
      this.toast.show(extractError(e, 'Could not delete annotation'), 'error');
      return false;
    }
  }
}
