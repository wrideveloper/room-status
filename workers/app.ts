import { createRequestHandler } from "react-router";
import { decideUpgrade } from "../app/lib/server/ws-upgrade.server";

// Export the Durable Object class so the `ROOM_BROKER` binding can resolve it.
export { RoomBroker } from "../app/durable-object/RoomBroker";

const requestHandler = createRequestHandler(
	() => import("virtual:react-router/server-build"),
	import.meta.env.MODE,
);

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		// Optional var, so it is not guaranteed to be in the generated Env type.
		const vars: Env & { readonly WS_ALLOWED_ORIGINS?: string } = env;
		const decision = decideUpgrade({
			method: request.method,
			pathname: url.pathname,
			upgradeHeader: request.headers.get("Upgrade"),
			originHeader: request.headers.get("Origin"),
			requestOrigin: url.origin,
			allowedOrigins: vars.WS_ALLOWED_ORIGINS,
		});

		if (decision.kind === "reject") {
			return new Response(decision.message, {
				status: decision.status,
				headers: {
					"cache-control": "no-store",
					"content-type": "text/plain; charset=utf-8",
				},
			});
		}

		if (decision.kind === "pass-through") {
			return requestHandler(request);
		}

		// Only an exact, origin-checked upgrade reaches the Durable Object. The
		// raw request keeps the `Upgrade` header that React Router would drop.
		const id = env.ROOM_BROKER.idFromName(decision.roomId);
		return env.ROOM_BROKER.get(id).fetch(request);
	},
} satisfies ExportedHandler<Env>;
