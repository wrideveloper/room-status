type IntegrationRuntimeAdapter = import("./shared/runtime").RuntimeAdapter;

declare module "#runtime-adapter" {
	export function createRuntimeAdapter(): IntegrationRuntimeAdapter;
}
