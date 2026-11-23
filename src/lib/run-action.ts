type ActionFailure = { ok: false; error: string };
type ActionOutcome = { ok: true } | ActionFailure;

const NOT_AUTHENTICATED = "Not authenticated";

async function hasAccessSession(): Promise<boolean> {
	try {
		const response = await fetch("/", {
			method: "HEAD",
			redirect: "manual",
			cache: "no-store",
		});
		return (
			response.type !== "opaqueredirect" &&
			response.status !== 401 &&
			response.status !== 403
		);
	} catch {
		return true;
	}
}

function reauthenticate(): ActionFailure {
	window.location.reload();
	return { ok: false, error: "Your session expired. Reloading…" };
}

export async function runAction<T extends ActionOutcome>(
	action: () => Promise<T>,
): Promise<T | ActionFailure> {
	let result: T;
	try {
		result = await action();
	} catch (cause) {
		console.error("Server action failed", cause);
		if (await hasAccessSession()) {
			return { ok: false, error: "Something went wrong. Try again." };
		}
		return reauthenticate();
	}

	if (!result.ok && result.error === NOT_AUTHENTICATED) {
		return reauthenticate();
	}
	return result;
}
