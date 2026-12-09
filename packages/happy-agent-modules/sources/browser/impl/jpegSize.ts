/** A JPEG's size in pixels, read from its frame header without decoding the picture. */
export function jpegSize(jpeg: Uint8Array): { width: number; height: number } | undefined {
    if (jpeg.length < 4 || jpeg[0] !== 0xff || jpeg[1] !== 0xd8) return undefined;
    let at = 2;
    while (at + 9 < jpeg.length) {
        if (jpeg[at] !== 0xff) return undefined;
        const marker = jpeg[at + 1]!;
        if (marker === 0xff) {
            at += 1;
            continue;
        }
        const length = (jpeg[at + 2]! << 8) | jpeg[at + 3]!;
        // Start-of-frame markers, except the DHT (C4), JPG (C8), and DAC (CC) that share the range.
        if (
            marker >= 0xc0 &&
            marker <= 0xcf &&
            marker !== 0xc4 &&
            marker !== 0xc8 &&
            marker !== 0xcc
        )
            return {
                height: (jpeg[at + 5]! << 8) | jpeg[at + 6]!,
                width: (jpeg[at + 7]! << 8) | jpeg[at + 8]!,
            };
        at += 2 + length;
    }
    return undefined;
}
