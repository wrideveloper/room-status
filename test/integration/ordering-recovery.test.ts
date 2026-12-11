import { afterEach, beforeEach } from "vitest";
import { createRuntimeAdapter } from "#runtime-adapter";
import { defineOrderingContract } from "./shared/ordering-contract";

const runtime = createRuntimeAdapter();

beforeEach(async () => {
	await runtime.setup();
});

afterEach(async () => {
	await runtime.teardown();
});

defineOrderingContract(runtime);
