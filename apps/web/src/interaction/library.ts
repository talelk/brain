import "./quiet";
/**
 * The one place the web app takes the chat library from (docs/architecture.md, "The interaction layer"): the rest of the app and every file of
 * this folder import it from here, so that taking the library out changes this folder only.
 */
export { ChatClient, type SubscribeConnectionAdapter } from "@tanstack/ai-client";
export { StreamProcessor, EventType, toolDefinition, type AnyClientTool, type StreamChunk, type UIMessage, type MessagePart } from "@tanstack/ai/client";
export { useChat } from "@tanstack/ai-solid";
