/** The one flat name a namespaced tool has on the wire. */
export function toolName(tool: { name: string; namespace?: string }): string {
    return tool.namespace === undefined ? tool.name : `${tool.namespace}__${tool.name}`;
}
