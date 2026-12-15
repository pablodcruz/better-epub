import { unzipSync, ZipPassThrough, type UnzipFileFilter } from "fflate";

// unzipSync visits the central directory in order, but its filter omits the CRC.
// Read that field alongside the filter. Local headers can omit it for streamed ZIPs.
function zipDirectory(buffer: ArrayBuffer, damaged: () => Error) {
  const view = new DataView(buffer);
  // A 22-byte end record can be followed by up to 65,535 bytes of ZIP comment.
  const last = buffer.byteLength - 22;
  const first = Math.max(0, last - 0xffff);
  let end = last;
  while (end >= first) {
    if (view.getUint32(end, true) === 0x06054b50 && view.getUint16(end + 20, true) === last - end) break;
    end--;
  }
  if (end < first) throw damaged();
  const start = view.getUint32(end + 16, true);
  const limit = start + view.getUint32(end + 12, true);
  if (limit > end) throw damaged();
  let offset = start;
  return {
    // Keep signature-like bytes in the comment out of fflate's footer search.
    bytes: new Uint8Array(buffer, 0, end + 22),
    nextEntry(compressedSize?: number) {
      if (offset + 46 > limit || view.getUint32(offset, true) !== 0x02014b50) throw damaged();
      let data: number | undefined;
      // DEFLATE can finish successfully even if its declared input overlaps the directory.
      if (compressedSize !== undefined) {
        const local = view.getUint32(offset + 42, true);
        if (local + 30 > start) throw damaged();
        data = local + 30 + view.getUint16(local + 26, true) + view.getUint16(local + 28, true);
        if (data + compressedSize > start) throw damaged();
      }
      const crc = view.getUint32(offset + 16, true);
      const name = view.getUint16(offset + 28, true);
      const extra = view.getUint16(offset + 30, true);
      const comment = view.getUint16(offset + 32, true);
      offset += 46 + name + extra + comment;
      if (offset > limit) throw damaged();
      return { crc, data };
    },
  };
}

// The caller checks limits and duplicates before inflation, including any
// files it skips. Verify only the selected contents (e.g. backup.json on review).
export function unzipChecked(buffer: ArrayBuffer, { damaged, filter, onSkippedStored }: {
  damaged: () => Error;
  filter: UnzipFileFilter;
  // A bounded view for comparison only. Skipped entries have not passed CRC validation.
  onSkippedStored?: (name: string, bytes: Uint8Array) => void;
}) {
  const directory = zipDirectory(buffer, damaged);
  const entries = new Map<string, { crc: number; size: number }>();
  let archive;
  try {
    archive = unzipSync(directory.bytes, {
      filter: (entry) => {
        const selected = filter(entry);
        if (entry.compression === 0 && entry.size !== entry.originalSize) throw damaged();
        const preview = !selected && entry.compression === 0 && onSkippedStored;
        const { crc, data } = directory.nextEntry(selected || preview ? entry.size : undefined);
        if (selected) entries.set(entry.name, { crc, size: entry.originalSize });
        if (preview && data !== undefined) preview(entry.name, new Uint8Array(buffer, data, entry.size));
        return selected;
      },
    });
  } catch (error) {
    // fflate reports coded errors, or a RangeError for an undersized output buffer.
    if (error instanceof RangeError || (error instanceof Error && "code" in error)) throw damaged();
    throw error;
  }
  for (const [name, data] of Object.entries(archive)) {
    // ZipPassThrough computes CRC-32 without copying or recompressing the entry.
    const check = new ZipPassThrough(name);
    check.ondata = () => {};
    check.push(data, true);
    const expected = entries.get(name);
    if (data.length !== expected?.size || (check.crc >>> 0) !== expected.crc) throw damaged();
  }
  return archive;
}
