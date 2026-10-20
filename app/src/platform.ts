export type HttpRequest = {
  id: string;
  url: string;
  method: string;
  headers: [string, string][];
  body?: Uint8Array;
  redirect?: RequestRedirect;
};

export type HttpEvent =
  | { type: "chunk"; data: Uint8Array }
  | { type: "end" }
  | { type: "error"; message: string };

declare global {
  interface Window {
    screenmemo: {
      setTheme(theme: "light" | "dark"): void;
      invoke(command: string, args?: Record<string, unknown>): Promise<any>;
      subscribe(requestId: string, handler: (event: any) => void): () => void;
      mediaUrl(path: string): string;
      request(input: HttpRequest): Promise<{
        id: string;
        status: number;
        statusText: string;
        headers: [string, string][];
      }>;
      httpSubscribe(id: string, handler: (event: HttpEvent) => void): () => void;
      httpCancel(id: string): void;
      httpStart(id: string): void;
    };
  }
}

export class Channel<T> {
  onmessage?: (event: T) => void;
}

export async function invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!(args?.onEvent instanceof Channel)) return window.screenmemo.invoke(command, args);
  const { onEvent, ...payload } = args;
  const requestId = String((args.args as { requestId: string }).requestId);
  const unsubscribe = window.screenmemo.subscribe(requestId, (event) => onEvent.onmessage?.(event));
  try {
    return await window.screenmemo.invoke(command, payload);
  } finally {
    unsubscribe();
  }
}

export const convertFileSrc = (path: string): string => window.screenmemo.mediaUrl(path);
