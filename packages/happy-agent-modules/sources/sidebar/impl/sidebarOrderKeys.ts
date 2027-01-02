import { orderKeyBetween } from "../../utils/orderKeyBetween.js";

/** Whether anything lies between two keys; trailing zeros do not change a key's value. */
export function sidebarKeysHaveRoom(low: string | null, high: string | null): boolean {
    if (low === null || high === null) return high === null || trim(high) !== "";
    return trim(low) < trim(high);
}

/** `count` keys in order between two, as short as steps from an open end or halving allow. */
export function sidebarKeysBetween(
    low: string | null,
    high: string | null,
    count: number,
): string[] {
    if (count <= 0) return [];
    if (low !== null && high !== null) {
        const middle = Math.floor(count / 2);
        const key = orderKeyBetween(low, high);
        return [
            ...sidebarKeysBetween(low, key, middle),
            key,
            ...sidebarKeysBetween(key, high, count - middle - 1),
        ];
    }
    const keys: string[] = [];
    if (high === null) {
        for (let last = low; keys.length < count; ) {
            last = orderKeyBetween(last, null);
            keys.push(last);
        }
        return keys;
    }
    for (let first = high; keys.length < count; ) {
        first = orderKeyBetween(null, first);
        keys.push(first);
    }
    return keys.reverse();
}

function trim(key: string): string {
    return key.replace(/0+$/, "");
}
