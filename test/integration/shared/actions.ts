import type { ActionFunctionArgs } from "react-router";
import { action as deleteAllAction } from "~/routes/api.room";
import { action as broadcastAction } from "~/routes/api.room.$id.broadcast";
import { action as registerAction } from "~/routes/register._index";
import { action as roomAction } from "~/routes/room.$id";

export const INTERVIEWER_ID = "alpha";
export const INTERVIEWER_NAME = "Alpha";
export const ROOM_ID = "lpy-4";

export function registrationRequest(
	id = INTERVIEWER_ID,
	name = INTERVIEWER_NAME,
	room = ROOM_ID,
): Request {
	const form = new FormData();
	form.set("name", JSON.stringify({ id, name }));
	form.set("room", room);
	return new Request("http://localhost/register", {
		method: "POST",
		body: form,
	});
}

export function roomRequest(
	action: string,
	interviewee?: string,
	id = INTERVIEWER_ID,
): Request {
	const form = new FormData();
	form.set("_action", action);
	if (interviewee !== undefined) form.set("interviewee", interviewee);
	return new Request(`http://localhost/room/${id}`, {
		method: "POST",
		body: form,
	});
}

export function deleteAllRequest(): Request {
	return new Request("http://localhost/api/room", { method: "DELETE" });
}

export function broadcastRequest(body: string, roomId = "0"): Request {
	return new Request(`http://localhost/api/room/${roomId}/broadcast`, {
		method: "POST",
		body,
	});
}

export function callRegister(
	request = registrationRequest(),
): Promise<Response> {
	return registerAction({
		request,
		params: {},
		context: {},
	} as unknown as ActionFunctionArgs) as Promise<Response>;
}

export function callRoom(
	action: string,
	interviewee?: string,
): Promise<unknown> {
	return roomAction({
		request: roomRequest(action, interviewee),
		params: { id: INTERVIEWER_ID },
	} as unknown as ActionFunctionArgs);
}

export function callDeleteAll(): Promise<Response> {
	return deleteAllAction({
		request: deleteAllRequest(),
	}) as Promise<Response>;
}

export function callBroadcast(body: string): Promise<unknown> {
	return broadcastAction({
		params: { id: "0" },
		request: broadcastRequest(body),
	});
}
