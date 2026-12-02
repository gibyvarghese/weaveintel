// SPDX-License-Identifier: MIT
/** Thrown when a provider call fails. The message is safe to show and holds no secret or vendor text. */
export class TransportError extends Error {
  constructor(
    readonly code: 'credential' | 'settings' | 'refused' | 'unreachable' | 'rejected' | 'bad_answer' | 'gone',
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'TransportError';
  }
}
