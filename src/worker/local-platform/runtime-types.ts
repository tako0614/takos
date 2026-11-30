import type { PlatformExecutionContext } from '../shared/types/bindings.ts';

export type LocalFetch = (
  request: Request,
  executionContext?: PlatformExecutionContext,
) => Promise<Response>;

export type LocalBinding = {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
};
