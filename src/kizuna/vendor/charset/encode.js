import { assertUint8Array } from './bytes-internal.js';
import { createState, run } from './internal/run.js';
/**
 * Encodes text into bytes in the given charset. Bytes are read as UTF-8 text, and a UTF-8 byte
 * order mark at their start is dropped.
 *
 * Lone surrogates are encoded as U+FFFD, as `TextEncoder` does.
 *
 * @example
 * ```ts
 * import * as Charset from '@portable/charset';
 * import { windows1251 } from '@portable/charset/single-byte';
 *
 * Charset.encode('Привет', windows1251); // Uint8Array [0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2]
 * Charset.encode('日本', windows1251, { unmappable: 'html' }); // the bytes of '&#26085;&#26412;'
 * ```
 */
export function encode(text, charset, options = {}) {
    const input = typeof text === 'string' ? text : new TextDecoder().decode(assertUint8Array(text));
    return run(createState(charset, options), input, true);
}
