import { Injectable, signal } from '@angular/core';
import createClient from 'openapi-fetch';
import type { paths } from '../api/schema';

type RelaxJsonBody<Op> = Op extends { requestBody?: { content: { 'application/json': infer B } } }
  ? Omit<Op, 'requestBody'> & {
      requestBody?: { content: { 'application/json': Partial<B> } };
    }
  : Op extends { requestBody: { content: { 'application/json': infer B } } }
    ? Omit<Op, 'requestBody'> & {
        requestBody: { content: { 'application/json': Partial<B> } };
      }
    : Op;

type ApiPaths = {
  [P in keyof paths]: {
    [M in keyof paths[P]]: RelaxJsonBody<paths[P][M]>;
  };
};

export interface UploadSourceOptions {
  title?: string;
  stage?: boolean;
  collections?: string[];
  slug?: string;
  study?: string;
}

export class UploadError extends Error {
  readonly status: number;
  readonly duplicate: boolean;
  readonly existing: Record<string, unknown> | null;

  constructor(message: string, status: number, duplicate = false, existing: Record<string, unknown> | null = null) {
    super(message);
    this.name = 'UploadError';
    this.status = status;
    this.duplicate = duplicate;
    this.existing = existing;
  }
}

@Injectable({ providedIn: 'root' })
export class ApiService {
  readonly signedOut = signal(false);
  readonly signedOutMessage = signal('');

  readonly client = createClient<ApiPaths>({
    baseUrl: '',
    headers: { 'X-Litdesk': '1' },
    credentials: 'same-origin',
  });

  constructor() {
    this.client.use({
      onResponse: ({ response }) => {
        this.handleResponseAuth(response);
        return response;
      },
    });
  }

  markSignedOut(message = ''): void {
    this.signedOut.set(true);
    if (message) this.signedOutMessage.set(message);
  }

  clearSignedOut(): void {
    this.signedOut.set(false);
    this.signedOutMessage.set('');
  }

  private handleResponseAuth(res: Response): void {
    if (res.status === 401) {
      this.markSignedOut();
    } else if (res.ok && this.signedOut()) {
      const url = res.url || '';
      if (!url.endsWith('/api/health') && !url.includes('/api/health?')) {
        this.clearSignedOut();
      }
    }
  }

  async uploadSource(
    file: File,
    kind: 'paper' | 'transcript',
    titleOrOpts: string | UploadSourceOptions = {},
  ): Promise<Record<string, unknown>> {
    const opts: UploadSourceOptions =
      typeof titleOrOpts === 'string' ? { title: titleOrOpts } : (titleOrOpts ?? {});
    const stem = file.name.replace(/\.[^.]+$/, '') || file.name;
    const qs = new URLSearchParams({
      filename: file.name,
      kind,
      title: opts.title !== undefined ? opts.title : (kind === 'transcript' && !opts.stage ? stem : ''),
    });
    if (opts.stage) qs.set('stage', 'true');
    if (opts.collections?.length) qs.set('collections', opts.collections.join(','));
    if (opts.slug?.trim()) qs.set('slug', opts.slug.trim());
    if (opts.study?.trim()) qs.set('study', opts.study.trim());

    const res = await fetch(`/api/sources/upload?${qs.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Litdesk': '1', 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    this.handleResponseAuth(res);
    const body = (await res.json().catch(() => ({ error: res.statusText }))) as Record<string, unknown>;
    if (!res.ok) {
      const duplicate = res.status === 409 || Boolean(body['duplicate']);
      const existing = (body['existing'] as Record<string, unknown> | null | undefined) ?? null;
      throw new UploadError(String(body['error'] ?? res.statusText), res.status, duplicate, existing);
    }
    return body;
  }

  async uploadDossierBody(dossierRef: string, file: File): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({ filename: file.name });
    const res = await fetch(`/api/dossiers/${encodeURIComponent(dossierRef)}/body?${qs.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Litdesk': '1', 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    this.handleResponseAuth(res);
    const body = (await res.json().catch(() => ({ error: res.statusText }))) as Record<string, unknown>;
    if (!res.ok) throw new Error(String(body['error'] ?? res.statusText));
    return body;
  }

  async uploadDossierAttachment(
    dossierRef: string,
    file: File,
    opts: { title?: string; resource_kind: string },
  ): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({
      filename: file.name,
      resource_kind: opts.resource_kind || 'transcript',
      title: opts.title ?? '',
    });
    const res = await fetch(`/api/dossiers/${encodeURIComponent(dossierRef)}/attachments?${qs.toString()}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'X-Litdesk': '1', 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
    });
    this.handleResponseAuth(res);
    const body = (await res.json().catch(() => ({ error: res.statusText }))) as Record<string, unknown>;
    if (!res.ok) throw new Error(String(body['error'] ?? res.statusText));
    return body;
  }

  async rawRequest<T = Record<string, unknown>>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    url: string,
    body?: unknown,
  ): Promise<T> {
    const headers: Record<string, string> = { 'X-Litdesk': '1' };
    let payload: string | undefined;
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(url, {
      method,
      credentials: 'same-origin',
      headers,
      body: payload,
    });
    this.handleResponseAuth(res);
    const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    if (!res.ok) {
      throw new Error(String(data['error'] ?? data['detail'] ?? res.statusText));
    }
    return data as T;
  }

  async fetchExportText(url: string): Promise<string> {
    const res = await fetch(url, { credentials: 'same-origin' });
    this.handleResponseAuth(res);
    if (!res.ok) throw new Error(`Export failed (${res.status})`);
    return res.text();
  }
}
