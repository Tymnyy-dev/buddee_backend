import type {WireReply} from '../context.js';

/** Builds the response sent to clients that submit audio. */
export function audioUnsupported(): WireReply {
  return {
    type: 'error',
    payload: {code: 'audio_unsupported', message: 'Введите команду текстом'},
  };
}
