import { fileURLToPath } from "node:url";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const ROOM_BROKER_ENTRY = "./app/durable-object/RoomBroker.ts";
const INTEGRATION = "./test/integration";
const adapter = (name: string) =>
	fileURLToPath(new URL(`${INTEGRATION}/adapters/${name}`, import.meta.url));

export default defineConfig({
	resolve: {
		tsconfigPaths: true,
	},
	test: {
		projects: [
			{
				define: {
					"import.meta.env.VITE_REALTIME": JSON.stringify("ws"),
				},
				test: {
					name: "client",
					environment: "node",
					include: [
						"test/client/**/*.test.ts",
						"test/characterization.baseline.test.ts",
					],
					setupFiles: ["./test/setup.ts"],
				},
			},
			{
				resolve: {
					alias: {
						"#runtime-adapter": adapter("sqlite.adapter.ts"),
						"#db": adapter("db.node.ts"),
						"#platform": adapter("platform.node.ts"),
					},
				},
				test: {
					name: "integration",
					environment: "node",
					include: ["test/integration/**/*.test.ts"],
					setupFiles: ["./test/setup.ts"],
				},
			},
			{
				plugins: [
					cloudflareTest({
						wrangler: { configPath: "./wrangler.jsonc" },
						main: ROOM_BROKER_ENTRY,
					}),
				],
				resolve: {
					alias: {
						"#runtime-adapter": adapter("workers.adapter.ts"),
					},
				},
				test: {
					name: "worker",
					include: [
						"test/worker/**/*.test.ts",
						"test/integration/**/*.test.ts",
					],
				},
			},
			{
				test: {
					name: "server",
					environment: "node",
					include: ["test/server/**/*.test.ts"],
				},
			},
		],
	},
});
