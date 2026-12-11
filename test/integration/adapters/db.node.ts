let active: unknown = null;

export function setActiveDatabase(database: unknown): void {
	active = database;
}

export function getDb(): unknown {
	if (active === null) {
		throw new Error("Integration database is not initialized");
	}
	return active;
}
