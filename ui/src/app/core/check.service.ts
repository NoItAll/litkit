import { Injectable, inject } from '@angular/core';
import { Router } from '@angular/router';
import { ApiService } from './api.service';
import { ToastService } from './toast.service';
import { extractError } from './ui-utils';

/** Approving a claim from any list; one with an open objection opens in the check view, where the reason is shown. */
@Injectable({ providedIn: 'root' })
export class CheckService {
  private readonly api = inject(ApiService);
  private readonly router = inject(Router);
  private readonly toast = inject(ToastService);

  async approve(itemId: string, successMsg: string): Promise<boolean> {
    try {
      const res = await this.api.client.POST('/api/knowledge/items/{item_id}/check', {
        params: { path: { item_id: itemId } },
        body: { verdict: 'accept', note: '', settle_objections: false },
      });
      if (!res.error) {
        this.toast.show(successMsg, 'success');
        return true;
      }
      if (res.response.status === 409) {
        this.toast.show('This claim has an open objection. Read it before you decide.', 'info');
        void this.open([itemId]);
      } else {
        this.toast.show(extractError(res.error, 'Approve failed'), 'error');
      }
      return false;
    } catch (err) {
      this.toast.show(extractError(err, 'Approve failed'), 'error');
      return false;
    }
  }

  open(itemIds: string[], title?: string): Promise<boolean> {
    const cleanTitle = title?.trim();
    return this.router.navigate(['/check'], {
      queryParams: {
        items: itemIds.join(','),
        back: this.router.url,
        ...(cleanTitle ? { title: cleanTitle } : {}),
      },
    });
  }
}
