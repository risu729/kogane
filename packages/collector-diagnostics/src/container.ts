// What a container's bundled copy (`container/collector-trace.mjs`) exports:
// the emitter, the bounded page-context read and the page observer.
export { createTrace, readPageContext } from "./trace";
export { observePage } from "./page";
