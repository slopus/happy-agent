import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, isAbsolute, resolve, toNamespacedPath } from "node:path";

// The cache holds the binary's native dependencies. Only Windows itself and the
// embedded Bun runtime are available until the cache has been secured.
type Signature = { args: string[]; returns: string };
interface BunFfi {
    dlopen<T extends Record<string, Signature>>(
        name: string,
        functions: T,
    ): {
        symbols: {
            [K in keyof T]: (...args: (number | bigint | ArrayBufferView | null)[]) => number;
        };
    };
    read: {
        u8(p: number, offset: number): number;
        u16(p: number, offset: number): number;
        u32(p: number, offset: number): number;
    };
    ptr(view: ArrayBufferView): number;
    CString: new (address: number) => { toString(): string };
}

function windowsApi() {
    const ffi = createRequire(import.meta.url)("bun:ffi") as BunFfi;
    const kernel = ffi.dlopen("kernel32.dll", {
        CreateDirectoryW: { args: ["ptr", "ptr"], returns: "i32" },
        CreateFileW: {
            args: ["ptr", "u32", "u32", "ptr", "u32", "u32", "ptr"],
            returns: "i64_fast",
        },
        GetFileInformationByHandleEx: { args: ["i64", "i32", "ptr", "u32"], returns: "i32" },
        CloseHandle: { args: ["i64"], returns: "i32" },
        LocalFree: { args: ["ptr"], returns: "ptr" },
        GetLastError: { args: [], returns: "u32" },
    });
    const security = ffi.dlopen("advapi32.dll", {
        GetTokenInformation: { args: ["i64", "u32", "ptr", "u32", "ptr"], returns: "i32" },
        ConvertSidToStringSidA: { args: ["ptr", "ptr"], returns: "i32" },
        ConvertStringSecurityDescriptorToSecurityDescriptorA: {
            args: ["ptr", "u32", "ptr", "ptr"],
            returns: "i32",
        },
        GetSecurityDescriptorOwner: { args: ["ptr", "ptr", "ptr"], returns: "i32" },
        GetSecurityDescriptorDacl: { args: ["ptr", "ptr", "ptr", "ptr"], returns: "i32" },
        GetSecurityInfo: {
            args: ["i64", "u32", "u32", "ptr", "ptr", "ptr", "ptr", "ptr"],
            returns: "u32",
        },
        SetSecurityInfo: {
            args: ["i64", "u32", "u32", "ptr", "ptr", "ptr", "ptr"],
            returns: "u32",
        },
        GetAce: { args: ["ptr", "u32", "ptr"], returns: "i32" },
    });
    return { ...kernel.symbols, ...security.symbols, ffi, kernel, security };
}

type Api = ReturnType<typeof windowsApi>;
let api: Api | undefined;
const SE_FILE_OBJECT = 1;
const OWNER_AND_DACL = 0x05;
const PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
const READ_CONTROL_AND_ATTRIBUTES = 0x20080;
const WRITE_DAC_AND_OWNER = 0xc0000;
const OPEN_REPARSE_POINT_AND_BACKUP_SEMANTICS = 0x02200000;
const READ_EXECUTE_AND_SYNCHRONIZE = 0x1200a9;

function check(success: number | boolean, operation: string) {
    if (!success)
        throw new Error(
            `Cannot secure Happy directory: ${operation} failed (Windows error ${api!.GetLastError()}).`,
        );
}

function sidString(win: Api, sid: number | Buffer) {
    if (!sid) throw new Error("Missing Windows security identifier.");
    const text = new BigUint64Array(1);
    check(win.ConvertSidToStringSidA(sid, text), "reading a security identifier");
    try {
        return String(new win.ffi.CString(Number(text[0])));
    } finally {
        win.LocalFree(Number(text[0]));
    }
}

function currentUser(win: Api) {
    // GetCurrentProcessToken() is the pseudo-handle -4. TOKEN_USER starts with
    // a SID pointer into the returned buffer. Copy it before releasing the buffer.
    const token = Buffer.alloc(16 + 68); // SID_AND_ATTRIBUTES + SECURITY_MAX_SID_SIZE
    check(
        win.GetTokenInformation(-4n, 1, token, token.length, new Uint32Array(1)),
        "reading the current user",
    );
    const offset = Number(token.readBigUInt64LE()) - win.ffi.ptr(token);
    if (offset < 16 || offset + 8 > token.length) throw new Error("Invalid Windows user token.");
    return sidString(win, token.subarray(offset));
}

function verifyCache(win: Api, handle: number, user: string) {
    const owner = new BigUint64Array(1);
    const acl = new BigUint64Array(1);
    const descriptor = new BigUint64Array(1);
    const error = win.GetSecurityInfo(
        handle,
        SE_FILE_OBJECT,
        OWNER_AND_DACL,
        owner,
        null,
        acl,
        null,
        descriptor,
    );
    if (error)
        throw new Error(`Cannot read Happy executable cache permissions (Windows error ${error}).`);
    try {
        if (sidString(win, Number(owner[0])) !== user)
            throw new Error("Happy executable cache has a different owner.");
        const dacl = Number(acl[0]);
        if (!dacl) throw new Error("Happy executable cache has no access restrictions.");
        const { read } = win.ffi;
        const count = read.u16(dacl, 4); // ACL.AceCount
        const entry = new BigUint64Array(1);
        for (let index = 0; index < count; index++) {
            check(win.GetAce(dacl, index, entry), "reading an access rule");
            const ace = Number(entry[0]);
            const type = read.u8(ace, 0);
            if (type === 1) continue; // ACCESS_DENIED_ACE
            // Only ordinary ACCESS_ALLOWED_ACE records have the layout below.
            if (type !== 0 || read.u16(ace, 2) < 16)
                throw new Error("Unsupported Happy executable cache access rule.");
            if ((read.u32(ace, 4) & ~READ_EXECUTE_AND_SYNCHRONIZE) === 0) continue;
            const sid = sidString(win, ace + 8);
            if (sid !== user && sid !== "S-1-5-18" && sid !== "S-1-5-32-544") {
                throw new Error(
                    "Happy executable cache permits another account to modify its files.",
                );
            }
        }
    } finally {
        win.LocalFree(Number(descriptor[0]));
    }
}

function protectState(win: Api, handle: number, descriptor: number) {
    const owner = new BigUint64Array(1);
    const acl = new BigUint64Array(1);
    const present = new Int32Array(1);
    const defaulted = new Int32Array(1);
    check(
        win.GetSecurityDescriptorOwner(descriptor, owner, defaulted),
        "reading the private owner",
    );
    check(
        win.GetSecurityDescriptorDacl(descriptor, present, acl, defaulted),
        "reading private permissions",
    );
    if (!owner[0] || !present[0] || !acl[0])
        throw new Error("Incomplete private directory permissions.");
    const error = win.SetSecurityInfo(
        handle,
        SE_FILE_OBJECT,
        PROTECTED_DACL_SECURITY_INFORMATION + OWNER_AND_DACL,
        Number(owner[0]),
        null,
        Number(acl[0]),
        null,
    );
    if (error) throw new Error(`Cannot secure Happy private state (Windows error ${error}).`);
}

function secureDirectory(directory: string, kind: "cache" | "state") {
    if (!isAbsolute(directory) || directory.includes("\0"))
        throw new Error("Happy directory path must be absolute and contain no null bytes.");
    const win = (api ??= windowsApi());
    const user = currentUser(win);
    // Protected inheritable full control for the user, SYSTEM and Administrators.
    const sddl = Buffer.from(
        `O:${user}D:P(A;OICI;FA;;;${user})(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)\0`,
        "ascii",
    );
    // Windows x64 SECURITY_ATTRIBUTES: DWORD size, padding, descriptor, BOOL inherit, padding.
    const attributes = new BigUint64Array([24n, 0n, 0n]);
    check(
        win.ConvertStringSecurityDescriptorToSecurityDescriptorA(
            sddl,
            1,
            attributes.subarray(1),
            null,
        ),
        "building private permissions",
    );
    try {
        const path = Buffer.from(toNamespacedPath(directory) + "\0", "utf16le");
        // Creation is atomic. Whether we created it or it existed already, open
        // the directory itself without following a junction and check that handle.
        win.CreateDirectoryW(path, attributes);
        const access = READ_CONTROL_AND_ATTRIBUTES | (kind === "state" ? WRITE_DAC_AND_OWNER : 0);
        const handle = win.CreateFileW(
            path,
            access,
            7,
            null,
            3,
            OPEN_REPARSE_POINT_AND_BACKUP_SEMANTICS,
            null,
        );
        check(handle !== -1, "opening the directory");
        try {
            const info = new Uint32Array(2);
            check(
                win.GetFileInformationByHandleEx(handle, 9, info, info.byteLength),
                "checking directory attributes",
            );
            if (info[0]! & 0x400) throw new Error("Happy directory cannot be a reparse point.");
            if (!(info[0]! & 0x10)) throw new Error("Happy directory path is not a directory.");
            if (kind === "cache") verifyCache(win, handle, user);
            else protectState(win, handle, Number(attributes[1]));
        } finally {
            win.CloseHandle(handle);
        }
    } finally {
        win.LocalFree(Number(attributes[1]));
    }
}

/** Never repair an unsafe cache: its programs could already have been replaced. */
export function ensureWindowsPrivateDirectory(directory: string): void {
    secureDirectory(directory, "cache");
}

/** The standalone compute adapter also restricts existing private state directories. */
export async function ensurePrivateDirectory(directory: string): Promise<void> {
    if (!directory || directory.includes("\0")) throw new Error("Invalid private directory path.");
    const path = resolve(directory);
    await mkdir(dirname(path), { recursive: true });
    secureDirectory(path, "state");
}
