export function assertUint8Array(value) {
  if (!(value instanceof Uint8Array)) throw new TypeError('expected Uint8Array');
  return value;
}
