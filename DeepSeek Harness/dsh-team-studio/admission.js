/** Cancellation-aware FIFO permits. One permit remains owned until its execution
 * actually settles; aborting a waiter never creates a phantom free slot. */
export class AdmissionPool {
  constructor(limit = 3) { this.limit = limit; this.active = 0; this.queue = []; this.closed = false; }
  acquire(signal) {
    signal?.throwIfAborted();
    if (this.closed) return Promise.reject(new Error('Admission pool closed'));
    return new Promise((resolve, reject) => {
      const request = { resolve, reject, signal, granted: false };
      request.abort = () => {
        if (request.granted) return;
        const index = this.queue.indexOf(request); if (index >= 0) this.queue.splice(index, 1);
        reject(signal.reason ?? new Error('Admission cancelled'));
      };
      signal?.addEventListener('abort', request.abort, { once: true });
      this.queue.push(request); this.pump();
    });
  }
  pump() {
    while (!this.closed && this.active < this.limit && this.queue.length) {
      const request = this.queue.shift();
      request.signal?.removeEventListener('abort', request.abort);
      if (request.signal?.aborted) { request.reject(request.signal.reason); continue; }
      request.granted = true; this.active++;
      let released = false;
      request.resolve(() => { if (released) return; released = true; this.active--; this.pump(); });
    }
  }
  close() {
    this.closed = true;
    for (const request of this.queue.splice(0)) { request.signal?.removeEventListener('abort', request.abort); request.reject(new Error('Admission pool closed')); }
  }
}
