import { afterEach, beforeEach } from "vitest";
import { createRuntimeAdapter } from "#runtime-adapter";
import { defineServerContract } from "./shared/server-contract";
import { defineTransportContract } from "./shared/transport-contract";

const runtime = createRuntimeAdapter();

beforeEach(async () => {
	await runtime.setup();
});

afterEach(async () => {
	await runtime.teardown();
});

defineServerContract(runtime);
defineTransportContract(runtime);
