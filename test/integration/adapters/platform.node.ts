// Node integration binding surface. The SSE adapter leaves ROOM_BROKER unset
// so status frames use the in-process SSE hub; the failure path can install a
// rejecting broker to exercise the same post-commit delivery guarantee.
type Broker = {
	idFromName(name: string): string;
	get(id: string): { fetch(input: Request): Promise<Response> };
};

export const env: { ROOM_BROKER?: Broker } = {};
