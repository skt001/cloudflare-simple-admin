import { encode } from './encode.js';
export function define(definition) {
    const charset = {
        ...definition,
        encode: (text) => encode(text, charset),
    };
    return charset;
}
