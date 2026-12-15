// Silent replacement can turn damaged bytes into a valid note with the original ID.
export function decodeUtf8(bytes: ArrayBuffer | Uint8Array, message: string) {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new Error(message);
  }
}
