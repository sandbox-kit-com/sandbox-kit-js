/** Files of a workspace: what is larger than a value, such as a finely measured waveform or a picture for a screen. */
import { ApiError } from '../core.js';
import type { FileBody, Json, JsonObject, RequestOptions } from '../core.js';

export interface FileInfo {
  name: string;
  /** 1 for a new file, one more each time it is put again. */
  version: number;
  type: string;
  size: number;
  sha256: string;
  meta: { [name: string]: string };
  role: string | null;
  updated: string;
  updated_by: string | null;
}

export interface PutOptions {
  /** The media type (default: that of a Blob, or known from the end of the name). */
  type?: string;
  /** Short strings kept with the file, for example `{ place: 'front' }`. */
  meta?: { [name: string]: string };
}

/** One request of the owner (an App or a Device), with its key or token and its retries. */
export type FileRequest = (o: Pick<RequestOptions, 'method' | 'body' | 'headers' | 'blob'>, path: string, upload: boolean) => Promise<{ body: JsonObject; blob?: Blob }>;

const TYPES: { [end: string]: string } = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', json: 'application/json',
  txt: 'text/plain', csv: 'text/csv', html: 'text/html', pdf: 'application/pdf', wav: 'audio/wav', mp3: 'audio/mpeg',
};

export class Files {
  constructor(private readonly ask: FileRequest) {}

  /** Puts a file. The same name again makes a new version. A string goes as UTF-8. */
  async put(name: string, data: FileBody, options: PutOptions = {}): Promise<FileInfo> {
    const end = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
    const headers: Record<string, string> = {
      'Content-Type': options.type || (data instanceof Blob && data.type) || TYPES[end] || 'application/octet-stream',
    };
    // A header takes no other characters than these; JSON can say the rest with \u.
    if (options.meta) headers['X-File-Meta'] = JSON.stringify(options.meta).replace(/[^\x20-\x7e]/g, (c) => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
    return info((await this.ask({ method: 'PUT', body: data, headers }, path(name), true)).body.file);
  }

  /** The contents, with their type. `await blob.text()`, `URL.createObjectURL(blob)`. `version`: an earlier one. */
  async get(name: string, options: { version?: number } = {}): Promise<Blob> {
    const query = options.version === undefined ? '' : `?version=${options.version}`;
    return (await this.ask({ method: 'GET', blob: true }, path(name) + query, false)).blob!;
  }

  /** What is known about a file, without its contents. */
  async info(name: string): Promise<FileInfo> {
    return info((await this.ask({ method: 'GET' }, path(name) + '?info=1', false)).body.file);
  }

  /** A page of files in the order of their names. Pass `next_cursor` as `cursor` for the next page. */
  async list(query: { prefix?: string; limit?: number; cursor?: string } = {}): Promise<{ files: FileInfo[]; next_cursor: string | null }> {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) q.set(k, String(v));
    const text = q.toString();
    const j = (await this.ask({ method: 'GET' }, '/files' + (text && '?' + text), false)).body;
    return { files: (j.files as Json[]).map(info), next_cursor: (j.next_cursor as string | null) ?? null };
  }

  /** Deletes a file and its earlier versions. */
  async delete(name: string): Promise<void> {
    await this.ask({ method: 'DELETE' }, path(name), false);
  }
}

function info(j: Json | undefined): FileInfo {
  if (!j) throw new ApiError(0, 'not_json', 'the answer has no file');
  return j as unknown as FileInfo;
}

function path(name: string): string {
  if (typeof name !== 'string' || name === '') throw new TypeError('a file name is needed');
  return '/files/' + name.split('/').map(encodeURIComponent).join('/');
}
