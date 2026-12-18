import { AsyncLocalStorage } from 'node:async_hooks';

type RequestContext = { correlationId: string };

const requestContext = new AsyncLocalStorage<RequestContext>();

export function runWithCorrelationId(correlationId: string, callback: () => void) {
  requestContext.run({ correlationId }, callback);
}

export function getCorrelationId() {
  return requestContext.getStore()?.correlationId ?? 'unknown';
}
