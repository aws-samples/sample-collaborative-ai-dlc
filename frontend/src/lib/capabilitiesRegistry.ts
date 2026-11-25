import { refreshAfterWrite } from './afterWrite';

// Every capabilities view (platform and per project) is cached under
// ['agents', 'capabilities']. Settings, credential and environment writes can
// change any of them, so they refresh them all; a probe in flight restarts.
export const invalidateAllCapabilities = (): void => refreshAfterWrite(['agents', 'capabilities']);
