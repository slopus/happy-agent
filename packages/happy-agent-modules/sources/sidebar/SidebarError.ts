/** Why a change of the layout was refused. Nothing changed. */
export type SidebarErrorCode =
    | "invalid_request"
    | "not_a_list"
    | "too_many_avatars"
    | "not_found"
    | "conflict"
    | "last_space"
    | "too_many_spaces"
    | "too_many_widgets"
    | "too_many_pinned";

/** A refused change or read. The message is safe to show to the person. */
export class SidebarError extends Error {
    override readonly name = "SidebarError";
    readonly code: SidebarErrorCode;

    constructor(code: SidebarErrorCode, message: string) {
        super(message);
        this.code = code;
    }
}
