/**
 * GCP Cloud Run: the same agent, with the storage a container gets. A Cloud
 * Run instance has no disk that survives a restart, so pi's conversations live
 * in Firestore — this agent's own database (`agent-<name>`), at its root, with the
 * documents `./firestore.ts` writes.
 *
 * The server itself is `./node-server.ts`; this module is what makes it a
 * Cloud Run service: the Firestore runtime the container opens (`STORAGE`
 * stays `firestore`) and the environment Cloud Run hands in. One bundle serves
 * both a Cloud Run container and a plain server (the shared `Dockerfile`), so
 * the choice is storage, not code.
 */
import { firestoreClient, FirestoreExtensionStore, FirestoreMcpStore, FirestoreSettingsStore, FirestoreThreads, openFirestoreStorage } from "./firestore.ts";
import type { Runtime } from "./node-server.ts";

/**
 * Open the agent's Firestore runtime: pi's storage and the agent's own tables,
 * all in the database `FIRESTORE_DATABASE` names (`agent-<이름>`), in the project
 * `FIRESTORE_PROJECT_ID` or `GOOGLE_CLOUD_PROJECT` names.
 */
export async function openFirestoreRuntime(): Promise<Runtime> {
	const projectId = (process.env.FIRESTORE_PROJECT_ID ?? process.env.GOOGLE_CLOUD_PROJECT ?? "").trim();
	if (projectId === "") {
		throw new Error(
			"FIRESTORE_PROJECT_ID is required for Firestore.\n" +
				"  On Cloud Run, set it as a service environment variable. (STORAGE=firestore)"
		);
	}
	const client = firestoreClient(projectId);
	return {
		storage: await openFirestoreStorage(client),
		mcp: new FirestoreMcpStore(client),
		threads: new FirestoreThreads(client),
		extensions: new FirestoreExtensionStore(client),
		settings: new FirestoreSettingsStore(client),
		close: () => undefined
	};
}

/**
 * The database this deployment writes to, as the start-up log and a snapshot
 * name it. Firestore's default database is `(default)`; every agent `ownagent`
 * creates has its own.
 */
export function firestoreDatabaseName(): string {
	return process.env.FIRESTORE_DATABASE?.trim() || "(default)";
}
