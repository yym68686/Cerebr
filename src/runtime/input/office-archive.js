import { Unzip, UnzipInflate, unzipSync } from 'fflate';

// Inspect sizes without inflating, then independently bound actual output.
// ZIPs with data descriptors can omit sizes in their local headers.
export function readOfficeParts(buffer, select, { format, maxBytes, maxExpanded, maxEntries = 2048 }) {
    const fail = (reason) => {
        throw new Error(`${format}_${reason}`);
    };
    const bytes = new Uint8Array(buffer);
    if (bytes.length > maxBytes) fail('too_large');
    if (bytes.length < 22 || new DataView(buffer).getUint32(0, true) !== 0x04034b50) fail('invalid');
    const seen = new Set(),
        expected = new Map();
    let total = 0;
    unzipSync(bytes, {
        filter: (entry) => {
            if (seen.size >= maxEntries || seen.has(entry.name)) fail('too_complex');
            seen.add(entry.name);
            if (select(entry.name)) {
                if (
                    entry.name.startsWith('/') ||
                    entry.name.includes('\\') ||
                    entry.name.split('/').includes('..')
                )
                    fail('invalid');
                total += entry.originalSize;
                if (!Number.isSafeInteger(total) || total > maxExpanded || entry.size > maxBytes)
                    fail('too_complex');
                expected.set(entry.name, entry.originalSize);
            }
            return false;
        },
    });
    const entries = Object.create(null),
        localNames = new Set();
    if (!expected.size) return entries;
    const unzip = new Unzip((file) => {
        if (localNames.has(file.name) || localNames.size >= maxEntries) fail('invalid');
        localNames.add(file.name);
        if (!expected.has(file.name)) return;
        const content = new Uint8Array(expected.get(file.name));
        let length = 0;
        file.ondata = (error, data, final) => {
            if (error) throw error;
            if (length + data.length > content.length) fail('too_complex');
            content.set(data, length);
            length += data.length;
            if (final) {
                if (length !== content.length) fail('invalid');
                entries[file.name] = content;
            }
        };
        file.start();
    });
    unzip.register(UnzipInflate);
    for (let offset = 0; offset < bytes.length; offset += 4096)
        unzip.push(bytes.subarray(offset, offset + 4096), offset + 4096 >= bytes.length);
    if (Object.keys(entries).length !== expected.size) fail('invalid');
    return entries;
}
