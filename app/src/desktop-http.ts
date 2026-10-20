import "./platform";

export const fetch: typeof globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  request.signal.throwIfAborted();
  const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined;
  request.signal.throwIfAborted();
  const id = crypto.randomUUID();
  let unsubscribe = () => {};
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let finished = false;
  const cleanup = () => {
    unsubscribe();
    request.signal.removeEventListener("abort", abort);
  };
  const abort = () => {
    if (finished) return;
    finished = true;
    cleanup();
    window.screenmemo.httpCancel(id);
    controller?.error(request.signal.reason);
  };
  request.signal.addEventListener("abort", abort, { once: true });
  try {
    const response = await window.screenmemo.request({
      id,
      url: request.url,
      method: request.method,
      headers: [...request.headers.entries()],
      body,
      redirect: request.redirect,
    });
    request.signal.throwIfAborted();
    const noBody = request.method === "HEAD" || response.status === 204 || response.status === 205 || response.status === 304;
    if (noBody) {
      finished = true;
      cleanup();
      window.screenmemo.httpCancel(id);
    }
    const stream = noBody ? null : new ReadableStream<Uint8Array>({
      start(next) {
        controller = next;
        unsubscribe = window.screenmemo.httpSubscribe(id, (event) => {
          if (finished) return;
          if (event.type === "chunk") {
            next.enqueue(new Uint8Array(event.data));
          } else {
            finished = true;
            cleanup();
            if (event.type === "end") next.close();
            else next.error(new Error(event.message));
          }
        });
        window.screenmemo.httpStart(id);
      },
      cancel() {
        if (finished) return;
        finished = true;
        cleanup();
        window.screenmemo.httpCancel(id);
      },
    });
    return new Response(stream, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  } catch (reason) {
    finished = true;
    cleanup();
    window.screenmemo.httpCancel(id);
    if (request.signal.aborted) throw request.signal.reason;
    throw reason;
  }
};
