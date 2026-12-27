# Tool discovery learnings

## Tool owners declare discovery policy directly

Do not add a runtime metadata wrapper, a module-name policy registry, or a fallback that silently
classifies future modules. Each executable tool definition sets `defer` itself and owns its concise
capability and BM25 keywords. This keeps fixed tool arrays correct when a module is installed on
its own and prevents sibling tools from receiving identical broad search terms.

Compute and structured user-input tools are deliberately eager. Most feature tools are deferred.
Provider-owned discovery tools do not set `defer`; their native server descriptor owns the call.

## Native discovery selection is closed

Select a discovery descriptor only for an exact provider/model route known to support it. Unknown
models and providers receive no discovery tool, causing Happy Providers to expose deferred tools
eagerly instead of hiding capabilities behind an unproven search surface.

Adding a model to the catalog does not add it here. Opus 5.6, Sonnet 5.6 and Haiku 5.5 shipped
without discovery, so every deferred MCP schema was sent on every turn and large tool sets kept
compacting without progress. When a new model's vendor documents tool search, list it in the same
change that offers it.

Bedrock Runtime uses AWS's documented hosted regex descriptor because its SDK route speaks the
InvokeModel API that supports server-side tool search. Do not substitute Anthropic's BM25
descriptor without Bedrock-specific evidence. The Anthropic adapter appends `searchKeywords` to
every deferred tool's hosted search description, so owner-written synonyms remain searchable.
Bedrock Mantle stays eager because hosted search support is not established for that transport.

## OpenAI-compatible endpoints search through functions

Chat Completions has no native tool search, so every deferred tool used to be sent on every request:
about 155 KB of schemas before the person had typed anything. Two ordinary functions now stand in for
it. Happy Providers answers `tool_search` itself and unwraps `call_tool` into a call of the tool it
names, so permission review, execution and history see the real tool.

Found tools are never added to the request's tool list. The list comes before the conversation in the
endpoint's prompt cache, and changing it would make every search reprocess the whole conversation.

This applies to every model of the provider, not a closed list, because it needs only function
calling. The two descriptors belong together: Happy Providers refuses one without the other. The
Happy Providers release Happy Agent uses must support them, or every request fails.
