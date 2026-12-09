import type { DestinationMode } from '../shared/types';

export interface StreamSource {
  readonly headerChunk: Uint8Array;
  readonly restStream: ReadableStream<Uint8Array> | null;
  readonly expectedBytes?: number;
  readonly mimeType: string;
}

export interface WriteResult {
  remoteId?: string;
  path: string;
  bytesWritten: number;
  sha256: string;
  skippedExisting?: boolean;
}

export interface AdapterReadyCheck {
  ready: boolean;
  reason?: 'NO_AUTH' | 'NO_FOLDER' | 'PERMISSION_PROMPT' | 'NOT_IMPLEMENTED';
  detail?: string;
}

export interface StorageAdapter {
  readonly mode: DestinationMode;
  readonly maxRelativePathLength: number;
  readonly maxSegmentLength: number;

  checkReady(): Promise<AdapterReadyCheck>;
  beginBatch?(): Promise<void>;
  endBatch?(): Promise<void>;
  fileExists(relativePath: string, remoteId?: string): Promise<boolean>;
  writeStream(relativePath: string, source: StreamSource, signal?: AbortSignal): Promise<WriteResult>;
  createIfNotExistsStream(
    relativePath: string,
    source: StreamSource,
    signal?: AbortSignal
  ): Promise<WriteResult>;
  writeText(relativePath: string, content: string, mimeType?: string): Promise<WriteResult>;
}
